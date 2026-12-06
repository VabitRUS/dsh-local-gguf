/**
 * GGUF-метаданные, расчёт VRAM/RAM и подбор авто-режима.
 *
 * Модуль общий для хоста и воркера: хост считает «поместится ли модель»,
 * воркер использует те же типы. Разбор заголовка GGUF читает только первые
 * килобайты файла, поэтому одинаково работает и для локального файла, и для
 * удалённого через HTTP Range — без скачивания модели.
 */
import { open } from 'node:fs/promises'

export type ComputeMode = 'auto' | 'cuda' | 'vulkan' | 'hybrid' | 'cpu'

export interface GgufMeta {
  architecture?: string
  name?: string
  blockCount?: number
  headCount?: number
  headCountKv?: number
  keyLength?: number
  valueLength?: number
  embeddingLength?: number
  contextLength?: number
  expertCount?: number
}

const MAGIC = 'GGUF'

/** Ключи, которые нужны оценщику. Всё остальное (вокабуляр) не разбираем. */
const WANTED =
  /^(general\.(architecture|name)|.+\.(block_count|attention\.head_count|attention\.head_count_kv|attention\.key_length|attention\.value_length|embedding_length|context_length|expert_count|expert_used_count))$/

const FIXED_SIZES: Record<number, number> = {
  0: 1,
  1: 1,
  2: 2,
  3: 2,
  4: 4,
  5: 4,
  6: 4,
  7: 1,
  10: 8,
  11: 8,
  12: 8,
}

function readScalar(buf: Buffer, offset: number, type: number): [number | boolean, number] {
  switch (type) {
    case 0:
      return [buf.readUInt8(offset), offset + 1]
    case 1:
      return [buf.readInt8(offset), offset + 1]
    case 2:
      return [buf.readUInt16LE(offset), offset + 2]
    case 3:
      return [buf.readInt16LE(offset), offset + 2]
    case 4:
      return [buf.readUInt32LE(offset), offset + 4]
    case 5:
      return [buf.readInt32LE(offset), offset + 4]
    case 6:
      return [buf.readFloatLE(offset), offset + 4]
    case 7:
      return [buf.readUInt8(offset) !== 0, offset + 1]
    case 10:
      return [Number(buf.readBigUInt64LE(offset)), offset + 8]
    case 11:
      return [Number(buf.readBigInt64LE(offset)), offset + 8]
    case 12:
      return [buf.readDoubleLE(offset), offset + 8]
    default:
      throw new Error(`GGUF: неизвестный тип скаляра ${type}`)
  }
}

function skipValue(buf: Buffer, offset: number, type: number): number {
  if (type === 8) {
    const length = Number(buf.readBigUInt64LE(offset))
    return offset + 8 + length
  }
  if (type === 9) {
    const element = buf.readUInt32LE(offset)
    const count = Number(buf.readBigUInt64LE(offset + 4))
    let cursor = offset + 12
    if (element === 8) {
      for (let index = 0; index < count; index += 1) {
        if (cursor + 8 > buf.length) throw new RangeError('GGUF: массив за пределами буфера')
        const length = Number(buf.readBigUInt64LE(cursor))
        cursor += 8 + length
        if (cursor > buf.length) throw new RangeError('GGUF: массив за пределами буфера')
      }
      return cursor
    }
    const size = FIXED_SIZES[element]
    if (!size) throw new Error(`GGUF: неизвестный тип элемента массива ${element}`)
    return cursor + count * size
  }
  return readScalar(buf, offset, type)[1]
}

