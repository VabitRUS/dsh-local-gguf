/**
 * Inference worker for `dsh-local-node-llm`.
 *
 * Everything native lives here: the `node-llama-cpp` addon, the model, the
 * context and the KV cache. The DSH host process only forwards JSON messages,
 * so a crash or a hard abort cannot take the GUI down with it.
 *
 * The worker never executes tools. Tool calls produced by the model are parsed
 * out of the text stream and forwarded as `StreamChunk`s, exactly like a remote
 * provider would do.
 */
import { parentPort } from 'node:worker_threads'
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { execFile } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

import type { ComputeMode } from './gguf.js'
import { LlamaServer, streamChat } from './llamaserver.js'
import type { ServerChatRequest, ServerContentPart, ServerEvent, ServerInfo } from './llamaserver.js'
import { readProjector } from './mmproj.js'
import type { MmprojInfo } from './mmproj.js'

type AnyRec = Record<string, any>

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
import { workerData as __wd } from 'node:worker_threads'
import { ensureEngine, engineImportUrl } from './engine.js'
const ENGINE_DIR: string = (__wd as any)?.engineDir ?? path.join(PACKAGE_DIR, '.engine')

/**
 * PATH воркера на момент его старта — база для повторной сборки.
 *
 * В worker_thread на Windows `process.env.PATH` может отсутствовать (в
 * зависимости от того, как создан поток), поэтому берём и вариант `Path`, а
 * если оба пусты — системный каталог: без него не находятся `nvidia-smi` и
 * `taskkill`.
 */
const BASE_PATH =
  process.env.PATH ??
  process.env.Path ??
  [
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'),
    process.env.SystemRoot || 'C:\\Windows',
  ].join(path.delimiter)
let activeCudaDir: string | null = null

/**
 * Ставит каталог CUDA 12 Runtime в начало PATH воркера.
 *
 * `process.env.PATH` внутри worker_thread — отдельная копия, поэтому каталог
 * приходит сообщением от хоста, а не наследуется автоматически. Windows ищет
 * DLL по PATH при загрузке нативного аддона, так что запись обязана появиться
 * до первого `getLlama`. Возвращает `true`, если PATH реально изменился:
 * в этом случае кэш `getLlama` нужно сбросить.
 */
function applyCudaPath(dir: unknown): boolean {
  const cleaned = typeof dir === 'string' ? dir.trim() : ''
  // Несуществующий каталог в PATH бесполезен и может перекрыть системный
  // runtime: если папка ещё не создана (или её удалили), возвращаем исходный
  // PATH воркера. Проверка идёт до первого getLlama — вызывается из handle().
  if (!cleaned || !existsSync(cleaned)) {
    if (activeCudaDir === null) return false
    process.env.PATH = BASE_PATH
    activeCudaDir = null
    return true
  }
  if (activeCudaDir === cleaned) return false
  const resolved = path.resolve(cleaned).toLowerCase()
  const previous = activeCudaDir ? path.resolve(activeCudaDir).toLowerCase() : null
  const rest = BASE_PATH.split(path.delimiter).filter((part) => {
    if (!part) return false
    const lower = path.resolve(part).toLowerCase()
    return lower !== resolved && lower !== previous
  })
  process.env.PATH = [cleaned, ...rest].join(path.delimiter)
  activeCudaDir = cleaned
  return true
}

interface ModelSpec {
  modelPath: string
  /** Идентификатор модели из списка хоста: по нему видно переключение в чате. */
  modelId?: string
  /** Модель, запрошенная чатом (`options.model`): дублирует modelId для старых хостов. */
  model?: string
  contextSize: number
  gpuLayers: number | 'auto' | 'max'
  flashAttention: boolean
  kvCacheType: 'q8_0' | 'f16'
  threads?: number
  computeMode?: ComputeMode
  /**
   * Совместимый проектор. Если задан — модель идёт через `llama-server`
   * (MTMD), иначе прямым путём через `node-llama-cpp`, как раньше.
   */
  mmprojPath?: string
  /** Готовый бинарник `llama-server`, установленный хостом. */
  serverExe?: string
  serverVariant?: string
  /** Проектор на GPU (llama.cpp: `--mmproj-offload`). */
  mmprojOnGpu?: boolean
}

/** Один блок мультимодального сообщения: текст, изображение или аудио. */
interface MediaPart {
  type: 'text' | 'image' | 'audio'
  text?: string
  /** Base64 без префикса `data:`: префикс собирается на месте. */
  data?: string
  mediaType?: string
  name?: string
}

interface ChatTurn {
  role: string
  text?: string
  /** Упорядоченные блоки: порядок текста и вложений сохраняется как есть. */
  parts?: MediaPart[]
}

interface ToolSpec {
  name: string
  description: string
  parameters: unknown
}

interface GenerateRequest {
  system?: string
  messages: ChatTurn[]
  temperature?: number
  maxTokens?: number
  stop?: string[]
  /** Анти-цикл: штраф за повторы. 1 — выключен, 1.12 — мягкое удержание темы. */
  repeatPenalty?: number
  /** Уровень «размышлений» из `resolveModel().reasoning`: off | low | medium | high. */
  reasoning?: string
  /** Инструменты DSH: на пути через llama-server уходят в `tools`. */
  tools?: ToolSpec[]
}

interface LoadedModel {
  key: string
  /** Путь загруженного файла: по нему хост понимает, что выгружает нужную модель. */
  modelPath: string
  /** Идентификатор модели, под которым её выбрали в чате (может отсутствовать). */
  modelId: string | null
  /** Экземпляр getLlama, который держит модель: по нему читаются живые счётчики VRAM. */
  llama: LlamaHandle
  model: AnyRec
  context: AnyRec
  chat: AnyRec
  /** Фактически поднятый бэкенд: cuda, vulkan, metal или cpu. */
  backend: string
  effective: {
    contextSize: number
    flashAttention: boolean
    kvCache: 'q8_0' | 'f16'
  }
}

/** Вариант `gpu` для `getLlama`; `false` — чистый CPU. */
type GpuAttempt = 'cuda' | 'vulkan' | 'auto' | false

interface LlamaAttempt {
  backend: string
  ok: boolean
  error?: string
}

interface LlamaHandle {
  llama: AnyRec
  backend: string
  requested: ComputeMode
  attempts: LlamaAttempt[]
}

/**
 * Порядок перебора бэкендов для режима вычислений.
 *
 * `auto`/`cuda`/`hybrid` начинают с CUDA, но при ошибке сразу пробуют Vulkan и
 * только потом CPU: на RTX 5060 несовместимый prebuilt CUDA — обычная история,
 * а Vulkan на той же карте выдаёт 156–200 tok/s. `vulkan` пробует только
 * Vulkan, `cpu` — только CPU. На macOS ускорение даёт Metal через `'auto'`.
 */
function gpuLadder(mode: ComputeMode): GpuAttempt[] {
  if (process.platform === 'darwin') return mode === 'cpu' ? [false] : ['auto', false]
  switch (mode) {
    case 'cpu':
      return [false]
    case 'vulkan':
      return ['vulkan', false]
    case 'cuda':
    case 'hybrid':
    case 'auto':
    default:
      return ['cuda', 'vulkan', false]
  }
}

function backendName(gpu: GpuAttempt): string {
  return gpu === false ? 'cpu' : gpu
}

/**
 * Есть ли установленный prebuilt-пакет для бэкенда. Пропуск неиспользуемых
 * бэкендов экономит секунды на старте: `getLlama` не пытается инициализировать
 * CUDA там, где пакета нет вовсе.
 */
function backendInstalled(gpu: GpuAttempt, backends: string[]): boolean {
  if (gpu === false || gpu === 'auto') return true
  if (backends.length === 0) return true
  return backends.some((name) => name.toLowerCase().includes(gpu))
}

const port = parentPort
if (!port) throw new Error('dsh-local-node-llm worker must run inside a worker_thread')

