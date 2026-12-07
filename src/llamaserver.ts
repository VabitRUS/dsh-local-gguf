/**
 * Локальный `llama-server` из проекта llama.cpp — движок для мультимодальных
 * моделей.
 *
 * Почему отдельный процесс, а не `node-llama-cpp`: в установленной версии
 * `node-llama-cpp@3.22.4` нет MTMD. В её нативном аддоне нет ни одного
 * символа `mtmd`/`clip`, а в публичном API — ни `mmproj`, ни работы с
 * изображениями. Обычные текстовые модели продолжают идти прямым путём через
 * `node-llama-cpp` в worker_thread; этот модуль включается только тогда,
 * когда у модели есть совместимый проектор и нужен Vision/Audio.
 *
 * Здесь две половины:
 *  - установка официального бинарника (скачивание архива релиза и распаковка);
 *  - запуск процесса, ожидание готовности, разбор логов и клиент
 *    OpenAI-совместимого `/v1/chat/completions` со стримингом.
 *
 * Всё локально: сервер слушает только `127.0.0.1` на случайном порту.
 */
import { spawn, spawnSync, execFile, type ChildProcess } from 'node:child_process'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { extractZip } from './unzip.js'

type AnyRec = Record<string, any>

export const RELEASES_API = 'https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10'
export const SERVER_MANIFEST = 'server.json'

/** Какой бинарник ставить. `auto` выбирает по платформе и установленному CUDA. */
export type ServerVariant = 'cuda13' | 'cuda12' | 'vulkan' | 'cpu'
export type ServerVariantPreference = ServerVariant | 'auto'

export interface ServerManifest {
  tag: string
  variant: ServerVariant
  /** Абсолютный путь к `llama-server(.exe)`. */
  exe: string
  /** Размер скачанного архива в байтах. */
  size: number
  installedAt: number
}

export type InstallStage = 'resolve' | 'download' | 'extract' | 'done'

export interface InstallProgress {
  stage: InstallStage
  file: string
  received: number
  total: number
}

export interface InstallOptions {
  /** Каталог движка (`<cache>/llama-server`). */
  dir: string
  variant?: ServerVariantPreference
  /** Каталог с cudart/cublas: нужен CUDA-сборке для запуска. */
  cudaRuntimeDir?: string
  onLog?: (line: string) => void
  onProgress?: (progress: InstallProgress) => void
  signal?: AbortSignal
}

/** Имя файла-манифеста установленного сервера. */
export function manifestPath(dir: string): string {
  return path.join(dir, SERVER_MANIFEST)
}

/** Установленный сервер или `null`, если бинарника нет. */
export async function installedServer(dir: string): Promise<ServerManifest | null> {
  try {
    const parsed = JSON.parse(await readFile(manifestPath(dir), 'utf8')) as ServerManifest
    if (!parsed?.exe || !existsSync(parsed.exe)) return null
    const info = await stat(parsed.exe)
    if (!info.isFile() || info.size === 0) return null
    return parsed
  } catch {
    return null
  }
}

/** Какие CUDA-DLL уже лежат в каталоге runtime (по ним выбирается сборка). */
export function cudaDllsIn(dir: string | undefined): string[] {
  if (!dir) return []
  const names = ['cudart64_13.dll', 'cudart64_12.dll', 'cublas64_13.dll', 'cublas64_12.dll']
  return names.filter((name) => existsSync(path.join(dir, name)))
}

/**
 * Выбирает сборку сервера.
 *
 * `auto` на Windows отдаёт **Vulkan**: это проверенная на RTX 5060 сборка
 * (38 МБ), которая работает без внешних CUDA-DLL. CUDA-сборки остаются
 * доступны ручным выбором (`cuda13`/`cuda12`): их архив больше и требует
 * совпадающий cudart/cublas, а на части карт они не поднимаются. Молча
 * ставить непроверенную CUDA по умолчанию нельзя — чат сломался бы без
 * понятной причины.
 */
export function pickVariant(
  platform: NodeJS.Platform,
  arch: string,
  preference: ServerVariantPreference,
  cudaDlls: string[],
): ServerVariant {
  if (preference !== 'auto') return preference
  if (platform !== 'win32') {
    // На Linux/macOS официальные CUDA-архивы требуют системный CUDA runtime;
    // без него безопаснее Vulkan (Linux) или Metal-сборка (macOS).
    return platform === 'darwin' ? 'cpu' : 'vulkan'
  }
  if (arch !== 'x64') return 'cpu'
  void cudaDlls
  return 'vulkan'
}

