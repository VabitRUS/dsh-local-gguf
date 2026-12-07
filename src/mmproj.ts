/**
 * Мультимодальные проекторы (`mmproj-*.gguf`): поиск, проверка совместимости
 * и описание возможностей.
 *
 * Ключевой факт: наличие файла с `mmproj` в имени ничего не гарантирует.
 * Проектор — отдельная GGUF-модель с архитектурой `clip`, и совместимость
 * определяется тремя вещами: семейство проектора (у Gemma 4 — `gemma4v` и
 * `gemma4a`), размерность проекции (должна совпадать с `embedding_length`
 * основной модели) и флаги `clip.has_vision_encoder` / `has_audio_encoder`.
 * Поэтому «любой mmproj рядом» не подключается: кандидат обязан пройти
 * проверку, иначе llama.cpp упадёт на загрузке.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'

import { readGgufMeta, visualTokensFor } from './gguf.js'
import type { GgufMeta } from './gguf.js'

/** Имя файла похоже на проектор: `mmproj-F16.gguf`, `mm-proj.gguf`, `projector.gguf`. */
export function isProjectorName(name: string): boolean {
  return /mm[-_. ]?proj|projector/i.test(name) && /\.gguf$/i.test(name)
}

export interface MmprojInfo {
  path: string
  name: string
  size: number
  /** В проекторе есть зрительный энкодер. */
  hasVision: boolean
  /** В проекторе есть аудио-энкодер. */
  hasAudio: boolean
  visionProjector: string | null
  audioProjector: string | null
  /** Размерность проекции: должна совпасть с hidden size основной модели. */
  projectionDim: number | null
  imageSize: number | null
  patchSize: number | null
  melBins: number | null
  /** Полные метаданные: нужны для оценки визуальных токенов. */
  meta: GgufMeta | null
  /** Ошибка разбора заголовка, если файл битый или обрезан. */
  error?: string
}

export interface MmprojCandidate extends MmprojInfo {
  compatible: boolean
  /** 0…100: чем больше, тем увереннее совпадение. */
  score: number
  reasons: string[]
}

/** Читает метаданные проектора; при ошибке возвращает `null`, а не бросает. */
export async function readProjector(file: string): Promise<MmprojInfo | null> {
  try {
    const stat = await fs.stat(file)
    if (!stat.isFile()) return null
    const meta = await readGgufMeta(file, 1024 * 1024)
    const clip = meta?.clip
    if (!meta || !clip) {
      return {
        path: file,
        name: path.basename(file),
        size: stat.size,
        hasVision: false,
        hasAudio: false,
        visionProjector: null,
        audioProjector: null,
        projectionDim: null,
        imageSize: null,
        patchSize: null,
        melBins: null,
        meta,
        error: 'файл не похож на проектор: в заголовке нет блока clip.*',
      }
    }
    return {
      path: file,
      name: path.basename(file),
      size: stat.size,
      hasVision: clip.hasVision,
      hasAudio: false, // audio disabled in 0.1.11
      visionProjector: clip.visionProjector ?? null,
      audioProjector: clip.audioProjector ?? null,
      projectionDim: clip.visionProjectionDim ?? clip.audioProjectionDim ?? null,
      imageSize: clip.imageSize ?? null,
      patchSize: clip.patchSize ?? null,
      melBins: clip.audioMelBins ?? null,
      meta,
    }
  } catch (error) {
    return {
      path: file,
      name: path.basename(file),
      size: 0,
      hasVision: false,
      hasAudio: false,
      visionProjector: null,
      audioProjector: null,
      projectionDim: null,
      imageSize: null,
      patchSize: null,
      melBins: null,
      meta: null,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/** Семейство архитектуры без суффикса энкодера: `gemma4v` → `gemma4`. */
function familyOf(value: string | null | undefined): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9.]/g, '')
    .replace(/(vision|audio|encoder|proj|projector|vl|v|a)$/g, '')
}

function normalizeName(value: string | null | undefined): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/**
 * Проверяет совместимость проектора с основной моделью.
 *
 * Правила намеренно консервативные: несовпадение семейства или размерности
 * проекции делает кандидат непригодным, а совпадение имени и каталога лишь
 * повышает уверенность. Если данных для проверки нет, кандидат помечается
 * «неизвестно» и не считается совместимым автоматически.
 */