/** Разбирает заголовок GGUF из буфера. Возвращает только нужные ключи. */
export function parseGgufMeta(buf: Buffer): GgufMeta | null {
  if (buf.length < 24 || buf.toString('latin1', 0, 4) !== MAGIC) return null
  let offset = 4
  offset += 4 // version
  offset += 8 // tensor count
  const kvCount = Number(buf.readBigUInt64LE(offset))
  offset += 8

  const found: Record<string, number | string | boolean> = {}
  for (let index = 0; index < kvCount; index += 1) {
    try {
      const keyLength = Number(buf.readBigUInt64LE(offset))
      offset += 8
      if (offset + keyLength > buf.length) break
      const key = buf.toString('utf8', offset, offset + keyLength)
      offset += keyLength
      const type = buf.readUInt32LE(offset)
      offset += 4

      if (WANTED.test(key) && type === 8) {
        const length = Number(buf.readBigUInt64LE(offset))
        found[key] = buf.toString('utf8', offset + 8, offset + 8 + length)
        offset += 8 + length
      } else if (WANTED.test(key) && type !== 9) {
        const [value, next] = readScalar(buf, offset, type)
        found[key] = value
        offset = next
      } else {
        offset = skipValue(buf, offset, type)
      }
      if (offset > buf.length) break
    } catch {
      // Заголовок обрезан (вокабуляр не влез в окно чтения) — берём что успели.
      break
    }
  }

  const architecture = typeof found['general.architecture'] === 'string' ? String(found['general.architecture']) : undefined
  const pick = (suffix: string): number | undefined => {
    const value = architecture ? found[`${architecture}.${suffix}`] : undefined
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
  }
  const meta: GgufMeta = {
    architecture,
    name: typeof found['general.name'] === 'string' ? String(found['general.name']) : undefined,
    blockCount: pick('block_count'),
    headCount: pick('attention.head_count'),
    headCountKv: pick('attention.head_count_kv'),
    keyLength: pick('attention.key_length'),
    valueLength: pick('attention.value_length'),
    embeddingLength: pick('embedding_length'),
    contextLength: pick('context_length'),
    expertCount: pick('expert_count'),
  }
  return meta.blockCount || meta.embeddingLength ? meta : null
}

/** Читает заголовок локального `.gguf`: только начало файла. */
export async function readGgufMeta(filePath: string, windowBytes = 2 * 1024 * 1024): Promise<GgufMeta | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(filePath, 'r')
    const buffer = Buffer.alloc(windowBytes)
    const { bytesRead } = await handle.read(buffer, 0, windowBytes, 0)
    return parseGgufMeta(buffer.subarray(0, bytesRead))
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** Читает заголовок удалённого `.gguf` через HTTP Range (модель не скачивается). */
export async function readRemoteGgufMeta(url: string, windowBytes = 1024 * 1024): Promise<GgufMeta | null> {
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      headers: {
        range: `bytes=0-${windowBytes - 1}`,
        'user-agent': 'dsh-local-node-llm/0.1.0',
      },
      signal: AbortSignal.timeout(20000),
    })
    if (!response.ok && response.status !== 206) return null
    const buffer = Buffer.from(await response.arrayBuffer())
    return parseGgufMeta(buffer)
  } catch {
    return null
  }
}

/* ------------------------------------------------------------- квантования */

const QUANT_ORDER = [
  'IQ1_S',
  'IQ2_XXS',
  'IQ2_XS',
  'IQ2_S',
  'Q2_K',
  'Q2_K_S',
  'UD-Q2_K_XL',
  'IQ3_XXS',
  'IQ3_XS',
  'IQ3_S',
  'Q3_K_S',
  'Q3_K_M',
  'Q3_K_L',
  'UD-Q3_K_XL',
  'IQ4_XS',
  'Q4_K_S',
  'Q4_K_M',
  'UD-Q4_K_XL',
  'Q4_1',
  'Q4_0',
  'IQ4_NL',
  'Q5_K_S',
  'Q5_K_M',
  'UD-Q5_K_XL',
  'Q5_1',
  'Q5_0',
  'Q6_K',
  'UD-Q6_K_XL',
  'Q8_0',
  'F16',
  'BF16',
  'F32',
]

const QUANT_ALIASES: Record<string, string> = {
  Q2_K_XL: 'UD-Q2_K_XL',
  Q3_K_XL: 'UD-Q3_K_XL',
  Q4_K_XL: 'UD-Q4_K_XL',
  Q5_K_XL: 'UD-Q5_K_XL',
  Q6_K_XL: 'UD-Q6_K_XL',
  F16: 'F16',
  FP16: 'F16',
  BF16: 'BF16',
  FP32: 'F32',
  F32: 'F32',
}

/** Вытаскивает квант из имени файла: `Qwen3-4B-Q4_K_M.gguf` → `Q4_K_M`. */
export function quantOf(fileName: string): string | null {
  const base = fileName.replace(/\.gguf$/i, '')
  const pattern = /(?:^|[-_.])(UD-)?(IQ\d+[A-Z0-9_]*|Q\d+[A-Z0-9_]*|BF16|FP16|F16|FP32|F32)(?=$|[-_.])/gi
  let best: string | null = null
  let match: RegExpExecArray | null
  while ((match = pattern.exec(base)) !== null) {
    const candidate = `${match[1] ? 'UD-' : ''}${match[2].toUpperCase()}`
    if (QUANT_ORDER.includes(candidate) || QUANT_ALIASES[candidate]) best = candidate
    else if (!best) best = candidate
    if (match[0].length === 0) pattern.lastIndex += 1
  }
  if (!best) return null
  return QUANT_ALIASES[best] ?? best
}