/** Регулярное выражение имени архива для платформы и сборки. */
function assetPattern(platform: NodeJS.Platform, arch: string, variant: ServerVariant): RegExp {
  // Архив обязан быть сборкой самого сервера: в релизах рядом лежат
  // `cudart-llama-bin-win-cuda-13.5-x64.zip` (только DLL CUDA) и
  // `llama-b13032-bin-win-cuda-13.5-x64.zip` (сервер). Без якоря `llama-`
  // установщик скачивал cudart и не находил в нём `llama-server.exe`.
  if (platform === 'win32') {
    const suffix = arch === 'arm64' ? 'arm64' : 'x64'
    switch (variant) {
      case 'cuda13':
        return new RegExp(`^llama-.*bin-win-cuda-13\\.\\d+-${suffix}\\.zip$`, 'i')
      case 'cuda12':
        return new RegExp(`^llama-.*bin-win-cuda-12\\.\\d+-${suffix}\\.zip$`, 'i')
      case 'vulkan':
        return new RegExp(`^llama-.*bin-win-vulkan-${suffix}\\.zip$`, 'i')
      case 'cpu':
      default:
        return new RegExp(`^llama-.*bin-win-cpu-${suffix}\\.zip$`, 'i')
    }
  }
  if (platform === 'darwin') {
    const suffix = arch === 'arm64' ? 'arm64' : 'x64'
    return new RegExp(`^llama-.*bin-macos-${suffix}\\.tar\\.gz$`, 'i')
  }
  const suffix = arch === 'arm64' ? 'arm64' : 'x64'
  switch (variant) {
    case 'cuda13':
      return new RegExp(`^llama-.*bin-ubuntu-cuda-13\\.\\d+-${suffix}\\.tar\\.gz$`, 'i')
    case 'cuda12':
      return new RegExp(`^llama-.*bin-ubuntu-cuda-12\\.\\d+-${suffix}\\.tar\\.gz$`, 'i')
    case 'vulkan':
      return new RegExp(`^llama-.*bin-ubuntu-vulkan-${suffix}\\.tar\\.gz$`, 'i')
    case 'cpu':
    default:
      return new RegExp(`^llama-.*bin-ubuntu-${suffix}\\.tar\\.gz$`, 'i')
  }
}

interface ReleaseAsset {
  name: string
  url: string
  size: number
}

interface ReleaseInfo {
  tag: string
  asset: ReleaseAsset
}

/**
 * Находит последний релиз llama.cpp с нужным архивом.
 *
 * `/releases/latest` не подходит: у llama.cpp «последний» релиз может быть
 * тегом без бинарников. Поэтому берём список и ищем первый, где есть
 * подходящий ассет.
 */
async function resolveRelease(
  platform: NodeJS.Platform,
  arch: string,
  variant: ServerVariant,
  signal?: AbortSignal,
): Promise<ReleaseInfo> {
  const pattern = assetPattern(platform, arch, variant)
  const response = await fetch(RELEASES_API, {
    headers: { 'user-agent': 'dsh-local-gguf', accept: 'application/vnd.github+json' },
    signal: signal ?? AbortSignal.timeout(30000),
  })
  if (!response.ok) throw new Error(`GitHub: HTTP ${response.status} при поиске релиза llama.cpp`)
  const releases = (await response.json()) as AnyRec[]
  for (const release of Array.isArray(releases) ? releases : []) {
    const assets: AnyRec[] = Array.isArray(release?.assets) ? release.assets : []
    const found = assets.find((asset) => pattern.test(String(asset?.name ?? '')))
    if (!found) continue
    return {
      tag: String(release?.tag_name ?? 'unknown'),
      asset: {
        name: String(found.name),
        url: String(found.browser_download_url ?? ''),
        size: Number(found.size ?? 0) || 0,
      },
    }
  }
  throw new Error(
    `В релизах llama.cpp нет сборки ${variant} для ${platform}-${arch}. ` +
      'Выберите другую сборку в настройках мультимодальности.',
  )
}