const TOOL_OPEN = '<tool_call>'
const TOOL_CLOSE = '</tool_call>'

/**
 * Анти-цикл по умолчанию.
 *
 * Небольшие локальные модели (1.5–4B) любят зацикливаться на одной фразе и
 * уходить в бесконечные списки после десятого пункта. Комбинация штрафа за
 * повторы 1.15 по последним 64 токенам, частотного 0.1 и presence 0.05
 * снимает это, почти не ломая стиль.
 */
const REPEAT_PENALTY_DEFAULT = 1.15
const REPEAT_PENALTY_LAST_TOKENS = 64
const REPEAT_PENALTY_FREQUENCY = 0.1
const REPEAT_PENALTY_PRESENCE = 0.05

/**
 * Бюджет токенов на «размышления»: сколько модель может думать до ответа.
 * `off` означает «не трогать budgets вовсе» — модель отвечает сразу.
 */
const REASONING_BUDGETS: Record<string, number> = {
  off: 0,
  low: 256,
  medium: 1024,
  high: 4096,
}

function thoughtTokensFor(reasoning: unknown): number {
  if (typeof reasoning !== 'string') return 0
  return REASONING_BUDGETS[reasoning.trim().toLowerCase()] ?? 0
}

/**
 * Стоп-последовательности завершения, которые понимает любая популярная
 * разметка чата. Свои стопы из запроса идут первыми, эти — добивают список,
 * чтобы модель не «дописывала» служебные токены и не начинала заново.
 */
const DEFAULT_STOP_TRIGGERS = ['<|im_end|>', '<|endoftext|>', '<|eot_id|>', '<|end|>', '</s>', '\n\n\n\n']

const controllers = new Map<number, AbortController>()
const cancelled = new Set<number>()

let modulePromise: Promise<AnyRec> | null = null
const llamaInstances = new Map<ComputeMode, Promise<LlamaHandle>>()
/**
 * Строгий жизненный цикл: в процессе живёт ровно одна модель.
 *
 * `activeModelPath` — путь файла, `activeModel` — нативная модель llama.cpp,
 * `activeContext` — её контекст вместе с KV-кешем. Все три обнуляются только
 * через `disposeLoaded()`, поэтому смена модели не может оставить в VRAM
 * «хвост» предыдущей: старые контекст и модель освобождаются ДО загрузки новой.
 */
let activeModelPath: string | null = null
let activeModel: AnyRec | null = null
let activeContext: AnyRec | null = null
/** Чат поверх последовательности контекста: освобождается первым. */
let activeChat: AnyRec | null = null
/** Метаданные активной модели для `/state` (путь, id, бэкенд, контекст). */
let loaded: LoadedModel | null = null
let chain: Promise<unknown> = Promise.resolve()

/**
 * Мультимодальный движок: один `llama-server` на процесс.
 *
 * Держим его отдельно от `loaded`: у сервера нет `LlamaChat`/`LlamaContext`,
 * а память и модальности читаются из его же `/props` и логов. Одна модель на
 * процесс — то же правило, что и для прямого пути: перед стартом сервера
 * текстовые модель и контекст освобождаются.
 */
let server: LlamaServer | null = null
let serverKey = ''
let serverMeta: { modelPath: string; modelId: string | null; mmprojPath: string; variant: string } | null = null

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = chain.then(task, task)
  chain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

async function nlc(): Promise<AnyRec> {
  if (!modulePromise) {
    modulePromise = ensureEngine(ENGINE_DIR, (l) => console.log('[engine] ' + l))
      .then(() => import(engineImportUrl(ENGINE_DIR)) as Promise<AnyRec>)
      .catch((e) => { modulePromise = null; throw e })
  }
  return await modulePromise
}

/**
 * Один экземпляр `getLlama` на режим вычислений.
 *
 * `build: 'never'` — принципиальное требование: node-llama-cpp не должен
 * пытаться собирать llama.cpp из исходников (cmake / Visual Studio), иначе на
 * машине с несовместимым prebuilt CUDA воркер зависает на сборке. С `'never'`
 * несовместимый бэкенд падает сразу с ошибкой, и мы мгновенно идём дальше по
 * лестнице: CUDA → Vulkan → CPU.
 */
async function llama(mode: ComputeMode = 'auto'): Promise<LlamaHandle> {
  const cached = llamaInstances.get(mode)
  if (cached) return await cached

  const created = (async (): Promise<LlamaHandle> => {
    const mod = await nlc()
    const logLevel = mod.LlamaLogLevel?.error
    const backends = installedBackends()
    const attempts: LlamaAttempt[] = []

    for (const gpu of gpuLadder(mode)) {
      const name = backendName(gpu)
      if (!backendInstalled(gpu, backends)) {
        attempts.push({ backend: name, ok: false, error: 'prebuilt-пакет бэкенда не установлен' })
        continue
      }

      const options: AnyRec = { gpu, build: 'never' }
      if (logLevel !== undefined) options.logLevel = logLevel
      try {
        const instance = await mod.getLlama(options)
        const effective = instance.gpu === false || instance.gpu == null ? 'cpu' : String(instance.gpu)
        if (gpu !== false && effective === 'cpu') {
          // Сборка загрузилась, но устройств не нашла — это тихий откат на CPU.
          // Не принимаем его: Vulkan на той же карте в разы быстрее.
          attempts.push({ backend: name, ok: false, error: 'движок откатился на CPU' })
          try {
            await instance.dispose?.()
          } catch {
            /* уже освобождён */
          }
          continue
        }
        attempts.push({ backend: name, ok: true })
        const failed = attempts.filter((attempt) => !attempt.ok)
        if (failed.length > 0) {
          console.warn(
            `[local-node-llm] режим ${mode}: ${failed.map((attempt) => attempt.backend).join(' → ')} не поднялись, ` +
              `использую ${effective}`,
          )
        }
        return { llama: instance, backend: effective, requested: mode, attempts }
      } catch (error) {
        attempts.push({ backend: name, ok: false, error: errorText(error) })
      }
    }

    const detail = attempts
      .map((attempt) => `${attempt.backend}: ${attempt.error ?? 'ok'}`)
      .join(' | ')
    throw new Error(
      `node-llama-cpp не поднял ни один бэкенд в режиме ${mode}. ` +
        'Сборка из исходников отключена (build: \'never\'), поэтому нужен установленный prebuilt-пакет ' +
        `@node-llama-cpp/<платформа>. Попытки: ${detail}`,
    )
  })()

  llamaInstances.set(mode, created)
  try {
    return await created
  } catch (error) {
    llamaInstances.delete(mode)
    throw error
  }
}