export function quantRank(quant: string | null | undefined): number {
  if (!quant) return 12
  const normalized = QUANT_ALIASES[quant.toUpperCase()] ?? quant.toUpperCase()
  const index = QUANT_ORDER.indexOf(normalized)
  if (index >= 0) return index
  const numeric = /(\d+(?:\.\d+)?)/.exec(normalized)
  if (numeric) return Math.max(0, Math.min(31, Math.round(Number(numeric[1]) * 4)))
  return 12
}

export function isLighterQuant(candidate: string | null | undefined, than: string | null | undefined): boolean {
  return quantRank(candidate) < quantRank(than)
}

export function sortQuants(quants: string[]): string[] {
  return [...quants].sort((a, b) => quantRank(a) - quantRank(b))
}

/* ---------------------------------------------------------------- расчёт */

const MiB = 1024 * 1024
const GiB = 1024 * MiB

export interface EstimateInput {
  /** Размер файла модели в байтах. */
  sizeBytes: number
  meta?: GgufMeta | null
  contextSize: number
  kvCache: 'q8_0' | 'f16'
  flashAttention: boolean
  computeMode: ComputeMode
  gpuLayers: number | 'auto'
  quant?: string | null
  vramFreeBytes: number
  vramTotalBytes: number
  ramFreeBytes: number
  ramTotalBytes: number
  reserveMb: number
  threads?: number
}

export type FitStatus = 'ok' | 'tight' | 'no'

export interface Estimate {
  quant: string | null
  contextSize: number
  weightsBytes: number
  kvCacheBytes: number
  overheadBytes: number
  vramBytes: number
  ramBytes: number
  vramTotalBytes: number
  vramFreeBytes: number
  ramTotalBytes: number
  ramFreeBytes: number
  vramReserveBytes: number
  vramAvailBytes: number
  ramAvailBytes: number
  offloadLayers: number
  totalLayers: number
  offloadRatio: number
  status: FitStatus
  statusLabel: string
  approximate: boolean
  reasons: string[]
  kvPerTokenBytes: number
  /** Запрошенный тип KV-кеша. */
  kvCacheRequested: 'q8_0' | 'f16'
  /** Фактический тип: без flash attention q8_0 невозможен. */
  kvCacheEffective: 'q8_0' | 'f16'
}

export const STATUS_LABEL: Record<FitStatus, string> = {
  ok: 'Подходит (ОК)',
  tight: 'Влезет впритык / Hybrid GPU+RAM',
  no: 'Не помещается',
}

function headDimOf(meta: GgufMeta | null | undefined): number | null {
  if (!meta) return null
  if (meta.keyLength && meta.keyLength > 0) return meta.keyLength
  if (meta.valueLength && meta.valueLength > 0) return meta.valueLength
  if (meta.embeddingLength && meta.headCount && meta.headCount > 0) {
    return Math.round(meta.embeddingLength / meta.headCount)
  }
  return null
}

/** Сколько байт занимает KV-кеш на один токен контекста. */
export function kvPerTokenBytes(
  meta: GgufMeta | null | undefined,
  kvCache: 'q8_0' | 'f16',
  flashAttention = true,
): number {
  const layers = meta?.blockCount ?? 32
  const kvHeads = meta?.headCountKv ?? meta?.headCount ?? 8
  const headDim = headDimOf(meta) ?? 128
  const bytesPerElement = effectiveKvCache(kvCache, flashAttention) === 'q8_0' ? 34 / 32 : 2
  return 2 * layers * kvHeads * headDim * bytesPerElement
}

/**
 * Квантование V-кеша в llama.cpp работает только вместе с flash attention,
 * поэтому без него кеш принудительно F16. Оценка обязана считать так же, иначе
 * обещает меньше памяти, чем реально займёт контекст.
 */
export function effectiveKvCache(kvCache: 'q8_0' | 'f16', flashAttention: boolean): 'q8_0' | 'f16' {
  return kvCache === 'q8_0' && flashAttention ? 'q8_0' : 'f16'
}

function offloadLayersFor(input: EstimateInput, totalLayers: number): number {
  if (input.computeMode === 'cpu') return 0
  // GPU не обнаружен — выгружать некуда, считаем честный CPU-вариант.
  if (!(input.vramTotalBytes > 0)) return 0
  if (input.gpuLayers === 'auto') {
    if (input.computeMode === 'hybrid') return Math.max(1, Math.round(totalLayers / 2))
    return totalLayers
  }
  const requested = Math.max(0, Math.min(totalLayers, Math.round(input.gpuLayers)))
  // Hybrid с нулём слоёв не имеет смысла: делим модель между GPU и RAM.
  if (requested === 0 && input.computeMode === 'hybrid') return Math.max(1, Math.round(totalLayers / 2))
  return requested
}