/** Скачивает архив с прогрессом. */
async function download(
  url: string,
  destination: string,
  onProgress: ((progress: InstallProgress) => void) | undefined,
  fallbackSize: number,
  signal?: AbortSignal,
): Promise<number> {
  await mkdir(path.dirname(destination), { recursive: true })
  const temporary = `${destination}.part`
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': 'dsh-local-gguf' },
    signal: signal ?? AbortSignal.timeout(30 * 60 * 1000),
  })
  if (!response.ok || !response.body) {
    throw new Error(`Не удалось скачать ${path.basename(destination)}: HTTP ${response.status}`)
  }
  const total = Number(response.headers.get('content-length') ?? 0) || fallbackSize
  let received = 0
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      received += chunk.length
      onProgress?.({ stage: 'download', file: path.basename(destination), received, total })
      done(null, chunk)
    },
  })
  await pipeline(Readable.fromWeb(response.body as any), counter, createWriteStream(temporary))
  await rm(destination, { force: true })
  await rename(temporary, destination)
  return received
}

/** Распаковывает `.zip` (Windows) или `.tar.gz` (Linux/macOS). */
async function unpack(archive: string, targetDir: string): Promise<void> {
  await mkdir(targetDir, { recursive: true })
  if (/\.zip$/i.test(archive)) {
    await extractZip(archive, targetDir)
    return
  }
  const result = spawnSync('tar', ['-xzf', archive, '-C', targetDir], { windowsHide: true })
  if (result.status !== 0) {
    throw new Error(`tar не смог распаковать ${path.basename(archive)}: ${String(result.stderr ?? '')}`)
  }
}

/** Ищет бинарник сервера в распакованном каталоге. */
async function findServerExe(dir: string): Promise<string | null> {
  const names = process.platform === 'win32' ? ['llama-server.exe'] : ['llama-server']
  const queue = [dir]
  while (queue.length) {
    const current = queue.shift() as string
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        queue.push(full)
        continue
      }
      if (names.includes(entry.name)) return full
    }
  }
  return null
}

/**
 * Ставит `llama-server`, если его ещё нет.
 *
 * Архив кладётся в `<dir>/<tag>/`, распаковка — в `<dir>/<tag>/<variant>/`.
 * Повторный вызов с той же сборкой ничего не скачивает: манифест проверяется
 * до сети.
 */
export async function installServer(options: InstallOptions): Promise<ServerManifest> {
  const log = options.onLog ?? (() => {})
  const platform = process.platform
  const arch = process.arch
  const variant = pickVariant(platform, arch, options.variant ?? 'auto', cudaDllsIn(options.cudaRuntimeDir))

  const existing = await installedServer(options.dir)
  if (existing && existing.variant === variant) return existing

  log(`llama-server: сборка ${variant} для ${platform}-${arch}`)
  options.onProgress?.({ stage: 'resolve', file: '', received: 0, total: 0 })
  const release = await resolveRelease(platform, arch, variant, options.signal)
  log(`llama-server: релиз ${release.tag}, архив ${release.asset.name} (${Math.round(release.asset.size / 1024 / 1024)} МБ)`)

  const tagDir = path.join(options.dir, release.tag.replace(/[^\w.-]/g, '_'))
  const archive = path.join(tagDir, release.asset.name)
  const targetDir = path.join(tagDir, variant)

  if (!existsSync(archive)) {
    await download(release.asset.url, archive, options.onProgress, release.asset.size, options.signal)
  }
  options.onProgress?.({ stage: 'extract', file: release.asset.name, received: 0, total: 0 })
  await rm(targetDir, { recursive: true, force: true })
  await unpack(archive, targetDir)

  const exe = await findServerExe(targetDir)
  if (!exe) throw new Error(`В архиве ${release.asset.name} не найден llama-server`)

  const manifest: ServerManifest = {
    tag: release.tag,
    variant,
    exe,
    size: release.asset.size,
    installedAt: Date.now(),
  }
  await mkdir(options.dir, { recursive: true })
  await writeFile(manifestPath(options.dir), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  options.onProgress?.({ stage: 'done', file: release.asset.name, received: 1, total: 1 })
  log(`llama-server установлен: ${exe}`)
  return manifest
}

/** Удаляет установленный сервер (бинарники и манифест). */
export async function removeServer(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true })
}