/** Установленные бинарные бэкенды `@node-llama-cpp/*` (CUDA, Vulkan, CPU…). */
function installedBackends(): string[] {
  const root = path.join(ENGINE_DIR, 'node_modules', '@node-llama-cpp')
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

/**
 * Полный сброс кэша `getLlama`.
 *
 * Экземпляр держит загруженные CUDA-DLL, поэтому после установки нового
 * runtime его нужно выбросить: иначе движок продолжит работать со старым
 * (или вообще без) CUDA до перезапуска DSH.
 */
async function resetLlama(): Promise<void> {
  await disposeServer()
  await disposeLoaded()
  const cached = [...llamaInstances.values()]
  llamaInstances.clear()
  for (const entry of cached) {
    try {
      const handle = await entry
      await handle.llama?.dispose?.()
    } catch {
      /* экземпляр не поднялся — освобождать нечего */
    }
  }
}

/**
 * Полностью выгружает активную модель и освобождает её VRAM/RAM.
 *
 * Порядок обратный загрузке: чат → контекст → модель. llama.cpp не отдаёт
 * модель, пока на неё ссылается живой контекст, поэтому `dispose()` модели
 * обязан идти последним. Ссылки обнуляются ДО вызова dispose: если освобождение
 * бросит исключение, следующий вызов не станет освобождать наполовину
 * выгруженный объект и не оставит вторую модель в памяти.
 */
async function disposeLoaded(): Promise<void> {
  const chat = activeChat
  const context = activeContext
  const model = activeModel
  loaded = null
  activeChat = null
  activeContext = null
  activeModel = null
  activeModelPath = null
  try {
    chat?.dispose?.()
  } catch (error) {
    console.warn(`[local-node-llm] чат не освободился: ${errorText(error)}`)
  }
  try {
    await context?.dispose?.()
  } catch (error) {
    console.warn(`[local-node-llm] контекст не освободился: ${errorText(error)}`)
  }
  try {
    await model?.dispose?.()
  } catch (error) {
    console.warn(`[local-node-llm] модель не освободилась: ${errorText(error)}`)
  }
}

/* ------------------------------------------------- мультимодальный сервер */

/** Останавливает `llama-server`, если он запущен. */
async function disposeServer(): Promise<void> {
  const current = server
  server = null
  serverKey = ''
  serverMeta = null
  if (!current) return
  try {
    await current.stop()
  } catch (error) {
    console.warn(`[local-node-llm] llama-server не остановился: ${errorText(error)}`)
  }
}

/** Нужен ли мультимодальный путь: есть проектор и установленный бинарник. */
function isServerSpec(spec: ModelSpec): boolean {
  return Boolean(spec.mmprojPath && spec.serverExe)
}

/**
 * Поднимает `llama-server` под конкретную модель и проектор.
 *
 * Ключ включает все параметры, влияющие на память и качество: смена контекста,
 * KV-кеша или размещения проектора обязана перезапустить процесс, иначе
 * настройки в UI и реальность разойдутся.
 */
async function ensureServerModel(spec: ModelSpec): Promise<LlamaServer> {
  if (!spec.serverExe) throw new Error('llama-server не установлен: включите мультимодальный движок в настройках.')
  if (!spec.mmprojPath) throw new Error('Не выбран совместимый проектор (mmproj) для этой модели.')
  if (!existsSync(spec.serverExe)) throw new Error(`Файл llama-server не найден: ${spec.serverExe}`)
  if (!existsSync(spec.mmprojPath)) throw new Error(`Файл проектора не найден: ${spec.mmprojPath}`)

  const key = JSON.stringify([
    spec.modelPath,
    spec.mmprojPath,
    spec.contextSize,
    spec.gpuLayers,
    spec.flashAttention,
    spec.kvCacheType,
    spec.threads ?? null,
    spec.computeMode ?? 'auto',
    spec.serverExe,
    spec.mmprojOnGpu !== false,
  ])
  if (server && serverKey === key) return server

  // Одна модель на процесс: сначала освобождаем всё прежнее, потом грузим.
  await disposeServer()
  await disposeLoaded()

  const started = await LlamaServer.start(
    {
      exe: spec.serverExe,
      modelPath: spec.modelPath,
      mmprojPath: spec.mmprojPath,
      contextSize: spec.contextSize,
      gpuLayers: spec.gpuLayers,
      flashAttention: spec.flashAttention,
      kvCache: spec.kvCacheType,
      threads: spec.threads,
      mmprojOnGpu: spec.mmprojOnGpu !== false,
      computeMode: spec.computeMode ?? 'auto',
      // PATH воркера уже содержит каталог CUDA (applyCudaPath), но дочернему
      // процессу DLL нужны в его собственном PATH — передаём каталог явно.
      cudaRuntimeDir: activeCudaDir ?? undefined,
      // В консоль DSH попадают только важные строки: сервер печатает много
      // служебных сообщений, а полный лог всё равно виден в панели через
      // `server-status`.
      onLog: (line) => {
        if (/\s(E|W)\s/.test(line) || /error|failed|oom|out of memory/i.test(line)) {
          console.log('[llama-server] ' + line)
        }
      },
    },
    spec.serverVariant ?? 'unknown',
  )
  server = started
  serverKey = key
  serverMeta = {
    modelPath: spec.modelPath,
    modelId: spec.modelId ?? spec.model ?? null,
    mmprojPath: spec.mmprojPath,
    variant: spec.serverVariant ?? 'unknown',
  }
  return started
}

/** Живая память GPU через nvidia-smi: у сервера нет API node-llama-cpp. */
let gpuCache: { at: number; total: number; free: number; used: number; name: string } | null = null

function gpuMemory(): Promise<{ total: number; free: number; used: number; name: string }> {
  const cached = gpuCache
  if (cached && Date.now() - cached.at < 2500) {
    return Promise.resolve({ total: cached.total, free: cached.free, used: cached.used, name: cached.name })
  }
  return new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'],
      // Под нагрузкой nvidia-smi отвечает несколько секунд: короткий таймаут
      // давал нули и панель показывала «VRAM 0».
      { timeout: 8000, windowsHide: true },
      (error, stdout) => {
        const empty = { total: 0, free: 0, used: 0, name: '' }
        if (error) return resolve(empty)
        const line = String(stdout).split(/\r?\n/).find((item) => item.trim())
        if (!line) return resolve(empty)
        const parts = line.split(',').map((item) => item.trim())
        const total = Math.round(Number(parts[1]) * 1024 * 1024) || 0
        const free = Math.round(Number(parts[2]) * 1024 * 1024) || 0
        const value = { total, free, used: Math.max(0, total - free), name: parts[0] ?? '' }
        gpuCache = { at: Date.now(), ...value }
        resolve(value)
      },
    )
  })
}