export function estimate(input: EstimateInput): Estimate {
  const meta = input.meta ?? null
  const approximate = !meta || !meta.blockCount
  const totalLayers = Math.max(1, meta?.blockCount ?? 32)

  const weightsBytes = Math.max(0, Math.round(input.sizeBytes))
  const perToken = kvPerTokenBytes(meta, input.kvCache, input.flashAttention)
  const kvCacheBytes = Math.round(perToken * Math.max(512, input.contextSize))

  // Вычислительный буфер llama.cpp: растёт с контекстом, flash attention его режет.
  const baseOverhead = input.flashAttention ? 160 * MiB : 224 * MiB
  const perTokenOverhead = input.flashAttention ? 3 * 1024 : 4 * 1024
  const overheadBytes = Math.round(baseOverhead + input.contextSize * perTokenOverhead)

  const offloadLayers = offloadLayersFor(input, totalLayers)
  const offloadRatio = Math.max(0, Math.min(1, offloadLayers / totalLayers))

  const total = weightsBytes + kvCacheBytes + overheadBytes
  const onGpu = total * offloadRatio
  const onCpu = total * (1 - offloadRatio)
  const hostBytes = 192 * MiB + weightsBytes * 0.02

  const vramBytes = Math.round(onGpu)
  const ramBytes = Math.round(onCpu + hostBytes)

  const vramReserveBytes = Math.max(0, input.reserveMb) * MiB
  const vramTotalBytes = Math.max(0, input.vramTotalBytes)
  const vramFreeBytes = Math.max(0, input.vramFreeBytes)
  const ramTotalBytes = Math.max(0, input.ramTotalBytes)
  const ramFreeBytes = Math.max(0, input.ramFreeBytes)

  const vramAvailBytes = Math.max(0, Math.min(vramFreeBytes, vramTotalBytes || vramFreeBytes) - vramReserveBytes)
  const ramAvailBytes = Math.max(0, Math.min(ramFreeBytes, ramTotalBytes || ramFreeBytes))

  const vramNeeded = vramBytes > 0
  const vramOk = !vramNeeded || vramBytes <= vramAvailBytes
  const ramOk = ramBytes <= ramAvailBytes
  const vramComfortable = !vramNeeded || vramBytes <= vramAvailBytes * 0.9
  const ramComfortable = ramBytes <= ramAvailBytes * 0.85

  let status: FitStatus = 'no'
  if (vramOk && ramOk) status = vramComfortable && ramComfortable ? 'ok' : 'tight'

  const reasons: string[] = []
  if (!vramOk) {
    reasons.push(
      `VRAM: нужно ${formatGb(vramBytes)}, доступно ${formatGb(vramAvailBytes)}` +
        (vramReserveBytes > 0 ? ` (свободно ${formatGb(vramFreeBytes)} минус резерв ${formatGb(vramReserveBytes)})` : ''),
    )
  }
  if (!ramOk) {
    reasons.push(`RAM: нужно ${formatGb(ramBytes)}, доступно ${formatGb(ramAvailBytes)}`)
  }
  if (status === 'tight' && reasons.length === 0) {
    reasons.push('Запас меньше 10% по VRAM или 15% по RAM — возможны подгрузки и просадки скорости.')
  }

  return {
    quant: input.quant ?? null,
    contextSize: input.contextSize,
    weightsBytes,
    kvCacheBytes,
    overheadBytes,
    vramBytes,
    ramBytes,
    vramTotalBytes,
    vramFreeBytes,
    ramTotalBytes,
    ramFreeBytes,
    vramReserveBytes,
    vramAvailBytes,
    ramAvailBytes,
    offloadLayers,
    totalLayers,
    offloadRatio,
    status,
    statusLabel: STATUS_LABEL[status],
    approximate,
    reasons,
    kvPerTokenBytes: perToken,
    kvCacheRequested: input.kvCache,
    kvCacheEffective: effectiveKvCache(input.kvCache, input.flashAttention),
  }
}

function formatGb(bytes: number): string {
  const value = bytes / GiB
  if (value >= 1) return `${value.toFixed(2)} ГБ`
  return `${(bytes / MiB).toFixed(0)} МБ`
}

/* ------------------------------------------------------------- авто-режим */