export function checkCompatibility(
  mainMeta: GgufMeta | null | undefined,
  info: MmprojInfo,
): { compatible: boolean; score: number; reasons: string[] } {
  const reasons: string[] = []
  let score = 0

  if (info.error) {
    return { compatible: false, score: 0, reasons: [info.error] }
  }
  if (!info.hasVision && !info.hasAudio) {
    return { compatible: false, score: 0, reasons: ['проектор не объявляет ни зрительный, ни аудио-энкодер'] }
  }

  const mainArch = mainMeta?.architecture ?? null
  const projectorType = info.visionProjector ?? info.audioProjector
  const mainFamily = familyOf(mainArch)
  const projFamily = familyOf(projectorType)

  if (mainFamily && projFamily) {
    const matches = projFamily.startsWith(mainFamily) || mainFamily.startsWith(projFamily)
    if (matches) {
      score += 45
      reasons.push(`семейство проектора ${projectorType} совпадает с архитектурой ${mainArch}`)
    } else {
      // Несовпадение семейства — стоп-сигнал: llama.cpp такой проектор не примет.
      return {
        compatible: false,
        score: 0,
        reasons: [
          `проектор ${projectorType} не подходит модели ${mainArch}: другое семейство архитектур`,
        ],
      }
    }
  } else {
    reasons.push('семейство проектора проверить не удалось: в заголовке нет типа проектора')
  }

  const hidden = mainMeta?.embeddingLength ?? null
  if (hidden && info.projectionDim) {
    if (hidden === info.projectionDim) {
      score += 25
      reasons.push(`размерность проекции ${info.projectionDim} совпадает с embedding_length модели`)
    } else {
      return {
        compatible: false,
        score: 0,
        reasons: [
          `размерность проекции ${info.projectionDim} ≠ embedding_length модели ${hidden}`,
        ],
      }
    }
  } else {
    reasons.push('размерность проекции не проверена: нет данных в заголовке')
  }

  const mainName = normalizeName(mainMeta?.name)
  const projName = normalizeName(info.meta?.name ?? info.name)
  if (mainName && projName) {
    const mainTokens = new Set(mainName.split(' ').filter((token) => token.length > 1))
    const projTokens = projName.split(' ').filter((token) => token.length > 1)
    const overlap = projTokens.filter((token) => mainTokens.has(token)).length
    if (overlap > 0) {
      score += Math.min(20, overlap * 8)
      reasons.push(`имя проектора пересекается с именем модели (${overlap} совпадающих слов)`)
    }
  }

  // Уверенное совпадение семейства и размерности уже достаточно; остальное —
  // бонусы к порядку в списке.
  const compatible = Boolean(mainFamily && projFamily) && score >= 45
  if (!compatible && !reasons.length) reasons.push('недостаточно данных для проверки совместимости')
  return { compatible, score: Math.min(100, score), reasons }
}

/**
 * Ищет проекторы рядом с моделью и в общем каталоге моделей.
 *
 * Первый каталог — тот, где лежит `.gguf`: раскладка llama.cpp и Hugging Face
 * всегда держит `mmproj` рядом с весами. Второй — корень `modelsDir`: плагин
 * складывает скачанный проектор туда, если модель лежит в подпапке.
 * Подкаталоги не обходятся, чтобы не подхватить проектор от другой модели.
 */
export async function discoverProjectors(
  modelPath: string,
  extraDirs: string[] = [],
): Promise<MmprojCandidate[]> {
  const mainMeta = await readGgufMeta(modelPath)
  const candidates: MmprojCandidate[] = []
  const seen = new Set<string>()
  for (const dir of [path.dirname(modelPath), ...extraDirs]) {
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile() || !isProjectorName(entry.name)) continue
      const file = path.join(dir, entry.name)
      const key = file.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      const info = await readProjector(file)
      if (!info) continue
      const verdict = checkCompatibility(mainMeta, info)
      candidates.push({ ...info, ...verdict })
    }
  }
  candidates.sort((left, right) => right.score - left.score || left.size - right.size)
  return candidates
}

/** Лучший совместимый проектор или `null`. */
export async function bestProjector(modelPath: string): Promise<MmprojCandidate | null> {
  const candidates = await discoverProjectors(modelPath)
  return candidates.find((candidate) => candidate.compatible) ?? null
}

/**
 * Оценка визуальных токенов одного кадра для конкретного проектора.
 * Возвращает `null`, если проектор не умеет изображения.
 */
export function visionTokensForImage(
  info: MmprojInfo,
  width: number,
  height: number,
  count = 1,
): number | null {
  if (!info.hasVision) return null
  return visualTokensFor(info.meta, width, height, count)
}