/** Системные сообщения + история в формате OpenAI для llama-server. */
function buildServerMessages(request: GenerateRequest): { messages: ServerChatRequest['messages']; text: string } {
  const messages: ServerChatRequest['messages'] = []
  const systemParts: string[] = []
  if (typeof request.system === 'string' && request.system.trim()) systemParts.push(request.system.trim())

  const turns: { role: 'user' | 'assistant'; parts: MediaPart[] }[] = []
  for (const message of request.messages ?? []) {
    const role: 'user' | 'assistant' = message.role === 'assistant' ? 'assistant' : 'user'
    const parts: MediaPart[] = []
    if (Array.isArray(message.parts) && message.parts.length) {
      for (const part of message.parts) {
        if (part.type === 'text') {
          if (part.text?.trim()) parts.push({ type: 'text', text: part.text })
        } else if (part.data) {
          parts.push(part)
        }
      }
    } else if (typeof message.text === 'string' && message.text.trim()) {
      parts.push({ type: 'text', text: message.text })
    }
    if (!parts.length) continue
    if (message.role === 'system' || message.role === 'developer') {
      for (const part of parts) if (part.type === 'text' && part.text) systemParts.push(part.text.trim())
      continue
    }
    turns.push({ role, parts })
  }

  if (systemParts.length) messages.push({ role: 'system', content: systemParts.join('\n\n') })
  for (const turn of turns) {
    const hasMedia = turn.parts.some((part) => part.type !== 'text')
    if (!hasMedia) {
      messages.push({ role: turn.role, content: turn.parts.map((part) => part.text ?? '').join('\n') })
      continue
    }
    // Порядок блоков сохраняется: текст до картинки остаётся до неё.
    const content: ServerContentPart[] = turn.parts.map((part) => {
      if (part.type === 'text') return { type: 'text', text: part.text ?? '' }
      const mediaType = part.mediaType || (part.type === 'image' ? 'image/png' : 'audio/wav')
      const dataUri = `data:${mediaType};base64,${part.data ?? ''}`
      return part.type === 'image' ? { type: 'image', dataUri } : { type: 'audio', dataUri }
    })
    messages.push({ role: turn.role, content })
  }
  if (!messages.length || messages[messages.length - 1].role !== 'user') {
    messages.push({ role: 'user', content: 'Продолжай ответ.' })
  }

  const text = messages
    .map((message) => (typeof message.content === 'string'
      ? message.content
      : message.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')))
    .join('\n')
  return { messages, text }
}

/**
 * Сравнивает два пути как один и тот же файл.
 *
 * Хост присылает путь уже разрешённым (`realpath`), а в памяти лежит путь из
 * сканера: если каталог моделей — символьная ссылка или junction, строки
 * разойдутся. Поэтому после обычного сравнения пробуем `realpath` обоих путей.
 */
function sameFile(left: string, right: string): boolean {
  const normalize = (value: string): string => path.resolve(value).toLowerCase()
  if (normalize(left) === normalize(right)) return true
  try {
    return normalize(realpathSync(left)) === normalize(realpathSync(right))
  } catch {
    return false
  }
}

/**
 * Выгружает загруженную модель и освобождает её RAM/VRAM.
 *
 * `modelPath` ограничивает выгрузку одной моделью: хост удаляет конкретный
 * `.gguf`, и выгружать ради этого другую модель нельзя — следующая генерация
 * снова её загрузит. Без пути активная модель выгружается целиком.
 *
 * Возвращает, была ли реально выгружена модель и какой файл держался в памяти.
 */
async function unloadModel(modelPath?: unknown): Promise<AnyRec> {
  const currentPath = activeModelPath ?? serverMeta?.modelPath ?? null
  const currentName = currentPath ? path.basename(currentPath).replace(/\.gguf$/i, '') : null
  const wanted = typeof modelPath === 'string' && modelPath.trim() ? modelPath.trim() : ''
  // Путь ограничивает выгрузку только при удалении конкретного файла. Кнопка
  // «Выгрузить модель из VRAM» пути не присылает — тогда освобождается всё.
  if (wanted && currentPath && !sameFile(currentPath, wanted)) {
    return { unloaded: false, modelPath: currentPath, modelName: currentName }
  }
  const hadModel = Boolean(activeModel || activeContext || activeChat || server)
  await disposeServer()
  await disposeLoaded()
  return { unloaded: hadModel, modelPath: currentPath, modelName: currentName }
}

/**
 * Живое состояние памяти и единственной загруженной модели.
 *
 * Опрашивается панелью настроек и маршрутом `/state`, поэтому намеренно не
 * поднимает `getLlama`: если бэкенд ещё не создавался, возвращаем нули, а не
 * грузим CUDA/Vulkan ради двух чисел. Заодно это единственный источник правды
 * о том, какая модель реально держится в VRAM прямо сейчас.
 */
async function memoryState(mode: ComputeMode = 'auto'): Promise<AnyRec> {
  const current = loaded
  // Мультимодальный сервер живёт отдельным процессом: у него нет
  // `getVramState`, зато есть точные размеры буферов из собственных логов и
  // `/props`, а живую память GPU отдаёт nvidia-smi.
  if (server && serverMeta) {
    const info = server.info
    const gpu = await gpuMemory()
    // Точный расход VRAM из логов llama.cpp; если разбор ещё не дошёл до
    // строк с буферами — сумма известных частей.
    const measured = info.vramUsedMiB ?? null
    const usedBytes = Math.round(
      (measured ??
        (info.modelBufferMiB ?? 0) +
          (info.kvCacheMiB ?? 0) +
          (info.computeBufferMiB ?? 0) +
          (info.mediaBufferMiB ?? 0) +
          (info.mmprojMiB ?? 0)) * 1024 * 1024,
    )
    // Если nvidia-smi недоступен, объём VRAM берётся из лога старта сервера.
    const vramTotal = gpu.total || Math.round((info.deviceTotalMiB ?? 0) * 1024 * 1024)
    const vramFree = gpu.free || Math.round((info.deviceFreeMiB ?? 0) * 1024 * 1024)
    const vramUsed = gpu.used || Math.max(0, vramTotal - vramFree)
    return {
      loaded: true,
      mode: 'server',
      modelPath: serverMeta.modelPath,
      modelId: serverMeta.modelId,
      modelName: path.basename(serverMeta.modelPath).replace(/\.gguf$/i, ''),
      backend: 'llama-server',
      contextSize: info.contextSize || null,
      modelVramBytes: usedBytes,
      modelRamBytes: 0,
      vramTotalBytes: vramTotal,
      vramFreeBytes: vramFree,
      vramUsedBytes: vramUsed,
      ramTotalBytes: os.totalmem(),
      ramFreeBytes: os.freemem(),
      server: {
        pid: info.pid,
        port: info.port,
        variant: serverMeta.variant,
        mmprojPath: serverMeta.mmprojPath,
        vision: info.vision,
        audio: info.audio,
        layersOffloaded: info.layersOffloaded,
        layersTotal: info.layersTotal,
        modelBufferMiB: info.modelBufferMiB,
        hostModelMiB: info.hostModelMiB,
        kvCacheMiB: info.kvCacheMiB,
        computeBufferMiB: info.computeBufferMiB,
        mediaBufferMiB: info.mediaBufferMiB,
        mmprojMiB: info.mmprojMiB,
        vramUsedMiB: info.vramUsedMiB,
        logs: info.logs.slice(-12),
      },
    }
  }

  // Счётчики читаются у того экземпляра getLlama, который реально держит модель:
  // после смены режима вычислений в кэше может лежать другой, пустой экземпляр.
  const cached = llamaInstances.get(mode) ?? [...llamaInstances.values()][0]
  const handle = current?.llama ?? (cached ? await safe<LlamaHandle | null>(() => cached, null) : null)
  const instance = handle ? handle.llama : null
  const vram = instance ? await safe<AnyRec>(() => instance.getVramState(), {}) : {}
  const ram = instance ? await safe<AnyRec>(() => instance.getRamState(), {}) : {}
  const vramTotal = bytesOf(vram?.total) || bytesOf(vram?.vramTotal) || bytesOf(vram?.size)
  const vramFree = bytesOf(vram?.free) || bytesOf(vram?.vramFree)
  const vramUsed = bytesOf(vram?.used) || Math.max(0, vramTotal - vramFree)
  const ramTotal = bytesOf(ram?.total) || os.totalmem()
  const ramFree = bytesOf(ram?.free) || os.freemem()
  const modelPath = current ? current.modelPath : activeModelPath
  // Точный след модели в VRAM: llama.cpp ведёт его сам. Во время выгрузки
  // `current` уже null, поэтому запрос обёрнут в safe().
  const modelVram = current ? await safe<number>(() => bytesOf(current.model?.memoryUsage?.vram), 0) : 0
  const modelRam = current ? await safe<number>(() => bytesOf(current.model?.memoryUsage?.ram), 0) : 0
  return {
    loaded: Boolean(current && activeModel && activeContext),
    modelPath,
    modelId: current ? current.modelId : null,
    modelName: modelPath ? path.basename(modelPath).replace(/\.gguf$/i, '') : null,
    backend: current ? current.backend : handle ? handle.backend : null,
    contextSize: current ? current.effective.contextSize : null,
    modelVramBytes: modelVram,
    modelRamBytes: modelRam,
    vramTotalBytes: vramTotal,
    vramFreeBytes: vramFree,
    vramUsedBytes: vramUsed,
    ramTotalBytes: ramTotal,
    ramFreeBytes: ramFree,
  }
}

/**
 * Типы KV-кеша. Квантование V-кеша в llama.cpp работает только вместе с flash
 * attention, поэтому без него принудительно F16 — иначе createContext падает
 * с «Failed to create context».
 */
function kvTypes(kvCache: 'q8_0' | 'f16', flashAttention: boolean): { keyType: string; valueType: string } {
  const quantized = kvCache === 'q8_0' && flashAttention
  return { keyType: quantized ? 'Q8_0' : 'F16', valueType: quantized ? 'Q8_0' : 'F16' }
}

/** Лестница контекстов для фолбэка: запрошенный → … → 4096. */
function contextLadder(requested: number): number[] {
  const ladder: number[] = [Math.max(512, Math.round(requested))]
  let current = ladder[0]
  while (current > 4096) {
    current = Math.max(4096, Math.round(current / 2 / 512) * 512)
    if (ladder[ladder.length - 1] === current) break
    ladder.push(current)
  }
  if (ladder[ladder.length - 1] > 4096) ladder.push(4096)
  return [...new Set(ladder)]
}

/** «UNKNOWN» от llama.cpp бесполезен: дописываем человеческую причину. */
function describeFailure(error: unknown): string {
  const text = errorText(error).trim()
  if (!text || /^unknown$/i.test(text) || /failed to create context/i.test(text)) {
    return 'llama.cpp не смог создать контекст — обычно не хватает VRAM/RAM под выбранный контекст или KV-кеш'
  }
  return text
}

async function ensureModel(spec: ModelSpec): Promise<LoadedModel> {
  const mode = spec.computeMode ?? 'auto'
  const requestedId = spec.modelId ?? spec.model ?? null
  const targetPath = spec.modelPath

  // Текстовый путь и мультимодальный сервер не должны жить одновременно:
  // проектор и веса конкурируют за VRAM. Если сервер остался от прошлого
  // запроса, он освобождается до инициализации бэкенда.
  if (server) await disposeServer()

  // Строгий жизненный цикл: одна модель на процесс. Смена пути или id в чате
  // означает, что прежние контекст и модель обязаны уйти из VRAM ДО того, как
  // будет поднят бэкенд. Иначе CUDA/Vulkan инициализируется, пока старая модель
  // держит память, и обе модели остаются в VRAM одновременно.
  const pathChanged = activeModelPath !== null && !sameFile(activeModelPath, targetPath)
  const idChanged =
    requestedId !== null && loaded !== null && loaded.modelId !== null && requestedId !== loaded.modelId
  const stale =
    (activeModel !== null || activeContext !== null) && (activeModelPath === null || pathChanged || idChanged)
  if (stale) await disposeLoaded()

  const handle = await llama(mode)
  // На CPU-бэкенде выгружать слои некуда: 'auto' от llama.cpp означает «сколько
  // поместится на GPU», и без GPU загрузка падала бы с ошибкой.
  const gpuLayers = handle.backend === 'cpu' ? 0 : spec.gpuLayers
  const key = JSON.stringify([
    spec.modelPath,
    spec.contextSize,
    gpuLayers,
    spec.flashAttention,
    spec.kvCacheType,
    spec.threads ?? null,
    mode,
    handle.backend,
  ])
  if (loaded && loaded.key === key && activeModel && activeContext) return loaded
  // Тот же файл, но другие параметры (контекст, KV-кеш, режим): старые контекст
  // и модель освобождаются, чтобы два KV-кеша не делили VRAM.
  await disposeLoaded()

  const mod = await nlc()
  const instance = handle.llama

  const loadModelWith = async (kvCache: 'q8_0' | 'f16', flashAttention: boolean): Promise<AnyRec> => {
    const kv = kvTypes(kvCache, flashAttention)
    return await instance.loadModel({
      modelPath: spec.modelPath,
      gpuLayers,
      useMmap: 'auto',
      defaultContextFlashAttention: flashAttention,
      experimentalDefaultContextKvCacheKeyType: kv.keyType,
      experimentalDefaultContextKvCacheValueType: kv.valueType,
    })
  }

  let model: AnyRec
  try {
    model = await loadModelWith(spec.kvCacheType, spec.flashAttention)
  } catch (error) {
    throw new Error(`Не удалось загрузить модель ${path.basename(spec.modelPath)}: ${describeFailure(error)}`)
  }
  // Нативная модель сразу становится активной: если createContext упадёт,
  // disposeLoaded() освободит именно её, а не потеряет ссылку.
  activeModel = model
  activeModelPath = targetPath

  const variants: { flashAttention: boolean; kvCache: 'q8_0' | 'f16' }[] = [
    { flashAttention: spec.flashAttention, kvCache: spec.kvCacheType },
  ]
  if (spec.flashAttention) variants.push({ flashAttention: false, kvCache: 'f16' })

  const attempts: string[] = []
  for (const variant of variants) {
    // KV-типы задаются при загрузке модели, поэтому смена варианта требует
    // перезагрузки: иначе q8_0 V-кеш снова уронит createContext.
    if (variant.flashAttention !== spec.flashAttention) {
      try {
        await model.dispose?.()
      } catch {
        /* уже освобождена */
      }
      activeModel = null
      activeModelPath = null
      try {
        model = await loadModelWith(variant.kvCache, variant.flashAttention)
        activeModel = model
        activeModelPath = targetPath
      } catch (error) {
        attempts.push(`${variant.flashAttention ? 'FA вкл' : 'FA выкл'} / KV ${variant.kvCache}: ${describeFailure(error)}`)
        continue
      }
    }

    for (const contextSize of contextLadder(spec.contextSize)) {
      let context: AnyRec | null = null
      try {
        const created: AnyRec = await model.createContext({
          contextSize,
          flashAttention: variant.flashAttention,
          ...(spec.threads ? { threads: spec.threads } : {}),
        })
        context = created
        const sequence = created.getSequence()
        const chat = new mod.LlamaChat({ contextSequence: sequence, chatWrapper: 'auto' })
        activeModel = model
        activeContext = created
        activeChat = chat
        activeModelPath = targetPath
        const next: LoadedModel = {
          key,
          modelPath: targetPath,
          modelId: requestedId,
          llama: handle,
          model,
          context: created,
          chat,
          backend: handle.backend,
          effective: {
            contextSize,
            flashAttention: variant.flashAttention,
            kvCache: variant.kvCache,
          },
        }
        loaded = next
        if (contextSize !== spec.contextSize || variant.flashAttention !== spec.flashAttention) {
          console.warn(
            `[local-node-llm] контекст создан с фолбэком: ${contextSize} токенов, flashAttention=${variant.flashAttention}, KV=${variant.kvCache}`,
          )
        }
        return next
      } catch (error) {
        // Контекст мог создаться, а чат поверх него — нет: освобождаем контекст,
        // иначе он остался бы в VRAM без ссылки.
        if (context) {
          try {
            await context.dispose?.()
          } catch {
            /* уже освобождён */
          }
        }
        attempts.push(
          `${contextSize} токенов / flashAttention ${variant.flashAttention ? 'вкл' : 'выкл'} / KV ${variant.kvCache}: ${describeFailure(error)}`,
        )
      }
    }
  }

  await disposeLoaded()
  throw new Error(
    `Не удалось создать контекст для ${path.basename(spec.modelPath)} (запрошено ${spec.contextSize} токенов, бэкенд ${handle.backend}). ` +
      `Попытки: ${attempts.join(' | ')}. ` +
      'Уменьшите контекст, включите flash attention или переключитесь на Hybrid/CPU.',
  )
}

function countTokens(model: AnyRec, text: string): number {
  if (!text) return 0
  try {
    return model.tokenize(text).length
  } catch {
    return Math.max(1, Math.ceil(text.length / 4))
  }
}

function parseToolCall(body: string): { name: string; args: unknown } | null {
  const raw = body.trim()
  const candidates = [raw]
  const unfenced = raw
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/, '')
    .trim()
  if (unfenced !== raw) candidates.push(unfenced)

  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate)
      if (!value || typeof value !== 'object') continue
      const name = (value as AnyRec).name ?? (value as AnyRec).tool ?? (value as AnyRec).function?.name
      if (typeof name !== 'string' || !name) continue
      const args =
        (value as AnyRec).arguments ??
        (value as AnyRec).args ??
        (value as AnyRec).parameters ??
        (value as AnyRec).function?.arguments ??
        {}
      return { name, args }
    } catch {
      /* try the next candidate */
    }
  }
  return null
}