/* ------------------------------------------------------------- процесс */

export interface ServerStartOptions {
  exe: string
  modelPath: string
  mmprojPath: string
  contextSize: number
  gpuLayers: number | 'auto' | 'max'
  flashAttention: boolean
  kvCache: 'q8_0' | 'f16'
  threads?: number
  /** Проектор на GPU: llama.cpp по умолчанию выгружает его. */
  mmprojOnGpu: boolean
  computeMode: 'auto' | 'cuda' | 'vulkan' | 'hybrid' | 'cpu'
  /** Каталог cudart/cublas: добавляется в PATH дочернего процесса. */
  cudaRuntimeDir?: string
  onLog?: (line: string) => void
}

export interface ServerMetrics {
  /** Сколько слоёв реально ушло на GPU и сколько их всего. */
  layersOffloaded: number | null
  layersTotal: number | null
  /** Суммарный размер буферов весов на устройстве, МиБ. */
  modelBufferMiB: number | null
  /** Веса, оставшиеся в оперативной памяти (mmap/CPU), МиБ. */
  hostModelMiB: number | null
  /** Суммарный размер KV-кеша, МиБ. */
  kvCacheMiB: number | null
  /** Вычислительный буфер контекста, МиБ. */
  computeBufferMiB: number | null
  /** Буферы MTMD (обработка изображений/аудио), МиБ. */
  mediaBufferMiB: number | null
  /** Оценка памяти самого проектора из лога llama.cpp, МиБ. */
  mmprojMiB: number | null
  /** Память устройства на момент старта (из лога), МиБ. */
  deviceTotalMiB: number | null
  deviceFreeMiB: number | null
  /** Итог по VRAM, собранный из логов: веса + KV + compute + MTMD + проектор. */
  vramUsedMiB: number | null
  /** Проектор загружен и его модальности. */
  vision: boolean
  audio: boolean
}

export interface ServerInfo extends ServerMetrics {
  pid: number | null
  port: number
  baseUrl: string
  contextSize: number
  modelPath: string
  mmprojPath: string
  variant: string
  logs: string[]
}

/** Свободный порт на loopback: `listen(0)` отдаёт его ядро. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => (port ? resolve(port) : reject(new Error('не удалось выбрать свободный порт'))))
    })
  })
}

/**
 * Память GPU через `nvidia-smi`.
 *
 * Нужна вместо `-lv 4`: подробный лог печатает фрагменты пользовательских
 * запросов, а фактический расход VRAM измеряется разницей «до/после» запуска
 * сервера — без содержимого промптов в логах.
 */
function nvidiaMemory(): Promise<{ used: number; total: number; free: number } | null> {
  return new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      ['--query-gpu=memory.used,memory.total,memory.free', '--format=csv,noheader,nounits'],
      { timeout: 8000, windowsHide: true },
      (error, stdout) => {
        if (error) return resolve(null)
        const line = String(stdout).split(/\r?\n/).find((item) => item.trim())
        if (!line) return resolve(null)
        const [used, total, free] = line.split(',').map((item) => Math.round(Number(item.trim()) * 1024 * 1024))
        if (!Number.isFinite(total) || total <= 0) return resolve(null)
        resolve({ used: used || 0, total, free: free || 0 })
      },
    )
  })
}

/**
 * Разбирает строки лога llama.cpp в числа, которые не надо угадывать.
 *
 * Строки с размерами буферов печатаются только при `-lv 4`; плагин этот режим
 * больше не включает (он писал фрагменты пользовательских промптов), поэтому
 * разбор — необязательный бонус: если строки есть, они дополнят измерение
 * VRAM через `nvidia-smi`.
 */