export interface QuantCandidate {
  quant: string
  sizeBytes: number
  meta?: GgufMeta | null
}

export interface PlanInput extends Omit<EstimateInput, 'sizeBytes' | 'quant' | 'meta'> {
  candidates: QuantCandidate[]
  currentQuant: string
  /** Разрешённые контексты по убыванию; по умолчанию строится из contextSize. */
  contexts?: number[]
}

/** Одно изменение, которое внёс авто-режим. Текст собирает клиент по коду. */
export interface PlanChange {
  code: 'context' | 'quant' | 'mode' | 'none'
  from?: string | number
  to?: string | number
}

export interface Plan {
  estimate: Estimate
  quant: string
  contextSize: number
  gpuLayers: number | 'auto'
  computeMode: ComputeMode
  changed: boolean
  changes: PlanChange[]
}

function contextLadder(contextSize: number): number[] {
  const ladder: number[] = []
  let current = Math.max(2048, Math.min(262144, Math.round(contextSize)))
  while (current >= 2048) {
    ladder.push(current)
    current = Math.round(current / 2 / 512) * 512
    if (ladder[ladder.length - 1] === current) break
  }
  if (ladder[ladder.length - 1] !== 2048) ladder.push(2048)
  return [...new Set(ladder)]
}

/**
 * Подбирает работающую конфигурацию. Перебирает кванты не тяжелее текущего,
 * доступные режимы и лестницу контекстов, а затем выбирает вариант с лучшим
 * счётом: длина контекста важнее кванта, hybrid и CPU штрафуются за скорость.
 */
export function plan(input: PlanInput): Plan | null {
  const contexts = input.contexts && input.contexts.length ? input.contexts : contextLadder(input.contextSize)
  const ordered = [...input.candidates].sort((a, b) => quantRank(a.quant) - quantRank(b.quant))
  const currentIndex = ordered.findIndex((candidate) => candidate.quant === input.currentQuant)
  // Тяжелее текущего кванта не предлагаем: пользователь выбрал его осознанно.
  const usable = currentIndex >= 0 ? ordered.slice(0, currentIndex + 1) : ordered
  if (!usable.length) return null

  const modes: ComputeMode[] = [input.computeMode]
  if (input.computeMode !== 'hybrid' && input.computeMode !== 'cpu') modes.push('hybrid')
  if (!modes.includes('cpu')) modes.push('cpu')

  let best: { score: number; plan: Plan } | null = null

  for (const candidate of usable) {
    for (const mode of modes) {
      for (const contextSize of contexts) {
        const gpuLayers = mode === 'cpu' ? 0 : mode === 'hybrid' ? 'auto' : input.gpuLayers
        const result = estimate({
          ...input,
          sizeBytes: candidate.sizeBytes,
          meta: candidate.meta ?? null,
          quant: candidate.quant,
          contextSize,
          computeMode: mode,
          gpuLayers,
        })
        if (result.status === 'no') continue

        const penalty = mode === 'cpu' ? 2.5 : mode === 'hybrid' ? 0.4 : 0
        const score =
          Math.log2(Math.max(512, contextSize)) +
          quantRank(candidate.quant) * 0.08 -
          penalty -
          (result.status === 'tight' ? 0.35 : 0)

        if (best && score <= best.score) continue

        const changes: PlanChange[] = []
        if (contextSize !== input.contextSize) changes.push({ code: 'context', from: input.contextSize, to: contextSize })
        if (candidate.quant !== input.currentQuant) changes.push({ code: 'quant', from: input.currentQuant, to: candidate.quant })
        if (mode !== input.computeMode) changes.push({ code: 'mode', from: input.computeMode, to: mode })
        if (!changes.length) changes.push({ code: 'none' })

        best = {
          score,
          plan: {
            estimate: result,
            quant: candidate.quant,
            contextSize,
            gpuLayers,
            computeMode: mode,
            changed: !(changes.length === 1 && changes[0].code === 'none'),
            changes,
          },
        }
      }
    }
  }

  return best ? best.plan : null
}

/* ------------------------------------------------------------------ прочее */

export function bytesToGb(bytes: number): number {
  return bytes / GiB
}

export function modeAllowsGpu(mode: ComputeMode): boolean {
  return mode !== 'cpu'
}

export function llamaGpuOption(mode: ComputeMode): 'auto' | 'cuda' | 'vulkan' | false {
  switch (mode) {
    case 'cuda':
      return 'cuda'
    case 'vulkan':
      return 'vulkan'
    case 'cpu':
      return false
    case 'hybrid':
    case 'auto':
    default:
      return 'auto'
  }
}