/** Текст из чанка `onResponseChunk`: обычный `text` или отдельный токен. */
function responseChunkText(chunk: AnyRec): string {
  if (typeof chunk?.text === 'string') return chunk.text
  if (typeof chunk?.token === 'string') return chunk.token
  return ''
}

/** Turns the model's raw text stream into DSH `StreamChunk`s. */
class ChunkWriter {
  private nextIndex = 0
  private textIndex = -1
  private textContent = ''
  private reasoningIndex = -1
  private reasoningContent = ''
  private pending = ''
  private textChars = 0
  private reasoningChars = 0
  private calls = 0
  /** Весь видимый текст ответа: нужен для usage, когда сервер не прислал счётчики. */
  private answer = ''

  constructor(private readonly emit: (chunk: AnyRec) => void) {}

  /** Накопленный текст ответа (без «размышлений» и tool-call'ов). */
  answerText(): string {
    return this.answer
  }

  get toolCalls(): number {
    return this.calls
  }

  get wroteText(): boolean {
    return this.textChars > 0
  }

  get wroteReasoning(): boolean {
    return this.reasoningChars > 0
  }

  feed(text: string): void {
    if (!text) return
    this.pending += text
    this.drain()
  }

  /**
   * Обрабатывает чанк `onResponseChunk`: «мысли» модели (`segmentType:
   * 'thought'`) идут отдельным блоком `reasoning`, обычный текст — как раньше
   * через буфер вырезания `<tool_call>`.
   */
  feedResponse(chunk: AnyRec): void {
    const text = responseChunkText(chunk)
    if (!text) return
    if (chunk?.segmentType === 'thought') {
      this.feedReasoning(text)
      return
    }
    this.feed(text)
  }