function parseLogLine(line: string, metrics: ServerMetrics): void {
  const offloaded = /offloaded\s+(\d+)\/(\d+)\s+layers to GPU/i.exec(line)
  if (offloaded) {
    metrics.layersOffloaded = Number(offloaded[1])
    metrics.layersTotal = Number(offloaded[2])
  }

  // Строка устройства: `- Vulkan0 : NVIDIA GeForce RTX 5060 (8110 MiB, 7331 MiB free)`.
  // Это единственный источник объёма VRAM, если nvidia-smi недоступен.
  // Устройство обязано быть GPU: строка `- CPU : Intel ... (16280 MiB, ...)`
  // описывает оперативную память и перезаписала бы значения видеокарты.
  const device = /-\s+((?:CUDA|Vulkan|Metal|SYCL|ROCm)\d*)\s*:\s+.*?\((\d+)\s*MiB,\s*(\d+)\s*MiB free\)/i.exec(line)
  if (device) {
    metrics.deviceTotalMiB = Number(device[2])
    metrics.deviceFreeMiB = Number(device[3])
  }

  // Проектор: `[mtmd] estimated worst-case memory usage of mmproj is 1095.05 MiB`.
  const mmproj = /estimated worst-case memory usage of mmproj is\s+([\d.]+)\s*MiB/i.exec(line)
  if (mmproj) metrics.mmprojMiB = Number(mmproj[1])

  // `mtmd_context` идёт отдельным префиксом, поэтому проверяется первым.
  const media = /mtmd_context:\s+(\S+)\s+compute buffer size\s*=\s*([\d.]+)\s*MiB/i.exec(line)
  if (media) {
    const target = media[1].toLowerCase()
    if (!target.startsWith('cpu')) {
      metrics.mediaBufferMiB = (metrics.mediaBufferMiB ?? 0) + Number(media[2])
    }
  }

  const buffer = /(?:^|\s)((?:CUDA|Vulkan|Metal|SYCL|ROCm)\d*|CPU_Mapped|CPU|Vulkan_Host)\s+(model|KV|compute)\s+buffer size\s*=\s*([\d.]+)\s*MiB/i.exec(line)
  if (!buffer) return
  const target = buffer[1].toLowerCase()
  const kind = buffer[2].toLowerCase()
  const value = Number(buffer[3])
  if (!Number.isFinite(value)) return
  const onGpu = !target.startsWith('cpu') && target !== 'vulkan_host'
  if (kind === 'model') {
    if (onGpu) metrics.modelBufferMiB = (metrics.modelBufferMiB ?? 0) + value
    else metrics.hostModelMiB = (metrics.hostModelMiB ?? 0) + value
  } else if (kind === 'kv') {
    if (onGpu) metrics.kvCacheMiB = (metrics.kvCacheMiB ?? 0) + value
  } else if (kind === 'compute') {
    if (onGpu) metrics.computeBufferMiB = (metrics.computeBufferMiB ?? 0) + value
  }
  // Итог пересчитывается каждый раз: строки приходят по одной. Проектор
  // добавляется отдельно — его веса не попадают в строки `model buffer size`.
  const parts = [
    metrics.modelBufferMiB,
    metrics.kvCacheMiB,
    metrics.computeBufferMiB,
    metrics.mediaBufferMiB,
    metrics.mmprojMiB,
  ]
  metrics.vramUsedMiB = parts.some((part) => typeof part === 'number')
    ? parts.reduce<number>((sum, part) => sum + (part ?? 0), 0)
    : null
}

/**
 * Запущенный `llama-server`.
 *
 * Процесс держится до смены модели или выгрузки: повторный запуск стоит
 * секунды и заново занимает VRAM. Один слот (`-np 1`) — иначе KV-кеш
 * умножается на число слотов и перестаёт влезать в 8 ГБ.
 */
export class LlamaServer {
  private child: ChildProcess | null = null
  private readonly logLines: string[] = []
  private metrics: ServerMetrics = {
    layersOffloaded: null,
    layersTotal: null,
    modelBufferMiB: null,
    hostModelMiB: null,
    kvCacheMiB: null,
    computeBufferMiB: null,
    mediaBufferMiB: null,
    mmprojMiB: null,
    deviceTotalMiB: null,
    deviceFreeMiB: null,
    vramUsedMiB: null,
    vision: false,
    audio: false,
  }
  private contextSize = 0
  /**
   * Одноразовый ключ доступа к серверу.
   *
   * Сервер слушает loopback, но без ключа любое локальное приложение (или
   * открытая в браузере страница с CORS) могло бы пользоваться моделью.
   * Ключ генерируется на каждый запуск и живёт только в памяти.
   */
  private readonly apiKey = randomUUID()
  private constructor(
    private readonly options: ServerStartOptions,
    private readonly port: number,
    private readonly variant: string,
  ) {}

