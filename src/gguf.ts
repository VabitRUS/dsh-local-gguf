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

/**
 * Метаданные мультимодального проектора (`mmproj-*.gguf`).
 *
 * Файл проектора — отдельный GGUF с архитектурой `clip`. Именно его флаги
 * говорят, что модель реально умеет: `has_vision_encoder` и
 * `has_audio_encoder` выставляются конвертером llama.cpp, поэтому наличие
 * файла `mmproj` само по себе ничего не обещает — бывает только зрительный
 * проектор, только аудио или оба сразу (как у Gemma 4 E2B).
 */
export interface ClipMeta {
  hasVision: boolean
  hasAudio: boolean
  /** Тип зрительного проектора: `gemma4v`, `qwen2vl`, `llava`… */
  visionProjector?: string
  /** Тип аудио-проектора: `gemma4a`, `ultravox`… */
  audioProjector?: string
  visionProjectionDim?: number
  audioProjectionDim?: number
  imageSize?: number
  patchSize?: number
  audioMelBins?: number
  visionBlockCount?: number
  audioBlockCount?: number
}

export interface GgufMeta {
  architecture?: string
  name?: string
  blockCount?: number
  headCount?: number
  headCountKv?: number
  /** Размер головы K/V для «полных» слоёв (у Gemma 4 — 512). */
  keyLength?: number
  valueLength?: number
  /** Размер головы K/V у слоёв со скользящим окном (у Gemma 4 — 256). */
  keyLengthSwa?: number
  valueLengthSwa?: number
  slidingWindow?: number
  /** `true` — слой считает внимание по скользящему окну и держит K/V меньшего размера. */
  slidingWindowPattern?: boolean[]
  /** Сколько последних слоёв переиспользуют KV-кеш предыдущих (Gemma 3n/4). */
  sharedKvLayers?: number
  /** По-слойное число KV-голов, если в GGUF лежит массив вместо скаляра. */
  headCountKvPerLayer?: number[]
  embeddingLength?: number
  /**
   * Размер по-слойного входа (`gemma4.embedding_length_per_layer_input`).
   *
   * У Gemma 3n/4 большая часть весов — таблицы по-слойных эмбеддингов (PLE).
   * llama.cpp держит их в оперативной памяти и не выгружает на GPU даже при
   * `-ngl 999`: на Gemma 4 E2B на карту уходит ~45% веса. Без этого признака
   * оценка VRAM завышалась бы в разы.
   */
  perLayerInputLength?: number
  contextLength?: number
  expertCount?: number
  /** Заполнено только для файлов проектора (`general.architecture = clip`). */
  clip?: ClipMeta
}

const MAGIC = 'GGUF'

/**
 * Ключи, которые нужны оценщику. Всё остальное (вокабуляр) не разбираем.
 *
 * Сюда же входят ключи `clip.*`: у мультимодального проектора своя
 * архитектура, и без них нельзя ни проверить совместимость, ни посчитать
 * бюджет визуальных/аудио-токенов.
 */
const WANTED =
  /^(general\.(architecture|name)|.+\.(block_count|attention\.head_count|attention\.head_count_kv|attention\.key_length|attention\.value_length|attention\.key_length_swa|attention\.value_length_swa|attention\.sliding_window|attention\.sliding_window_pattern|attention\.shared_kv_layers|embedding_length|embedding_length_per_layer_input|context_length|expert_count|expert_used_count|has_vision_encoder|has_audio_encoder|projector_type|vision\.projection_dim|audio\.projection_dim|vision\.image_size|vision\.patch_size|vision\.block_count|audio\.block_count|audio\.num_mel_bins|vision\.projector_type|audio\.projector_type))$/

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

/**
 * Читает массив из заголовка. Ограничение `limit` нужно не для красоты:
 * `tokenizer.ggml.tokens` может содержать сотни тысяч строк, и без лимита
 * оценщик съел бы память на модели, где такой ключ случайно попал в WANTED.
 */