  flush(): void {
    if (this.pending) {
      this.writeText(this.pending)
      this.pending = ''
    }
    this.closeReasoning()
    if (!this.wroteText && this.calls === 0) this.openText()
    this.closeText()
  }

  private drain(): void {
    for (;;) {
      const open = this.pending.indexOf(TOOL_OPEN)
      if (open < 0) {
        const keep = TOOL_OPEN.length - 1
        if (this.pending.length > keep) {
          this.writeText(this.pending.slice(0, this.pending.length - keep))
          this.pending = this.pending.slice(this.pending.length - keep)
        }
        return
      }
      if (open > 0) {
        this.writeText(this.pending.slice(0, open))
        this.pending = this.pending.slice(open)
        continue
      }
      const close = this.pending.indexOf(TOOL_CLOSE, TOOL_OPEN.length)
      if (close < 0) return
      const body = this.pending.slice(TOOL_OPEN.length, close)
      this.pending = this.pending.slice(close + TOOL_CLOSE.length)
      const call = parseToolCall(body)
      if (call) this.writeTool(call.name, call.args)
      else this.writeText(TOOL_OPEN + body + TOOL_CLOSE)
    }
  }

  private feedReasoning(text: string): void {
    if (!text) return
    // Хвост текста, ждавший проверки на `<tool_call>`, дописываем до блока
    // reasoning: иначе он оказался бы внутри чужого блока.
    if (this.pending) {
      this.writeText(this.pending)
      this.pending = ''
    }
    this.writeReasoning(text)
  }

  private openText(): void {
    if (this.textIndex >= 0) return
    this.closeReasoning()
    this.textIndex = this.nextIndex++
    this.textContent = ''
    this.emit({ type: 'block-start', index: this.textIndex, blockType: 'text' })
  }

  private writeText(text: string): void {
    if (!text) return
    this.openText()
    this.textChars += text.length
    this.textContent += text
    this.answer += text
    this.emit({ type: 'text-delta', index: this.textIndex, text })
  }

  private closeText(): void {
    if (this.textIndex < 0) return
    const index = this.textIndex
    const block = { type: 'text', text: this.textContent }
    this.textIndex = -1
    this.textContent = ''
    this.emit({ type: 'block-end', index, block })
  }

  private openReasoning(): void {
    if (this.reasoningIndex >= 0) return
    this.closeText()
    this.reasoningIndex = this.nextIndex++
    this.reasoningContent = ''
    this.emit({ type: 'block-start', index: this.reasoningIndex, blockType: 'reasoning' })
  }

  private writeReasoning(text: string): void {
    if (!text) return
    this.openReasoning()
    this.reasoningChars += text.length
    this.reasoningContent += text
    this.emit({ type: 'reasoning-delta', index: this.reasoningIndex, text })
  }

  private closeReasoning(): void {
    if (this.reasoningIndex < 0) return
    const index = this.reasoningIndex
    const block = { type: 'reasoning', text: this.reasoningContent }
    this.reasoningIndex = -1
    this.reasoningContent = ''
    this.emit({ type: 'block-end', index, block })
  }

  /** «Размышления» из структурированного ответа сервера. */
  feedThought(text: string): void {
    if (!text) return
    this.feedReasoning(text)
  }

  /**
   * Готовый tool-call из структурированного ответа сервера.
   *
   * Прямой путь через `node-llama-cpp` парсит `<tool_call>` из текста, а
   * `llama-server` с `--jinja` отдаёт tool-call'ы отдельными дельтами — их
   * не нужно искать в тексте и склеивать регуляркой.
   */
  writeToolCall(name: string, args: unknown): void {
    if (!name) return
    this.writeTool(name, args)
  }

  private writeTool(name: string, args: unknown): void {
    this.closeText()
    this.calls += 1
    const index = this.nextIndex++
    const id = `call_${this.calls}_${Date.now().toString(36)}`
    const argsJson = JSON.stringify(args ?? {})
    this.emit({ type: 'block-start', index, blockType: 'tool-call' })
    this.emit({ type: 'tool-call-delta', index, id, name, argumentsDelta: argsJson })
    this.emit({ type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: argsJson } })
  }
}

function buildHistory(request: GenerateRequest): AnyRec[] {
  const history: AnyRec[] = []
  const systemParts: string[] = []
  const turns: ChatTurn[] = []

  if (typeof request.system === 'string' && request.system.trim()) {
    systemParts.push(request.system.trim())
  }
  for (const message of request.messages ?? []) {
    const text = typeof message.text === 'string' ? message.text : ''
    if (message.role === 'system' || message.role === 'developer') {
      if (text.trim()) systemParts.push(text.trim())
      continue
    }
    if (!text.trim()) continue
    turns.push({ role: message.role === 'assistant' ? 'assistant' : 'user', text })
  }

  if (systemParts.length) history.push({ type: 'system', text: systemParts.join('\n\n') })
  for (const turn of turns) {
    if (turn.role === 'assistant') history.push({ type: 'model', response: [turn.text] })
    else history.push({ type: 'user', text: turn.text })
  }
  if (history.length === 0 || history[history.length - 1].type !== 'user') {
    history.push({ type: 'user', text: 'Продолжай ответ.' })
  }
  return history
}

function historyText(history: AnyRec[]): string {
  return history
    .map((item) => {
      if (typeof item.text === 'string') return item.text
      if (Array.isArray(item.response)) return item.response.join('')
      return ''
    })
    .join('\n')
}

/**
 * Стоп-последовательности для генерации: сначала явные из запроса, затем
 * стандартные токены завершения. Пустые строки и дубликаты отбрасываются:
 * `customStopTriggers` с пустым триггером останавливает генерацию сразу.
 */
function stopTriggers(requested: unknown): string[] {
  const out: string[] = []
  const push = (value: unknown): void => {
    if (typeof value !== 'string') return
    const text = value.replace(/\r\n/g, '\n')
    if (!text || out.includes(text)) return
    out.push(text)
  }
  if (Array.isArray(requested)) for (const value of requested) push(value)
  for (const value of DEFAULT_STOP_TRIGGERS) push(value)
  return out
}