  get info(): ServerInfo {
    return {
      pid: this.child?.pid ?? null,
      port: this.port,
      baseUrl: `http://127.0.0.1:${this.port}`,
      contextSize: this.contextSize,
      modelPath: this.options.modelPath,
      mmprojPath: this.options.mmprojPath,
      variant: this.variant,
      logs: [...this.logLines],
      ...this.metrics,
    }
  }

  /** Ключ доступа для клиентских запросов (не попадает в `info`). */
  get key(): string {
    return this.apiKey
  }

  /** Аргументы командной строки: только существующие флаги llama.cpp. */
  private args(): string[] {
    const o = this.options
    const args = [
      '--model', o.modelPath,
      '--mmproj', o.mmprojPath,
      '--ctx-size', String(o.contextSize),
      '--host', '127.0.0.1',
      '--port', String(this.port),
      // Один слот: KV-кеш не умножается, а чат DSH всё равно последовательный.
      '--parallel', '1',
      // Свой веб-интерфейс не нужен: сервер обслуживает только плагин.
      '--no-webui',
      // Шаблон чата из модели: без него Gemma не соберёт tool-call разметку.
      '--jinja',
      '--metrics',
      '--no-context-shift',
      // Ключ доступа: без него сервер на loopback открыт любому локальному
      // процессу и страницам в браузере.
      '--api-key', this.apiKey,
      '--flash-attn', o.flashAttention ? 'on' : 'off',
    ]
    if (o.kvCache === 'q8_0') args.push('--cache-type-k', 'q8_0', '--cache-type-v', 'q8_0')
    if (o.gpuLayers !== 'auto' && o.gpuLayers !== 'max') args.push('--n-gpu-layers', String(o.gpuLayers))
    if (o.gpuLayers === 'max') args.push('--n-gpu-layers', '999')
    if (typeof o.threads === 'number' && o.threads > 0) args.push('--threads', String(o.threads))
    if (!o.mmprojOnGpu) args.push('--no-mmproj-offload')
    return args
  }

  private log(line: string): void {
    const text = line.trim()
    if (!text) return
    this.logLines.push(text)
    if (this.logLines.length > 200) this.logLines.shift()
    parseLogLine(text, this.metrics)
    this.options.onLog?.(text)
  }

  static async start(options: ServerStartOptions, variant = 'unknown'): Promise<LlamaServer> {
    const port = await freePort()
    const server = new LlamaServer(options, port, variant)
    await server.launch()
    return server
  }