function readArray(
  buf: Buffer,
  offset: number,
  element: number,
  count: number,
  limit = 4096,
): { value: Array<number | boolean | string>; next: number } | null {
  let cursor = offset + 12
  if (count > limit) return null
  const value: Array<number | boolean | string> = []
  if (element === 8) {
    for (let index = 0; index < count; index += 1) {
      const length = Number(buf.readBigUInt64LE(cursor))
      value.push(buf.toString('utf8', cursor + 8, cursor + 8 + length))
      cursor += 8 + length
    }
    return { value, next: cursor }
  }
  const size = FIXED_SIZES[element]
  if (!size) return null
  for (let index = 0; index < count; index += 1) {
    const [item] = readScalar(buf, cursor, element)
    value.push(item)
    cursor += size
  }
  return { value, next: cursor }
}

/** Разбирает заголовок GGUF из буфера. Возвращает только нужные ключи. */
export function parseGgufMeta(buf: Buffer): GgufMeta | null {
  if (buf.length < 24 || buf.toString('latin1', 0, 4) !== MAGIC) return null
  let offset = 4
  offset += 4 // version
  offset += 8 // tensor count
  const kvCount = Number(buf.readBigUInt64LE(offset))
  offset += 8

  const found: Record<string, number | string | boolean | Array<number | boolean | string>> = {}
  for (let index = 0; index < kvCount; index += 1) {
    try {
      const keyLength = Number(buf.readBigUInt64LE(offset))
      offset += 8
      if (offset + keyLength > buf.length) break
      const key = buf.toString('utf8', offset, offset + keyLength)
      offset += keyLength
      const type = buf.readUInt32LE(offset)
      offset += 4
      const wanted = WANTED.test(key)

      if (wanted && type === 8) {
        const length = Number(buf.readBigUInt64LE(offset))
        found[key] = buf.toString('utf8', offset + 8, offset + 8 + length)
        offset += 8 + length
      } else if (wanted && type === 9) {
        const element = buf.readUInt32LE(offset)
        const count = Number(buf.readBigUInt64LE(offset + 4))
        // Массивы нужны только для по-слойных параметров; гигантские списки
        // (вокабуляр) пропускаем, не копируя в память.
        const parsed = readArray(buf, offset, element, count)
        if (parsed) {
          found[key] = parsed.value
          offset = parsed.next
        } else {
          offset = skipValue(buf, offset, type)
        }
      } else if (wanted) {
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

  const architecture =
    typeof found['general.architecture'] === 'string' ? String(found['general.architecture']) : undefined
  const pick = (suffix: string): number | undefined => {
    const value = architecture ? found[`${architecture}.${suffix}`] : undefined
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
  }
  const pickBool = (suffix: string): boolean => {
    const value = architecture ? found[`${architecture}.${suffix}`] : undefined
    return value === true
  }
  const pickString = (suffix: string): string | undefined => {
    const value = architecture ? found[`${architecture}.${suffix}`] : undefined
    return typeof value === 'string' ? value : undefined
  }
  const pickNumbers = (suffix: string): number[] | undefined => {
    const value = architecture ? found[`${architecture}.${suffix}`] : undefined
    if (!Array.isArray(value)) return undefined
    const numbers = value.filter((item): item is number => typeof item === 'number')
    return numbers.length === value.length ? numbers : undefined
  }
  const pickBools = (suffix: string): boolean[] | undefined => {
    const value = architecture ? found[`${architecture}.${suffix}`] : undefined
    if (!Array.isArray(value)) return undefined
    return value.map((item) => item === true)
  }

  const meta: GgufMeta = {
    architecture,
    name: typeof found['general.name'] === 'string' ? String(found['general.name']) : undefined,
    blockCount: pick('block_count'),
    headCount: pick('attention.head_count'),
    headCountKv: pick('attention.head_count_kv'),
    headCountKvPerLayer: pickNumbers('attention.head_count_kv'),
    keyLength: pick('attention.key_length'),
    valueLength: pick('attention.value_length'),
    keyLengthSwa: pick('attention.key_length_swa'),
    valueLengthSwa: pick('attention.value_length_swa'),
    slidingWindow: pick('attention.sliding_window'),
    slidingWindowPattern: pickBools('attention.sliding_window_pattern'),
    sharedKvLayers: pick('attention.shared_kv_layers'),
    embeddingLength: pick('embedding_length'),
    perLayerInputLength: pick('embedding_length_per_layer_input'),
    contextLength: pick('context_length'),
    expertCount: pick('expert_count'),
  }

  // Файл проектора: архитектура `clip`, своих слоёв модели у него нет, зато
  // есть флаги энкодеров — по ним и определяется Vision/Audio.
  if (architecture === 'clip') {
    meta.clip = {
      hasVision: pickBool('has_vision_encoder'),
      hasAudio: pickBool('has_audio_encoder'),
      visionProjector: pickString('vision.projector_type') ?? pickString('projector_type'),
      audioProjector: pickString('audio.projector_type'),
      visionProjectionDim: pick('vision.projection_dim'),
      audioProjectionDim: pick('audio.projection_dim'),
      imageSize: pick('vision.image_size'),
      patchSize: pick('vision.patch_size'),
      audioMelBins: pick('audio.num_mel_bins'),
      visionBlockCount: pick('vision.block_count'),
      audioBlockCount: pick('audio.block_count'),
    }
  }

  const hasMain = Boolean(meta.blockCount || meta.embeddingLength)
  const hasClip = Boolean(meta.clip && (meta.clip.hasVision || meta.clip.hasAudio || meta.clip.visionProjector))
  return hasMain || hasClip ? meta : null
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
  /** Размер файла проектора в байтах: он тоже занимает память. */
  mmprojBytes?: number
  /** Проектор выгружается на GPU (llama.cpp: `--mmproj-offload`, по умолчанию да). */
  mmprojOnGpu?: boolean
  /** Сколько изображений ждём в запросе и какого размера. */
  images?: { count: number; width: number; height: number } | null
  /** Готовый бюджет визуальных токенов, если он уже посчитан по mmproj. */
  visualTokens?: number
  /** Длительность аудио в секундах (суммарно по запросу). */
  audioSeconds?: number
  /** Готовый бюджет аудио-токенов. */
  audioTokens?: number
  /** Системный промпт в токенах. */
  systemTokens?: number
  /** История диалога в токенах. */
  historyTokens?: number
  /** Текущий запрос пользователя в токенах. */
  currentTokens?: number
  /** Резерв под ответ модели. */
  reservedOutputTokens?: number
  /** mmap включён: страницы весов не обязаны целиком жить в RAM. */
  useMmap?: boolean
}

export type FitStatus = 'ok' | 'tight' | 'no'

/** Из чего складывается занятое контекстное окно. */
export interface ContextBreakdown {
  system: number
  history: number
  current: number
  media: number
  reservedOutput: number
  total: number
  capacity: number
  /** Сколько ещё можно дописать до лимита; отрицательное — переполнение. */
  free: number
}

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
  /* ---- мультимодальность и контекст ---- */
  /** Размер проектора, учтённый в расчёте. */
  mmprojBytes: number
  /** Сколько из проектора ушло в VRAM, а сколько осталось в RAM. */
  mmprojVramBytes: number
  mmprojRamBytes: number
  /** Буферы обработки изображений/аудио (MTMD) на GPU. */
  mediaBufferBytes: number
  /** Визуальные и аудио-токены, которые займут контекст. */
  visualTokens: number
  audioTokens: number
  mediaTokens: number
  /** Из чего складывается контекст. */
  context: ContextBreakdown
  /** Наибольший безопасный контекст при текущих ресурсах. */
  recommendedContextSize: number
  /**
   * `false`, если даже минимальный контекст не помещается: рекомендация тогда
   * лишь «наименьшее зло», и пользователю нужно менять квант или слои GPU.
   */
  recommendFits: boolean
  /** `true`, если расчёт не помещает запрошенные параметры. */
  oomRisk: boolean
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

/**
 * Сколько слоёв реально держат собственный KV-кеш.
 *
 * Gemma 3n/4 переиспользуют кеш предыдущих слоёв (`shared_kv_layers`): у
 * Gemma 4 E2B из 35 слоёв своих кешей только 15. Считать кеш на все 35 —
 * значит завысить расход почти в 2.3 раза и зря урезать контекст.
 */
function kvLayerCount(meta: GgufMeta | null | undefined): number {
  const layers = Math.max(1, meta?.blockCount ?? 32)
  const shared = Math.max(0, Math.min(layers - 1, meta?.sharedKvLayers ?? 0))
  return layers - shared
}

function kvHeadsForLayer(meta: GgufMeta | null | undefined, layer: number): number {
  const perLayer = meta?.headCountKvPerLayer
  if (perLayer && perLayer.length > 0) {
    return perLayer[Math.min(layer, perLayer.length - 1)] || 1
  }
  return meta?.headCountKv ?? meta?.headCount ?? 8
}

/** Размер головы K/V конкретного слоя: у скользящего окна он меньше. */
function headDimsForLayer(
  meta: GgufMeta | null | undefined,
  layer: number,
): { key: number; value: number } {
  const base = headDimOf(meta) ?? 128
  const key = meta?.keyLength ?? base
  const value = meta?.valueLength ?? key
  const swa = meta?.slidingWindowPattern?.[layer] === true
  if (!swa) return { key, value }
  return {
    key: meta?.keyLengthSwa ?? key,
    value: meta?.valueLengthSwa ?? meta?.keyLengthSwa ?? value,
  }
}

/**
 * Сколько байт занимает KV-кеш на один токен контекста.
 *
 * Считается по слоям: у Gemma 4 часть слоёв использует скользящее окно и
 * голову 256 вместо 512, а часть переиспользует кеш предыдущих слоёв. Без
 * этого оценка на 8 ГБ VRAM давала неверный ответ в разы.
 */
export function kvPerTokenBytes(
  meta: GgufMeta | null | undefined,
  kvCache: 'q8_0' | 'f16',
  flashAttention = true,
): number {
  const layers = kvLayerCount(meta)
  const bytesPerElement = effectiveKvCache(kvCache, flashAttention) === 'q8_0' ? 34 / 32 : 2
  let total = 0
  for (let layer = 0; layer < layers; layer += 1) {
    const dims = headDimsForLayer(meta, layer)
    total += (dims.key + dims.value) * kvHeadsForLayer(meta, layer) * bytesPerElement
  }
  return total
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

/**
 * Бюджет визуальных токенов одного изображения.
 *
 * MTMD режет картинку на патчи `patchSize` и после ресайза держит не больше
 * `imageSize`. Точное число зависит от динамического разрешения конкретной
 * модели, поэтому результат — оценка: для Gemma 4 (224 px, патч 16) это 196
 * токенов на кадр 224×224 и до 1024 при большем входе.
 */
export function visualTokensFor(
  meta: GgufMeta | null | undefined,
  width: number,
  height: number,
  count = 1,
): number {
  const clip = meta?.clip
  const patch = clip?.patchSize && clip.patchSize > 0 ? clip.patchSize : 16
  const side = clip?.imageSize && clip.imageSize > 0 ? clip.imageSize : 224
  const w = Math.max(1, Math.round(width || side))
  const h = Math.max(1, Math.round(height || side))
  // Картинка больше входа проектора всё равно ужимается до него.
  const scale = Math.min(1, side / Math.max(w, h))
  const patches = Math.ceil((w * scale) / patch) * Math.ceil((h * scale) / patch)
  // Граница «сколько токенов модель вообще готова принять на кадр».
  const perImage = Math.min(4096, Math.max(64, patches + 1))
  return perImage * Math.max(1, count)
}

/**
 * Бюджет аудио-токенов.
 *
 * Аудио-энкодер Gemma 4 (`gemma4a`, 128 mel-бин) отдаёт примерно 25 токенов в
 * секунду — та же сетка, что у Gemma 3n. Значение приблизительное, поэтому
 * вызывающий код обязан помечать такой расчёт как оценку.
 */
export const AUDIO_TOKENS_PER_SECOND = 25

export function audioTokensFor(seconds: number): number {
  const safe = Math.max(0, Number(seconds) || 0)
  return Math.round(safe * AUDIO_TOKENS_PER_SECOND)
}

export function estimate(input: EstimateInput, options?: { skipRecommendation?: boolean }): Estimate {
  const meta = input.meta ?? null
  const approximate = !meta || !meta.blockCount
  const totalLayers = Math.max(1, meta?.blockCount ?? 32)

  const weightsBytes = Math.max(0, Math.round(input.sizeBytes))
  const perToken = kvPerTokenBytes(meta, input.kvCache, input.flashAttention)
  const contextSize = Math.max(512, Math.round(input.contextSize))
  const kvCacheBytes = Math.round(perToken * contextSize)

  // Вычислительный буфер llama.cpp: растёт с контекстом, flash attention его режет.
  const baseOverhead = input.flashAttention ? 160 * MiB : 224 * MiB
  const perTokenOverhead = input.flashAttention ? 3 * 1024 : 4 * 1024
  const overheadBytes = Math.round(baseOverhead + contextSize * perTokenOverhead)

  const offloadLayers = offloadLayersFor(input, totalLayers)
  const offloadRatio = Math.max(0, Math.min(1, offloadLayers / totalLayers))

  /* ---- мультимодальные компоненты ---- */
  const mmprojBytes = Math.max(0, Math.round(input.mmprojBytes ?? 0))
  const mmprojOnGpu = mmprojBytes > 0 && input.mmprojOnGpu !== false && offloadRatio > 0
  const visualTokens =
    Math.max(0, Math.round(input.visualTokens ?? 0)) ||
    (input.images && input.images.count > 0
      ? visualTokensFor(meta, input.images.width, input.images.height, input.images.count)
      : 0)
  const audioTokens =
    Math.max(0, Math.round(input.audioTokens ?? 0)) ||
    (input.audioSeconds && input.audioSeconds > 0 ? audioTokensFor(input.audioSeconds) : 0)
  const mediaTokens = visualTokens + audioTokens

  // Буферы MTMD: зрительный энкодер держит промежуточные тензоры на кадр,
  // аудио — мел-спектрограмму и состояния энкодера. Оценка по числу кадров.
  const mediaBufferBytes =
    visualTokens > 0 || audioTokens > 0
      ? Math.round((mmprojOnGpu ? 96 : 24) * MiB + visualTokens * 6 * 1024 + audioTokens * 2 * 1024)
      : 0

  /* ---- контекст ---- */
  const systemTokens = Math.max(0, Math.round(input.systemTokens ?? 0))
  const historyTokens = Math.max(0, Math.round(input.historyTokens ?? 0))
  const currentTokens = Math.max(0, Math.round(input.currentTokens ?? 0))
  const reservedOutput = Math.max(0, Math.round(input.reservedOutputTokens ?? 0))
  const contextTotal = systemTokens + historyTokens + currentTokens + mediaTokens + reservedOutput
  const context: ContextBreakdown = {
    system: systemTokens,
    history: historyTokens,
    current: currentTokens,
    media: mediaTokens,
    reservedOutput,
    total: contextTotal,
    capacity: contextSize,
    free: contextSize - contextTotal,
  }

  /**
   * Доля весов, которая реально попадает на GPU.
   *
   * У Gemma 3n/4 таблицы по-слойных эмбеддингов (PLE) остаются в RAM: на
   * Gemma 4 E2B на карту уходит около 45% файла. Без этой поправки оценка
   * VRAM завышалась на 1.5 ГБ и зря урезала контекст. Для остальных
   * архитектур выгружается всё, что попало в `offloadRatio`.
   */
  const gpuWeightShare = meta?.perLayerInputLength ? 0.45 : 1
  const gpuWeights = weightsBytes * offloadRatio * gpuWeightShare
  const cpuWeights = weightsBytes - gpuWeights

  // KV-кеш и вычислительные буферы живут на том устройстве, где слои:
  // при hybrid они делятся пропорционально выгруженным слоям.
  const kvGpu = kvCacheBytes * offloadRatio
  const overheadGpu = overheadBytes * offloadRatio
  const mediaGpu = mediaBufferBytes * offloadRatio

  // Проектор не делится по слоям: либо целиком на GPU, либо в RAM.
  const mmprojVramBytes = mmprojOnGpu ? mmprojBytes : 0
  const mmprojRamBytes = mmprojBytes - mmprojVramBytes
  // Без mmap ядро обязано прочитать файл целиком в RAM, даже при offload.
  const mmapRam = input.useMmap === false ? weightsBytes : 0
  const hostBytes = 192 * MiB + weightsBytes * 0.02

  const vramBytes = Math.round(gpuWeights + kvGpu + overheadGpu + mediaGpu + mmprojVramBytes)
  const ramBytes = Math.round(
    cpuWeights +
      (kvCacheBytes - kvGpu) +
      (overheadBytes - overheadGpu) +
      (mediaBufferBytes - mediaGpu) +
      mmprojRamBytes +
      hostBytes +
      mmapRam,
  )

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
  const contextOk = contextTotal <= contextSize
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
  if (!contextOk) {
    reasons.push(
      `Контекст переполнен: промпт, медиа и ответ занимают ${contextTotal} токенов при окне ${contextSize}. ` +
        'Увеличьте контекст или сократите историю/вложения.',
    )
  }
  if (meta?.perLayerInputLength && offloadRatio > 0) {
    // Это не ошибка, а факт размещения: пользователь должен понимать, почему
    // «вся модель на GPU» занимает не весь размер файла.
    reasons.push(
      'Таблицы по-слойных эмбеддингов этой архитектуры llama.cpp держит в RAM: на GPU уходит около 45% веса модели.',
    )
  }
  if (status === 'tight' && reasons.length === 0) {
    reasons.push('Запас меньше 10% по VRAM или 15% по RAM — возможны подгрузки и просадки скорости.')
  }

  const recommendation = options?.skipRecommendation
    ? { contextSize: 0, fits: true }
    : recommendContext(input)

  return {
    quant: input.quant ?? null,
    contextSize,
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
    mmprojBytes,
    mmprojVramBytes,
    mmprojRamBytes,
    mediaBufferBytes,
    visualTokens,
    audioTokens,
    mediaTokens,
    context,
    // Рекомендация считается тем же оценщиком, поэтому внутри неё этот вызов
    // идёт с флагом skipRecommendation: иначе получилась бы бесконечная
    // рекурсия «оценка → рекомендация → оценка».
    recommendedContextSize: recommendation.contextSize,
    recommendFits: recommendation.fits,
    oomRisk: !vramOk || !ramOk || !contextOk,
  }
}

/**
 * Наибольший контекст, который влезает в свободную VRAM/RAM с запасом.
 *
 * Перебирает лестницу контекстов от запрошенного вниз. Если не помещается
 * даже минимальный, возвращает его с `fits: false` — панель обязана показать
 * «недостаточно памяти», а не делать вид, что рекомендация решает проблему.
 */
export function recommendContext(input: EstimateInput): { contextSize: number; fits: boolean } {
  const requested = Math.max(512, Math.round(input.contextSize))
  const candidates = contextLadder(requested)
  for (const contextSize of candidates) {
    const result = estimate({ ...input, contextSize }, { skipRecommendation: true })
    if (result.status !== 'no' && result.context.free >= 0) return { contextSize, fits: true }
  }
  return { contextSize: candidates[candidates.length - 1] ?? 2048, fits: false }
}

/** Числовой вариант рекомендации для совместимости с прежними вызовами. */
export function recommendContextSize(input: EstimateInput): number {
  return recommendContext(input).contextSize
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