/**
 * Токены, которые уже посчитаны в KV-кэше последовательности.
 *
 * node-llama-cpp не считает промпт заново целиком: перед генерацией он
 * сравнивает токены нового промпта с состоянием последовательности и стирает
 * только расходящийся хвост (`LlamaContextSequence.adaptStateToTokens`), так что
 * общий префикс — системный промпт и вся история — остаётся в KV-кэше. Мы
 * снимаем состояние до генерации и после неё, чтобы честно показать в usage,
 * сколько токенов пришло из кэша, а не «Cache hit 0%».
 */
function sequenceTokens(sequence: AnyRec | null | undefined): number[] {
  try {
    const tokens = sequence?.contextTokens
    if (!Array.isArray(tokens)) return []
    return tokens.map((token: AnyRec) =>
      typeof token === 'object' && token !== null ? Number(token.token ?? token.tokenId ?? NaN) : Number(token),
    )
  } catch {
    return []
  }
}

function commonPrefixLength(left: number[], right: number[]): number {
  const limit = Math.min(left.length, right.length)
  let index = 0
  while (index < limit && left[index] === right[index]) index += 1
  return index
}

async function runGenerate(job: AnyRec): Promise<void> {
  const emit = (chunk: AnyRec): void => port!.postMessage({ id: job.id, event: 'chunk', chunk })

  if (cancelled.delete(job.id)) {
    port!.postMessage({ id: job.id, event: 'aborted' })
    return
  }

  const request = (job.request ?? {}) as GenerateRequest
  const spec = job.spec as ModelSpec
  // Мультимодальная модель идёт через llama-server: в node-llama-cpp@3.22.4
  // MTMD нет вовсе, поэтому проектор там просто некуда передать.
  if (isServerSpec(spec)) {
    await runServerGenerate(job, spec, request, emit)
    return
  }
  const state = await ensureModel(spec)
  if (cancelled.delete(job.id)) {
    port!.postMessage({ id: job.id, event: 'aborted' })
    return
  }

  const controller = new AbortController()
  controllers.set(job.id, controller)
  const writer = new ChunkWriter(emit)

  // Одна и та же последовательность живёт между запросами: снимаем её состояние,
  // чтобы посчитать переиспользованный префикс.
  let sequence: AnyRec | null = null
  try {
    sequence = state.chat.sequence ?? state.context.getSequence?.() ?? null
  } catch {
    sequence = null
  }
  const cachedBefore = sequenceTokens(sequence)

  try {
    const history = buildHistory(request)
    const options: AnyRec = {
      signal: controller.signal,
      onResponseChunk: (chunk: AnyRec) => writer.feedResponse(chunk),
    }
    if (typeof request.temperature === 'number') options.temperature = request.temperature
    if (typeof request.maxTokens === 'number' && request.maxTokens > 0) options.maxTokens = request.maxTokens
    const thoughtTokens = thoughtTokensFor(request.reasoning)
    if (thoughtTokens > 0) options.budgets = { thoughtTokens }
    const stops = stopTriggers(request.stop)
    if (stops.length) options.customStopTriggers = stops
    options.repeatPenalty = {
      penalty:
        typeof request.repeatPenalty === 'number' && Number.isFinite(request.repeatPenalty) && request.repeatPenalty > 0
          ? request.repeatPenalty
          : REPEAT_PENALTY_DEFAULT,
      lastTokens: REPEAT_PENALTY_LAST_TOKENS,
      frequencyPenalty: REPEAT_PENALTY_FREQUENCY,
      presencePenalty: REPEAT_PENALTY_PRESENCE,
    }

    const response = await state.chat.generateResponse(history, options)
    writer.flush()

    const outputText = typeof response?.response === 'string' ? response.response : ''
    const inputTokens = countTokens(state.model, historyText(history))
    const outputTokens = countTokens(state.model, outputText)
    // Общий префикс до/после генерации — ровно те токены, которые llama.cpp
    // взял из KV-кэша вместо повторного счёта.
    const reusedTokens = commonPrefixLength(cachedBefore, sequenceTokens(sequence))
    const cacheReadTokens = Math.max(0, Math.min(reusedTokens, inputTokens))
    const maxTokens = typeof request.maxTokens === 'number' ? request.maxTokens : 0
    const kind =
      writer.toolCalls > 0
        ? 'tool-calls'
        : maxTokens > 0 && outputTokens >= maxTokens
          ? 'max-tokens'
          : 'stop'

    emit({
      type: 'usage',
      usage: {
        inputTokens,
        cacheReadTokens,
        cacheWriteTokens: Math.max(0, inputTokens - cacheReadTokens),
        outputTokens,
        reasoningTokens: 0,
        totalTokens: inputTokens + outputTokens,
      },
    })
    emit({ type: 'finish', reason: { kind } })
    port!.postMessage({ id: job.id, event: 'done' })
  } catch (error) {
    if (controller.signal.aborted) {
      port!.postMessage({ id: job.id, event: 'aborted' })
      return
    }
    throw error
  } finally {
    controllers.delete(job.id)
  }
}

/**
 * Генерация через `llama-server` (мультимодальный путь).
 *
 * Отличия от прямого пути: изображения и аудио уходят нативными блоками
 * `image_url`/`input_audio`, tool-call'ы приходят структурой, а расход
 * токенов считает сам сервер — он точнее локальной оценки.
 */
async function runServerGenerate(
  job: AnyRec,
  spec: ModelSpec,
  request: GenerateRequest,
  emit: (chunk: AnyRec) => void,
): Promise<void> {
  const handle = await ensureServerModel(spec)
  if (cancelled.delete(job.id)) {
    port!.postMessage({ id: job.id, event: 'aborted' })
    return
  }

  const controller = new AbortController()
  controllers.set(job.id, controller)
  const writer = new ChunkWriter(emit)
  const { messages, text } = buildServerMessages(request)
  let promptTokens = 0
  let completionTokens = 0
  let cachedTokens = 0
  let finishReason = 'stop'

  try {
    const chatRequest: ServerChatRequest = {
      messages,
      temperature: request.temperature,
      maxTokens: request.maxTokens,
      stop: stopTriggers(request.stop),
      tools: Array.isArray(request.tools) && request.tools.length ? request.tools : undefined,
      // Gemma 4 включает «размышления» переменной шаблона enable_thinking.
      // Без явного значения сервер оставил бы их включёнными по умолчанию,
      // хотя `resolveModel()` объявляет `off` уровнем по умолчанию.
      thinking: typeof request.reasoning === 'string' ? request.reasoning !== 'off' : false,
    }

    for await (const event of streamChat(handle.info.baseUrl, chatRequest, controller.signal, handle.key)) {
      switch (event.type) {
        case 'text':
          writer.feed(event.text)
          break
        case 'reasoning':
          writer.feedThought(event.text)
          break
        case 'tool-call':
          writer.writeToolCall(event.name, parseArgumentsSafe(event.arguments))
          break
        case 'usage':
          promptTokens = event.promptTokens
          completionTokens = event.completionTokens
          cachedTokens = event.cachedTokens ?? 0
          break
        case 'finish':
          finishReason = event.reason
          break
        default:
          break
      }
    }
    writer.flush()

    // Сервер считает токены сам; если usage не пришёл (старая сборка), падаем
    // на локальную оценку по тексту, а не показываем нули.
    const inputTotal = promptTokens || countTokensApprox(text)
    const outputTotal = completionTokens || countTokensApprox(collectText(writer))
    const inputTokens = Math.max(0, inputTotal - cachedTokens)
    const maxTokens = typeof request.maxTokens === 'number' ? request.maxTokens : 0
    const kind =
      writer.toolCalls > 0
        ? 'tool-calls'
        : finishReason === 'length' || (maxTokens > 0 && outputTotal >= maxTokens)
          ? 'max-tokens'
          : 'stop'

    emit({
      type: 'usage',
      usage: {
        inputTokens,
        cacheReadTokens: cachedTokens,
        cacheWriteTokens: Math.max(0, inputTotal - cachedTokens),
        outputTokens: outputTotal,
        reasoningTokens: 0,
        totalTokens: inputTotal + outputTotal,
      },
    })
    emit({ type: 'finish', reason: { kind } })
    port!.postMessage({ id: job.id, event: 'done' })
  } catch (error) {
    if (controller.signal.aborted) {
      port!.postMessage({ id: job.id, event: 'aborted' })
      return
    }
    // Процесс мог умереть: тогда следующий запрос обязан поднять его заново.
    await disposeServer()
    throw error
  } finally {
    controllers.delete(job.id)
  }
}