  private async launch(): Promise<void> {
    const args = this.args()
    // Ключ не должен попадать в лог: маскируем значение аргумента.
    this.options.onLog?.(
      'llama-server ' + args.map((arg, index) => (args[index - 1] === '--api-key' ? '***' : arg)).join(' '),
    )

    // Память GPU «до запуска»: разница с «после» и есть фактический расход
    // сервера вместе с проектором — без подробного лога с промптами.
    const beforeMemory = await nvidiaMemory()

    const env: NodeJS.ProcessEnv = { ...process.env }
    // CUDA-сборке нужны cudart/cublas: Windows ищет DLL по PATH дочернего
    // процесса, поэтому каталог плагина идёт первым.
    if (this.options.cudaRuntimeDir && existsSync(this.options.cudaRuntimeDir)) {
      env.PATH = [this.options.cudaRuntimeDir, env.PATH ?? env.Path ?? ''].join(path.delimiter)
    }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.NODE_OPTIONS

    const child = spawn(this.options.exe, args, {
      cwd: path.dirname(this.options.exe),
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    this.child = child

    const feed = (chunk: Buffer): void => {
      for (const line of String(chunk).split(/\r?\n/)) this.log(line)
    }
    child.stdout?.on('data', feed)
    child.stderr?.on('data', feed)

    let exitCode: number | null = null
    child.on('exit', (code) => {
      exitCode = code ?? -1
    })

    const deadline = Date.now() + 240_000
    for (;;) {
      if (exitCode !== null) {
        throw new Error(
          `llama-server завершился с кодом ${exitCode} до готовности. ` +
            `Последние строки: ${this.logLines.slice(-8).join(' | ')}`,
        )
      }
      if (Date.now() > deadline) {
        await this.stop()
        throw new Error(
          'llama-server не ответил за 240 секунд. ' +
            `Последние строки: ${this.logLines.slice(-8).join(' | ')}`,
        )
      }
      if (await this.probeHealth()) break
      await new Promise((resolve) => setTimeout(resolve, 400))
    }

    // `/props` — единственный достоверный источник фактических модальностей и
    // контекста: именно сервер решает, поднялся ли проектор.
    const props = await this.props()
    this.contextSize = Number(props?.default_generation_settings?.n_ctx ?? 0) || this.options.contextSize
    const modalities = props?.modalities
    if (modalities && typeof modalities === 'object') {
      this.metrics.vision = modalities.vision === true
      this.metrics.audio = false // audio disabled in 0.1.11
    }

    // Фактический расход VRAM: разница занятой памяти до и после запуска.
    // Это точнее ручного разбора лога и не требует `-lv 4`, который печатал
    // фрагменты пользовательских промптов.
    const afterMemory = await nvidiaMemory()
    if (afterMemory) {
      this.metrics.deviceTotalMiB = Math.round(afterMemory.total / 1024 / 1024)
      this.metrics.deviceFreeMiB = Math.round(afterMemory.free / 1024 / 1024)
      if (beforeMemory) {
        const delta = Math.round((afterMemory.used - beforeMemory.used) / 1024 / 1024)
        this.metrics.vramUsedMiB = Math.max(0, delta)
      }
    }
  }

  private async probeHealth(): Promise<boolean> {
    try {
      const response = await fetch(`http://127.0.0.1:${this.port}/health`, {
        headers: { authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(1500),
      })
      if (!response.ok) return false
      const body = (await response.json()) as AnyRec
      return body?.status === 'ok'
    } catch {
      return false
    }
  }

  async props(): Promise<AnyRec> {
    try {
      const response = await fetch(`http://127.0.0.1:${this.port}/props`, {
        headers: { authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(10000),
      })
      if (!response.ok) return {}
      return (await response.json()) as AnyRec
    } catch {
      return {}
    }
  }

  /** Останавливает процесс: на Windows — всё дерево, иначе SIGTERM. */
  async stop(): Promise<void> {
    const child = this.child
    this.child = null
    if (!child || child.exitCode !== null) return
    try {
      if (process.platform === 'win32' && child.pid) {
        spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true })
      } else {
        child.kill('SIGTERM')
        setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            /* процесс уже завершён */
          }
        }, 5000).unref?.()
      }
    } catch {
      /* процесс уже завершён */
    }
  }

  /**
   * Синхронная остановка для обработчика выхода процесса.
   *
   * В `process.on('exit')` асинхронный `stop()` уже не выполнится, а
   * `llama-server` на Windows не умирает вместе с родителем и держал бы VRAM
   * до перезапуска системы.
   */
  killNow(): void {
    const child = this.child
    this.child = null
    if (!child || child.exitCode !== null || !child.pid) return
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true })
      } else {
        child.kill('SIGKILL')
      }
    } catch {
      /* процесс уже завершён */
    }
  }
}

/* ---------------------------------------------------------------- клиент */

export type ServerContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; dataUri: string }
  | { type: 'audio'; dataUri: string }

export interface ServerMessage {
  role: 'system' | 'user' | 'assistant'
  content: string | ServerContentPart[]
}

export interface ServerTool {
  name: string
  description: string
  parameters: unknown
}

export interface ServerChatRequest {
  messages: ServerMessage[]
  temperature?: number
  maxTokens?: number
  stop?: string[]
  tools?: ServerTool[]
  /** `false` — отключить «размышления» в шаблоне Gemma 4. */
  thinking?: boolean
}

export type ServerEvent =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool-call'; name: string; arguments: string }
  | { type: 'usage'; promptTokens: number; completionTokens: number; cachedTokens?: number }
  | { type: 'finish'; reason: string }

/** Сообщение об ошибке сервера в читаемом виде. */
async function serverError(response: Response): Promise<string> {
  let detail = ''
  try {
    const text = await response.text()
    try {
      const parsed = JSON.parse(text) as AnyRec
      detail = String(parsed?.error?.message ?? parsed?.error ?? text)
    } catch {
      detail = text
    }
  } catch {
    detail = ''
  }
  return `llama-server: HTTP ${response.status}${detail ? ` — ${detail.slice(0, 400)}` : ''}`
}

/** Тело запроса в формате OpenAI Chat Completions. */
function chatBody(request: ServerChatRequest): AnyRec {
  const body: AnyRec = {
    model: 'local',
    stream: true,
    stream_options: { include_usage: true },
    messages: request.messages.map((message) => ({
      role: message.role,
      content: typeof message.content === 'string'
        ? message.content
        : message.content.map((part) => {
            if (part.type === 'text') return { type: 'text', text: part.text }
            if (part.type === 'image') return { type: 'image_url', image_url: { url: part.dataUri } }
            return { type: 'input_audio', input_audio: { data: part.dataUri, format: 'wav' } }
          }),
    })),
  }
  if (typeof request.temperature === 'number') body.temperature = request.temperature
  if (typeof request.maxTokens === 'number' && request.maxTokens > 0) body.max_tokens = request.maxTokens
  if (request.stop?.length) body.stop = request.stop.slice(0, 8)
  if (request.tools?.length) {
    body.tools = request.tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }))
    body.tool_choice = 'auto'
  }
  // Gemma 4 включает «размышления» переменной шаблона `enable_thinking`.
  if (typeof request.thinking === 'boolean') {
    body.chat_template_kwargs = { enable_thinking: request.thinking }
  }
  return body
}

/**
 * Стримит ответ сервера событиями для воркера.
 *
 * Разбирается ровно то, что отдаёт llama-server: SSE-строки `data: {...}`,
 * дельты текста, «размышления» и tool-call'ы, плюс `usage` в последнем чанке.
 */
export async function* streamChat(
  baseUrl: string,
  request: ServerChatRequest,
  signal?: AbortSignal,
  apiKey?: string,
): AsyncGenerator<ServerEvent> {
  const response = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify(chatBody(request)),
    signal,
  })
  if (!response.ok || !response.body) throw new Error(await serverError(response))

  const decoder = new TextDecoder()
  let buffer = ''
  const toolCalls = new Map<number, { name: string; arguments: string; sent: boolean }>()
  let finishReason = 'stop'

  const handle = (payload: AnyRec): ServerEvent[] => {
    const events: ServerEvent[] = []
    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null
    const delta = choice?.delta ?? {}
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      events.push({ type: 'reasoning', text: delta.reasoning_content })
    }
    if (typeof delta.content === 'string' && delta.content) {
      events.push({ type: 'text', text: delta.content })
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const index = Number(call?.index ?? 0)
        const entry = toolCalls.get(index) ?? { name: '', arguments: '', sent: false }
        if (typeof call?.function?.name === 'string' && call.function.name) entry.name = call.function.name
        if (typeof call?.function?.arguments === 'string') entry.arguments += call.function.arguments
        toolCalls.set(index, entry)
      }
    }
    if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
      finishReason = choice.finish_reason
    }
    if (payload?.usage && typeof payload.usage === 'object') {
      events.push({
        type: 'usage',
        promptTokens: Number(payload.usage.prompt_tokens ?? 0) || 0,
        completionTokens: Number(payload.usage.completion_tokens ?? 0) || 0,
        // llama.cpp кладёт в `timings` число токенов промпта, взятых из кеша:
        // без него DSH показывал бы «Cache hit 0%» на каждом ответе.
        cachedTokens: Number(payload.timings?.cache_n ?? payload.usage.prompt_tokens_details?.cached_tokens ?? 0) || 0,
      })
    }
    return events
  }

  for await (const chunk of response.body as any) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true })
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      newline = buffer.indexOf('\n')
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (!data || data === '[DONE]') continue
      let payload: AnyRec
      try {
        payload = JSON.parse(data) as AnyRec
      } catch {
        continue
      }
      for (const event of handle(payload)) yield event
    }
  }

  // Tool-call'ы отдаём после текста: сервер собирает их в дельты, а DSH ждёт
  // цельный блок с именем и JSON-аргументами.
  for (const call of [...toolCalls.values()]) {
    if (!call.name) continue
    yield { type: 'tool-call', name: call.name, arguments: call.arguments || '{}' }
  }
  yield { type: 'finish', reason: finishReason }
}