/** Аргументы tool-call приходят строкой JSON; кривой JSON не должен ронять ответ. */
function parseArgumentsSafe(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

/** Грубая оценка токенов без модели: только когда сервер не прислал usage. */
function countTokensApprox(text: string): number {
  return text ? Math.max(1, Math.ceil(text.length / 4)) : 0
}

/** Текст ответа из writer'а для оценки токенов. */
function collectText(writer: ChunkWriter): string {
  return writer.answerText()
}

async function safe<T>(run: () => T | Promise<T>, fallback: T): Promise<T> {
  try {
    return await run()
  } catch {
    return fallback
  }
}

function bytesOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function packageVersion(name: string): string | null {
  try {
    const raw = readFileSync(path.join(PACKAGE_DIR, 'node_modules', name, 'package.json'), 'utf8')
    const parsed = JSON.parse(raw) as AnyRec
    return typeof parsed.version === 'string' ? parsed.version : null
  } catch {
    return null
  }
}

async function runProbe(job: AnyRec): Promise<void> {
  const mode = (job.mode ?? 'auto') as ComputeMode
  const mod = await nlc()
  const handle = await llama(mode)
  const instance = handle.llama
  const vram = await safe<AnyRec>(() => instance.getVramState(), {})
  const ram = await safe<AnyRec>(() => instance.getRamState(), {})
  const cpus = os.cpus()
  const gpuNames = await safe<string[]>(() => instance.getGpuDeviceNames(), [])

  const vramTotal = bytesOf(vram?.total) || bytesOf(vram?.vramTotal) || bytesOf(vram?.size)
  const vramFree = bytesOf(vram?.free) || bytesOf(vram?.vramFree)
  const vramUsed = bytesOf(vram?.used) || Math.max(0, vramTotal - vramFree)
  const ramTotal = bytesOf(ram?.total) || os.totalmem()
  const ramFree = bytesOf(ram?.free) || os.freemem()

  const backends = installedBackends()
  const activeGpu = instance.gpu === false || instance.gpu == null ? 'cpu' : String(instance.gpu)

  port!.postMessage({
    id: job.id,
    event: 'probe-result',
    value: {
      mode,
      gpu: activeGpu,
      gpuAccelerated: activeGpu !== 'cpu',
      /** Что реально поднялось: cuda, vulkan, metal или cpu. */
      backend: handle.backend,
      /** История перебора бэкендов: видно, что CUDA упал, а Vulkan сработал. */
      backendAttempts: handle.attempts,
      buildType: String(instance.buildType ?? 'unknown'),
      gpuNames,
      gpuCount: gpuNames.length,
      supportsGpuOffloading: Boolean(instance.supportsGpuOffloading),
      vramTotalBytes: vramTotal,
      vramFreeBytes: vramFree,
      vramUsedBytes: vramUsed,
      ramTotalBytes: ramTotal,
      ramFreeBytes: ramFree,
      cpuModel: cpus[0]?.model ?? 'unknown',
      cpuCores: cpus.length,
      cpuSpeedMhz: cpus[0]?.speed ?? 0,
      threads: Number(instance.maxThreads ?? 0) || Math.max(1, Math.floor(cpus.length / 2)),
      llamaVersion: String(mod.LlamaLogLevel ? 'node-llama-cpp' : 'node-llama-cpp'),
      nodeLlamaPackage: packageVersion('node-llama-cpp'),
      backends,
      backendsCuda: backends.some((name) => /cuda/.test(name)),
      backendsVulkan: backends.some((name) => /vulkan/.test(name)),
      platform: `${process.platform}-${process.arch}`,
      totalMemory: os.totalmem(),
    },
  })
}

async function handle(message: AnyRec): Promise<void> {
  try {
    // PATH обязан быть готов до любого getLlama: хост присылает каталог CUDA
    // в каждом сообщении, а смена каталога сбрасывает кэш бэкендов. Служебные
    // сообщения (cancel) поле не несут — их трогать нельзя, иначе отмена
    // генерации выбросит загруженную модель.
    if (typeof message.cudaRuntimeDir === 'string' && applyCudaPath(message.cudaRuntimeDir)) {
      await enqueue(() => resetLlama())
    }
    switch (message.op) {
      case 'ping':
        port!.postMessage({ id: message.id, event: 'pong' })
        return
      case 'reset':
        await enqueue(() => resetLlama())
        port!.postMessage({ id: message.id, event: 'done' })
        return
      case 'probe':
        await runProbe(message)
        return
      case 'generate':
        await enqueue(() => runGenerate(message))
        return
      case 'cancel': {
        const target = Number(message.targetId)
        cancelled.add(target)
        controllers.get(target)?.abort()
        return
      }
      case 'memory': {
        // Не через enqueue: чтение счётчиков VRAM/RAM безопасно параллельно
        // генерации, а ожидание очереди заставило бы панель ждать конца ответа.
        const value = await memoryState((message.mode ?? 'auto') as ComputeMode)
        port!.postMessage({ id: message.id, event: 'done', value })
        return
      }
      case 'unload': {
        // Через enqueue: выгрузка идёт после текущей генерации, иначе dispose
        // вырвал бы модель из-под работающего чата, а файл остался бы открыт.
        const value = await enqueue(() => unloadModel(message.modelPath))
        port!.postMessage({ id: message.id, event: 'done', value })
        return
      }
      case 'mmproj': {
        // Разбор проектора не трогает движок и VRAM: только заголовок файла.
        const info: MmprojInfo | null = await readProjector(String(message.path ?? ''))
        port!.postMessage({ id: message.id, event: 'done', value: info })
        return
      }
      case 'server-status': {
        port!.postMessage({
          id: message.id,
          event: 'done',
          value: server && serverMeta
            ? {
                running: true,
                ...server.info,
                // `/state` опрашивается каждые 3 секунды: полный лог в ответе
                // раздувал бы трафик, для панели хватает хвоста.
                logs: server.info.logs.slice(-20),
                modelId: serverMeta.modelId,
              }
            : { running: false },
        })
        return
      }
      case 'server-stop': {
        await enqueue(async () => {
          await disposeServer()
        })
        port!.postMessage({ id: message.id, event: 'done', value: { ok: true } })
        return
      }
      case 'load': {
        // Предзагрузка: панель настраивает модель и хочет знать, что Vision и
        // Audio реально поднялись, а не просто найден файл проектора.
        const value = await enqueue(async () => {
          const spec = message.spec as ModelSpec
          if (isServerSpec(spec)) {
            const started = await ensureServerModel(spec)
            return { mode: 'server', server: started.info }
          }
          const state = await ensureModel(spec)
          return { mode: 'text', contextSize: state.effective.contextSize, backend: state.backend }
        })
        port!.postMessage({ id: message.id, event: 'done', value })
        return
      }
      default:
        throw new Error(`unknown worker op: ${String(message.op)}`)
    }
  } catch (error) {
    port!.postMessage({ id: message.id, event: 'error', message: errorText(error) })
  }
}

port.on('message', (message: AnyRec) => {
  void handle(message)
})

/**
 * Аварийная остановка `llama-server` при выходе.
 *
 * На Windows дочерний процесс не умирает вместе с родителем: без этого
 * обработчика после закрытия DSH остался бы висеть `llama-server.exe`,
 * держащий VRAM и порт.
 */
process.on('exit', () => {
  try {
    server?.killNow()
  } catch {
    /* процесс уже завершён */
  }
})
