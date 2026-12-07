/**
 * `dsh-local-node-llm` — локальный LLM-провайдер для DeepSeek Harness.
 *
 * Модели `.gguf` исполняются внутри процесса DSH через `node-llama-cpp`,
 * загруженный в `worker_thread`. Внешний сервер, Ollama и localhost-эндпоинты
 * не используются.
 *
 * Хост-половина плагина отвечает за:
 *  - каталог моделей и настройки (локальный JSON рядом с плагином);
 *  - регистрацию адаптера в `ctx.llm` (провайдер `local-node-llm`);
 *  - HTTP-маршруты для карточки настроек;
 *  - пересылку `StreamChunk` из воркера в DSH без исполнения инструментов.
 */
import { createWriteStream, existsSync, promises as fs, readdirSync, statfsSync, statSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'

import {
  audioTokensFor,
  estimate as estimateFit,
  isLighterQuant,
  plan as planFit,
  quantOf,
  readGgufMeta,
  readRemoteGgufMeta,
  sortQuants,
  STATUS_LABEL,
  visualTokensFor,
} from './gguf.js'
import type { ComputeMode, Estimate, FitStatus, GgufMeta, Plan, QuantCandidate } from './gguf.js'
import {
  checkCompatibility,
  discoverProjectors,
  isProjectorName,
  readProjector,
} from './mmproj.js'
import type { MmprojCandidate, MmprojInfo } from './mmproj.js'
import { cudaDllsIn, installServer, installedServer, pickVariant, removeServer } from './llamaserver.js'
import type { ServerManifest } from './llamaserver.js'
import {
  effectiveParamsB,
  formatParamsLabel,
  hfJson,
  hfModelInfoUrl,
  hfResolveUrl,
  hfSearchModels,
  hfSearchPageUrl,
  isIgnorableGguf,
  metadataParamsB,
  nominalParamsB,
  normalizeHfFilters,
  paramsBFromName,
} from './hf.js'
import type { HfFile, HfRepo } from './hf.js'

type AnyRec = Record<string, any>

const PROVIDER = 'local-node-llm'
/**
 * Название провайдера в выпадающем списке моделей чата. `providerInfo()`
 * читается только в момент регистрации адаптера, поэтому смена языка
 * перерегистрирует маршруты (`handle.replace`) и публикует
 * `llm/adapters-updated`.
 */
const PROVIDER_TITLES: Record<Lang, string> = {
  ru: 'Локальные GGUF (node-llama-cpp)',
  en: 'Local GGUF (node-llama-cpp)',
  zh: '本地 GGUF (node-llama-cpp)',
  es: 'GGUF Local (node-llama-cpp)',
}
/** Единицы размера в описании модели: кириллица только для русского. */
const SIZE_UNITS: Record<Lang, { gb: string; mb: string }> = {
  ru: { gb: 'ГБ', mb: 'МБ' },
  en: { gb: 'GB', mb: 'MB' },
  zh: { gb: 'GB', mb: 'MB' },
  es: { gb: 'GB', mb: 'MB' },
}

/**
 * Версия пользовательского соглашения (Disclaimer / As-Is Waiver).
 *
 * Хранится вместе с настройками: если текст или его юридическая редакция
 * меняются, версия поднимается, и плагин снова просит подтверждение. Пока
 * версия в конфиге ниже текущей, скачивание и запуск моделей заблокированы.
 */
const DISCLAIMER_VERSION = 1

/** Короткий текст блокировки на языке интерфейса (для чата и HTTP-ошибок). */
const DISCLAIMER_GATE_TEXT: Record<Lang, string> = {
  ru: 'Сначала примите Disclaimer / As-Is Waiver в настройках плагина: скачивание и запуск моделей заблокированы до подтверждения.',
  en: 'Accept the Disclaimer / As-Is Waiver in the plugin settings first: downloads and model launches are blocked until then.',
  zh: '请先在插件设置中接受免责声明（Disclaimer / As-Is Waiver）：在确认之前，模型下载与启动将被阻止。',
  es: 'Acepte primero el Descargo de responsabilidad / As-Is Waiver en los ajustes del plugin: las descargas y el inicio de modelos están bloqueados hasta entonces.',
}
const API_PREFIX = '/api/local-node-llm'
const MAX_BODY = 65536
/** Сколько ждать выгрузку модели перед удалением файла с диска. */
const UNLOAD_TIMEOUT_MS = 15000
/** Сколько ждать живой опрос VRAM/RAM: панель не должна ждать инициализацию GPU. */
const MEMORY_TIMEOUT_MS = 2500

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_DIR = path.resolve(HERE, '..')
const WORKER_FILE = path.join(HERE, 'worker.js')
const STATE_DIR = path.join(PACKAGE_DIR, '.state')
const SETTINGS_FILE = path.join(STATE_DIR, 'settings.json')

/**
 * PATH процесса на момент старта. Храним отдельно, чтобы при смене каталога
 * CUDA каждый раз собирать его заново, а не накапливать дубликаты записей.
 */
const BASE_PATH = process.env.PATH ?? ''

/* ------------------------------------------------------------------ настройки */

type PresetId = 'potato' | 'vram8' | 'vram12'

interface Settings {
  modelsDir: string
  cacheDir: string
  preset: PresetId
  computeMode: ComputeMode
  contextSize: number
  gpuLayers: number | 'auto'
  flashAttention: boolean
  kvCache: 'q8_0' | 'f16'
  vramReserveMb: number
  temperature: number
  maxTokens: number
  /** Анти-цикл: штраф за повторы. 1 — выключен, 1.12 — мягкое удержание темы. */
  repeatPenalty: number
  pythonHint: boolean
  /** Жёстко требовать ответ на языке пользователя, без посторонних иероглифов. */
  langLock: boolean
  threads: number
  selectedModel: string
  uiLang: UiLang
  /** Режим размещения CUDA 12 Runtime: папка плагина (приоритет) или своя. */
  cudaTargetMode: CudaTargetMode
  /** Каталог с DLL CUDA 12 / CUDA 13 (cudart64_*, cublas64_*, cublasLt64_*). */
  cudaRuntimeDir: string
  /** Какой набор DLL скачивать и проверять: CUDA 13, CUDA 12 или оба. */
  cudaDllSet: CudaDllSet
  /** Дописать каталог в пользовательский PATH Windows (только для custom). */
  cudaAddToUserPath: boolean
  /** Пользователь принял Disclaimer / As-Is Waiver. */
  disclaimerAccepted: boolean
  /** Версия принятого текста: старые подтверждения перестают действовать. */
  disclaimerVersion: number
  /** Момент принятия в ISO-формате (для аудита в локальном конфиге). */
  disclaimerAcceptedAt: string
  /* ---- мультимодальность ---- */
  /** Включена ли нативная передача изображений и аудио в модель. */
  multimodal: boolean
  /** Ручной выбор проектора по id модели; пусто — автопоиск рядом с файлом. */
  mmprojMap: Record<string, string>
  /** Держать проектор на GPU (llama.cpp: `--mmproj-offload`). */
  mmprojOnGpu: boolean
  /** Как считать ресурсы: авто (плагин подбирает контекст) или ручной режим. */
  resourceMode: 'auto' | 'manual'
  /** Какую сборку llama-server ставить: авто по платформе и CUDA. */
  mmServerBuild: 'auto' | 'cuda13' | 'cuda12' | 'vulkan' | 'cpu'
  /** Сколько изображений максимум уходит в одном запросе. */
  imagesMax: number
  /** Максимальная длительность аудио в одном запросе, секунды. */
  audioMaxSeconds: number
}

/** Языки, на которые переводятся строки плагина в списке моделей чата. */
type Lang = 'ru' | 'en' | 'zh' | 'es'

type UiLang = 'auto' | Lang

/** Куда складывать CUDA Runtime: в папку плагина или в выбранную вручную. */
type CudaTargetMode = 'plugin' | 'custom'

/**
 * Набор CUDA DLL для скачивания и проверки.
 *
 * `cuda13` — основной быстрый движок под RTX 50xx и новые драйверы,
 * `cuda12` — совместимость и запасной вариант, `both` — оба набора сразу.
 */
type CudaDllSet = 'cuda13' | 'cuda12' | 'both'

/** Приводит значение из настроек/запроса к допустимому набору DLL. */
function normalizeCudaDllSet(value: unknown): CudaDllSet {
  return value === 'cuda13' || value === 'both' || value === 'cuda12' ? value : 'cuda12'
}

const UI_LANGS: { id: UiLang; label: string }[] = [
  { id: 'auto', label: 'auto' },
  { id: 'ru', label: 'Русский' },
  { id: 'en', label: 'English' },
  { id: 'zh', label: '中文' },
  { id: 'es', label: 'Español' },
]

function normalizeUiLang(value: unknown): UiLang {
  return value === 'ru' || value === 'en' || value === 'zh' || value === 'es' ? value : 'auto'
}

interface PresetSpec {
  labelKey: string
  summaryKey: string
  quant: string
  computeMode: ComputeMode
  contextSize: number
  gpuLayers: number | 'auto'
  flashAttention: boolean
  kvCache: 'q8_0' | 'f16'
  vramReserveMb: number
}

const PRESETS: Record<PresetId, PresetSpec> = {
  potato: {
    labelKey: 'preset.potato.label',
    summaryKey: 'preset.potato.summary',
    quant: 'Q4_K_M',
    computeMode: 'cpu',
    contextSize: 8192,
    gpuLayers: 0,
    flashAttention: false,
    kvCache: 'q8_0',
    vramReserveMb: 0,
  },
  vram8: {
    labelKey: 'preset.vram8.label',
    summaryKey: 'preset.vram8.summary',
    quant: 'Q4_K_M / Q5_K_M',
    computeMode: 'auto',
    contextSize: 32768,
    gpuLayers: 'auto',
    flashAttention: true,
    kvCache: 'q8_0',
    vramReserveMb: 1536,
  },
  vram12: {
    labelKey: 'preset.vram12.label',
    summaryKey: 'preset.vram12.summary',
    quant: 'Q4_K_M / Q6_K',
    computeMode: 'auto',
    contextSize: 65536,
    gpuLayers: 'auto',
    flashAttention: true,
    kvCache: 'q8_0',
    vramReserveMb: 1024,
  },
}

const COMPUTE_MODES: { id: ComputeMode; labelKey: string; hintKey: string }[] = [
  { id: 'auto', labelKey: 'mode.auto.label', hintKey: 'mode.auto.hint' },
  { id: 'cuda', labelKey: 'mode.cuda.label', hintKey: 'mode.cuda.hint' },
  { id: 'vulkan', labelKey: 'mode.vulkan.label', hintKey: 'mode.vulkan.hint' },
  { id: 'hybrid', labelKey: 'mode.hybrid.label', hintKey: 'mode.hybrid.hint' },
  { id: 'cpu', labelKey: 'mode.cpu.label', hintKey: 'mode.cpu.hint' },
]

interface QuantOption {
  quant: string
  file: string
  size: number
}

interface Recommendation {
  id: string
  label: string
  params: string
  repo?: string
  quants?: QuantOption[]
  defaultQuant?: string
  arch?: GgufMeta
  note?: string
  search?: string
}

/**
 * Только проверенные прямые сборки: репозиторий, реальные имена файлов и
 * точные размеры, снятые через `?blobs=true`. `arch` — реальные ключи из
 * заголовка GGUF, чтобы расчёт VRAM/RAM был точным ещё до скачивания.
 */
const CATALOG: Record<PresetId, Recommendation[]> = {
  potato: [
    {
      id: 'qwen3.5-2b',
      label: 'Qwen3.5-2B',
      params: '2B',
      repo: 'unsloth/Qwen3.5-2B-GGUF',
      defaultQuant: 'Q4_K_M',
      arch: {
        architecture: 'qwen35',
        blockCount: 24,
        headCount: 8,
        headCountKv: 2,
        keyLength: 256,
        embeddingLength: 2048,
        contextLength: 262144,
      },
      quants: [
        { quant: 'UD-Q2_K_XL', file: 'Qwen3.5-2B-UD-Q2_K_XL.gguf', size: 966533376 },
        { quant: 'Q3_K_M', file: 'Qwen3.5-2B-Q3_K_M.gguf', size: 1107149056 },
        { quant: 'Q4_K_M', file: 'Qwen3.5-2B-Q4_K_M.gguf', size: 1280835840 },
        { quant: 'UD-Q4_K_XL', file: 'Qwen3.5-2B-UD-Q4_K_XL.gguf', size: 1339752704 },
        { quant: 'Q5_K_M', file: 'Qwen3.5-2B-Q5_K_M.gguf', size: 1435238656 },
        { quant: 'Q6_K', file: 'Qwen3.5-2B-Q6_K.gguf', size: 1574961408 },
        { quant: 'UD-Q6_K_XL', file: 'Qwen3.5-2B-UD-Q6_K_XL.gguf', size: 1864483072 },
        { quant: 'Q8_0', file: 'Qwen3.5-2B-Q8_0.gguf', size: 2012012800 },
      ],
    },
    {
      id: 'qwen2.5-coder-1.5b',
      label: 'Qwen2.5-Coder-1.5B-Instruct',
      params: '1.5B',
      repo: 'Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF',
      defaultQuant: 'Q4_K_M',
      arch: {
        architecture: 'qwen2',
        blockCount: 28,
        headCount: 12,
        headCountKv: 2,
        embeddingLength: 1536,
        contextLength: 32768,
      },
      quants: [
        { quant: 'Q2_K', file: 'qwen2.5-coder-1.5b-instruct-q2_k.gguf', size: 752880192 },
        { quant: 'Q3_K_M', file: 'qwen2.5-coder-1.5b-instruct-q3_k_m.gguf', size: 924456000 },
        { quant: 'Q4_K_M', file: 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf', size: 1117320768 },
        { quant: 'Q5_K_M', file: 'qwen2.5-coder-1.5b-instruct-q5_k_m.gguf', size: 1285494336 },
        { quant: 'Q6_K', file: 'qwen2.5-coder-1.5b-instruct-q6_k.gguf', size: 1464178752 },
        { quant: 'Q8_0', file: 'qwen2.5-coder-1.5b-instruct-q8_0.gguf', size: 1894532160 },
      ],
    },
  ],
  vram8: [
    {
      id: 'qwen3.5-4b',
      label: 'Qwen3.5-4B',
      params: '4B',
      repo: 'unsloth/Qwen3.5-4B-GGUF',
      defaultQuant: 'Q4_K_M',
      arch: {
        architecture: 'qwen35',
        blockCount: 32,
        headCount: 16,
        headCountKv: 4,
        keyLength: 256,
        embeddingLength: 2560,
        contextLength: 262144,
      },
      quants: [
        { quant: 'UD-Q2_K_XL', file: 'Qwen3.5-4B-UD-Q2_K_XL.gguf', size: 1940825248 },
        { quant: 'Q3_K_M', file: 'Qwen3.5-4B-Q3_K_M.gguf', size: 2293388448 },
        { quant: 'Q4_K_M', file: 'Qwen3.5-4B-Q4_K_M.gguf', size: 2740937888 },
        { quant: 'UD-Q4_K_XL', file: 'Qwen3.5-4B-UD-Q4_K_XL.gguf', size: 2912109728 },
        { quant: 'Q5_K_M', file: 'Qwen3.5-4B-Q5_K_M.gguf', size: 3143656608 },
        { quant: 'Q6_K', file: 'Qwen3.5-4B-Q6_K.gguf', size: 3525956768 },
        { quant: 'Q8_0', file: 'Qwen3.5-4B-Q8_0.gguf', size: 4482403488 },
      ],
    },
    {
      id: 'qwen3-4b-instruct-2507',
      label: 'Qwen3-4B-Instruct-2507',
      params: '4B',
      repo: 'unsloth/Qwen3-4B-Instruct-2507-GGUF',
      defaultQuant: 'Q4_K_M',
      arch: {
        architecture: 'qwen3',
        blockCount: 36,
        headCount: 32,
        headCountKv: 8,
        keyLength: 128,
        embeddingLength: 2560,
        contextLength: 262144,
      },
      quants: [
        { quant: 'Q2_K', file: 'Qwen3-4B-Instruct-2507-Q2_K.gguf', size: 1669500000 },
        { quant: 'Q3_K_M', file: 'Qwen3-4B-Instruct-2507-Q3_K_M.gguf', size: 2075618400 },
        { quant: 'Q4_K_M', file: 'Qwen3-4B-Instruct-2507-Q4_K_M.gguf', size: 2497281120 },
        { quant: 'UD-Q4_K_XL', file: 'Qwen3-4B-Instruct-2507-UD-Q4_K_XL.gguf', size: 2546340960 },
        { quant: 'Q5_K_M', file: 'Qwen3-4B-Instruct-2507-Q5_K_M.gguf', size: 2889514080 },
        { quant: 'Q6_K', file: 'Qwen3-4B-Instruct-2507-Q6_K.gguf', size: 3306261600 },
        { quant: 'Q8_0', file: 'Qwen3-4B-Instruct-2507-Q8_0.gguf', size: 4280405600 },
      ],
    },
    {
      id: 'gemma-4-e2b',
      label: 'Gemma-4-E2B-It',
      params: '2B (MoE)',
      repo: 'unsloth/gemma-4-E2B-it-GGUF',
      defaultQuant: 'Q4_K_M',
      arch: {
        architecture: 'gemma4',
        blockCount: 35,
        headCount: 8,
        headCountKv: 1,
        keyLength: 512,
        embeddingLength: 1536,
        contextLength: 131072,
      },
      quants: [
        { quant: 'UD-Q2_K_XL', file: 'gemma-4-E2B-it-UD-Q2_K_XL.gguf', size: 2403614816 },
        { quant: 'Q3_K_M', file: 'gemma-4-E2B-it-Q3_K_M.gguf', size: 2536786016 },
        { quant: 'Q4_K_M', file: 'gemma-4-E2B-it-Q4_K_M.gguf', size: 3106738272 },
        { quant: 'UD-Q4_K_XL', file: 'gemma-4-E2B-it-UD-Q4_K_XL.gguf', size: 3184496736 },
        { quant: 'Q5_K_M', file: 'gemma-4-E2B-it-Q5_K_M.gguf', size: 3356037216 },
        { quant: 'Q6_K', file: 'gemma-4-E2B-it-Q6_K.gguf', size: 4501721184 },
        { quant: 'Q8_0', file: 'gemma-4-E2B-it-Q8_0.gguf', size: 5048352864 },
      ],
    },
  ],
  vram12: [
    {
      id: 'omnicoder-9b',
      label: 'OmniCoder-9B',
      params: '9B',
      repo: 'Tesslate/OmniCoder-9B-GGUF',
      defaultQuant: 'Q4_K_M',
      arch: {
        architecture: 'qwen35',
        blockCount: 32,
        headCount: 16,
        headCountKv: 4,
        keyLength: 256,
        embeddingLength: 4096,
        contextLength: 262144,
      },
      quants: [
        { quant: 'Q2_K', file: 'omnicoder-9b-q2_k.gguf', size: 3827261760 },
        { quant: 'Q3_K_M', file: 'omnicoder-9b-q3_k_m.gguf', size: 4623524160 },
        { quant: 'Q4_K_M', file: 'omnicoder-9b-q4_k_m.gguf', size: 5737242944 },
        { quant: 'Q5_K_M', file: 'omnicoder-9b-q5_k_m.gguf', size: 6523674944 },
        { quant: 'Q6_K', file: 'omnicoder-9b-q6_k.gguf', size: 7359258944 },
        { quant: 'Q8_0', file: 'omnicoder-9b-q8_0.gguf', size: 9527501120 },
      ],
    },
  ],
}

/* --------------------------------------------------------------- утилиты пути */

function driveRoot(target: string): string {
  const root = path.parse(path.resolve(target)).root
  return root.replace(/[\\/]+$/, '').toUpperCase()
}

function isSystemDrive(target: string): boolean {
  return driveRoot(target) === 'C:'
}

function existingDrives(): string[] {
  if (process.platform !== 'win32') return ['/']
  const drives: string[] = []
  for (let code = 68; code <= 90; code += 1) {
    const root = `${String.fromCharCode(code)}:\\`
    if (existsSync(root)) drives.push(root)
  }
  return drives
}

/** Базовый каталог на не-C-диске: F:, затем D:, E:, G:, затем любой не-C-диск. */
function pickBaseDir(): string {
  const preferred = ['F:', 'D:', 'E:', 'G:']
  for (const drive of preferred) {
    const root = `${drive}\\`
    if (existsSync(root)) return path.join(root, 'DSH', 'local-node-llm')
  }
  for (const root of existingDrives()) {
    if (root.toUpperCase() !== 'C:\\') return path.join(root, 'DSH', 'local-node-llm')
  }
  return path.join(PACKAGE_DIR, '.data')
}

/**
 * Штраф за повторы по умолчанию: 1.15.
 *
 * Мелкие локальные модели (1.5–4B) без штрафа уходят в бесконечные списки и
 * повторы одной фразы. Значение ниже 1 поощряет повторы, поэтому снизу
 * ограничиваем единицей.
 */
const REPEAT_PENALTY_DEFAULT = 1.15
/** Старое значение по умолчанию: считаем его «не настроенным» и поднимаем до 1.15. */
const REPEAT_PENALTY_LEGACY = 1.12

function defaultSettings(): Settings {
  const base = pickBaseDir()
  return {
    modelsDir: path.join(base, 'models'),
    cacheDir: path.join(base, 'cache'),
    preset: 'potato',
    computeMode: PRESETS.potato.computeMode,
    contextSize: PRESETS.potato.contextSize,
    gpuLayers: PRESETS.potato.gpuLayers,
    flashAttention: PRESETS.potato.flashAttention,
    kvCache: PRESETS.potato.kvCache,
    vramReserveMb: PRESETS.potato.vramReserveMb,
    temperature: 0.3,
    maxTokens: 2048,
    repeatPenalty: REPEAT_PENALTY_DEFAULT,
    pythonHint: false,
    langLock: true,
    threads: 0,
    selectedModel: '',
    uiLang: 'auto',
    cudaTargetMode: 'plugin',
    cudaRuntimeDir: path.join(base, 'cache', 'cuda-runtime'),
    cudaDllSet: 'cuda12',
    cudaAddToUserPath: false,
    disclaimerAccepted: false,
    disclaimerVersion: 0,
    disclaimerAcceptedAt: '',
    // Мультимодальность включена по умолчанию, но без проектора ничего не
    // меняет: текстовые модели продолжают идти прямым путём.
    multimodal: true,
    mmprojMap: {},
    mmprojOnGpu: true,
    resourceMode: 'auto',
    mmServerBuild: 'auto',
    imagesMax: 4,
    audioMaxSeconds: 60,
  }
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, Math.round(value)))
}

/**
 * Штраф за повторы: 1 — выключен, больше — сильнее. Значения ниже 1 поощряют
 * повторы, поэтому снизу ограничиваем единицей и округляем до сотых.
 */
function clampPenalty(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return REPEAT_PENALTY_DEFAULT
  return Math.min(2, Math.max(1, Math.round(parsed * 100) / 100))
}

/**
 * Миграция сохранённого значения: 1.12 было прежним значением по умолчанию,
 * а не осознанным выбором пользователя, поэтому поднимаем его до 1.15.
 */
function migratePenalty(value: unknown): unknown {
  const parsed = Number(value)
  if (Number.isFinite(parsed) && Math.abs(parsed - REPEAT_PENALTY_LEGACY) < 0.005) return REPEAT_PENALTY_DEFAULT
  return value
}

function normalizeComputeMode(value: unknown, fallback: ComputeMode): ComputeMode {
  return value === 'auto' || value === 'cuda' || value === 'vulkan' || value === 'hybrid' || value === 'cpu'
    ? value
    : fallback
}

function sanitizeSettings(input: AnyRec): Settings {
  const base = defaultSettings()
  const presetId: PresetId = input.preset === 'vram8' || input.preset === 'vram12' ? input.preset : 'potato'
  const preset = PRESETS[presetId]
  const modelsDir = typeof input.modelsDir === 'string' && input.modelsDir.trim() ? path.resolve(input.modelsDir.trim()) : base.modelsDir
  const cacheDir = typeof input.cacheDir === 'string' && input.cacheDir.trim() ? path.resolve(input.cacheDir.trim()) : base.cacheDir
  const gpuLayers = input.gpuLayers === 'auto' ? 'auto' : typeof input.gpuLayers === 'number' ? clamp(input.gpuLayers, 0, 999) : preset.gpuLayers
  const cudaTargetMode: CudaTargetMode = input.cudaTargetMode === 'custom' ? 'custom' : 'plugin'
  // В режиме «папка плагина» путь всегда выводится из каталога кеша: так он
  // переезжает вместе с кешем на другой диск и не расходится с настройками.
  const cudaRuntimeDir =
    cudaTargetMode === 'plugin'
      ? path.join(cacheDir, 'cuda-runtime')
      : typeof input.cudaRuntimeDir === 'string' && input.cudaRuntimeDir.trim()
        ? path.resolve(input.cudaRuntimeDir.trim())
        : path.join(cacheDir, 'cuda-runtime')
  return {
    modelsDir,
    cacheDir,
    preset: presetId,
    computeMode: normalizeComputeMode(input.computeMode, preset.computeMode),
    contextSize: clamp(Number(input.contextSize ?? preset.contextSize), 512, 262144),
    gpuLayers,
    flashAttention: typeof input.flashAttention === 'boolean' ? input.flashAttention : preset.flashAttention,
    kvCache: input.kvCache === 'f16' ? 'f16' : 'q8_0',
    vramReserveMb: clamp(Number(input.vramReserveMb ?? preset.vramReserveMb), 0, 16384),
    temperature: Math.min(2, Math.max(0, Number(input.temperature ?? base.temperature) || 0)),
    maxTokens: clamp(Number(input.maxTokens ?? base.maxTokens), 64, 32768),
    repeatPenalty: clampPenalty(migratePenalty(input.repeatPenalty ?? base.repeatPenalty)),
    pythonHint: Boolean(input.pythonHint),
    // Новое поле: в сохранённых настройках его нет, поэтому по умолчанию включено.
    langLock: typeof input.langLock === 'boolean' ? input.langLock : true,
    threads: clamp(Number(input.threads ?? 0), 0, 512),
    selectedModel: typeof input.selectedModel === 'string' ? input.selectedModel : '',
    uiLang: normalizeUiLang(input.uiLang),
    cudaTargetMode,
    cudaRuntimeDir,
    // Новое поле: в сохранённых настройках его нет, поэтому по умолчанию
    // остаётся CUDA 12 — уже установленный набор продолжает определяться.
    cudaDllSet: normalizeCudaDllSet(input.cudaDllSet),
    cudaAddToUserPath: Boolean(input.cudaAddToUserPath),
    // Подтверждение дисклеймера хранится в локальном конфиге плагина рядом с
    // настройками. Версия сравнивается с DISCLAIMER_VERSION: старый accept не
    // должен открывать доступ к новой редакции текста.
    disclaimerAccepted: input.disclaimerAccepted === true,
    disclaimerVersion: clamp(Number(input.disclaimerVersion ?? 0), 0, 1000),
    disclaimerAcceptedAt:
      typeof input.disclaimerAcceptedAt === 'string' ? input.disclaimerAcceptedAt.slice(0, 64) : '',
    // Новые поля мультимодальности: в старых настройках их нет, поэтому
    // значения по умолчанию не ломают уже настроенные текстовые модели.
    multimodal: typeof input.multimodal === 'boolean' ? input.multimodal : true,
    mmprojMap: normalizeMmprojMap(input.mmprojMap),
    mmprojOnGpu: typeof input.mmprojOnGpu === 'boolean' ? input.mmprojOnGpu : true,
    resourceMode: input.resourceMode === 'manual' ? 'manual' : 'auto',
    mmServerBuild: normalizeServerBuild(input.mmServerBuild),
    imagesMax: clamp(Number(input.imagesMax ?? 4), 1, 16),
    audioMaxSeconds: clamp(Number(input.audioMaxSeconds ?? 60), 1, 600),
  }
}

/** Ручной выбор проектора: только строковые пары, без мусора из старых файлов. */
function normalizeMmprojMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!value || typeof value !== 'object') return out
  for (const [key, path] of Object.entries(value as AnyRec)) {
    if (typeof key !== 'string' || !key) continue
    if (typeof path !== 'string' || !path.trim()) continue
    out[key.slice(0, 200)] = path.trim().slice(0, 4096)
  }
  return out
}

function normalizeServerBuild(value: unknown): Settings['mmServerBuild'] {
  return value === 'cuda13' || value === 'cuda12' || value === 'vulkan' || value === 'cpu' ? value : 'auto'
}

async function loadSettings(): Promise<Settings> {
  const defaults = defaultSettings()
  try {
    const raw = await fs.readFile(SETTINGS_FILE, 'utf8')
    const parsed = JSON.parse(raw) as AnyRec
    return sanitizeSettings({ ...defaults, ...parsed })
  } catch {
    return defaults
  }
}

async function saveSettings(settings: Settings): Promise<void> {
  await fs.mkdir(STATE_DIR, { recursive: true })
  await fs.writeFile(SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
}

/* ------------------------------------------------------------- текст и блоки */

/**
 * Жёсткое требование языка ответа: мелкие локальные модели без него
 * соскальзывают на китайский или смешивают языки в одном ответе.
 */
const LANG_LOCK_HINT =
  "Answer strictly in the language of the user's last message. Do not mix the answer with Chinese, Japanese, Korean or any other foreign characters or hieroglyphs unless the user explicitly asked for them. Keep code, file paths, identifiers, commands and quoted output exactly as they are."

const PYTHON_HINT =
  'Для точных вычислений используй Python в терминале (инструмент выполнения команд), а не счёт в уме.'

function partText(part: any): string {
  if (typeof part === 'string') return part
  if (!part || typeof part !== 'object') return ''
  switch (part.type) {
    case 'text':
      return typeof part.text === 'string' ? part.text : ''
    case 'reasoning':
      return ''
    case 'tool-call':
      return `<tool_call>${JSON.stringify({ name: part.name, arguments: parseArguments(part.arguments) })}</tool_call>`
    case 'tool-result':
    case 'tool-response': {
      const content = typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? '')
      return `Результат инструмента ${String(part.name ?? part.toolName ?? '')}:\n${content}`
    }
    case 'image':
      return '[изображение]'
    case 'file':
      return '[файл]'
    default:
      return typeof part.text === 'string' ? part.text : ''
  }
}

function parseArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? {}
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => partText(part))
      .filter((text) => text.length > 0)
      .join('\n')
  }
  if (content && typeof content === 'object') return partText(content)
  return ''
}

function normalizeMessages(messages: unknown): { role: string; text: string }[] {
  if (!Array.isArray(messages)) return []
  const out: { role: string; text: string }[] = []
  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') {
      const text = contentText(raw)
      if (text.trim()) out.push({ role: 'user', text })
      continue
    }
    const message = raw as AnyRec
    const text = contentText(message.content ?? message.text ?? message.parts)
    const role = typeof message.role === 'string' ? message.role : 'user'
    if (!text.trim()) continue
    out.push({ role, text })
  }
  return out
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/** Размер модели для описания в списке моделей: единицы по активному языку. */
function formatSize(bytes: number, lang: Lang): string {
  const units = SIZE_UNITS[lang] ?? SIZE_UNITS.en
  if (!Number.isFinite(bytes) || bytes <= 0) return '—'
  const gb = bytes / 1024 ** 3
  if (gb >= 1) return `${gb.toFixed(2)} ${units.gb}`
  return `${Math.round(bytes / 1024 ** 2)} ${units.mb}`
}

/* ------------------------------------------------------ мультимодальность */

/** Каталог установленного `llama-server`. */
function serverDir(settings: Settings): string {
  return path.join(settings.cacheDir, 'llama-server')
}

/**
 * Форматы аудио, которые декодирует MTMD.
 *
 * llama.cpp читает медиа через miniaudio, а он поддерживает ровно WAV, MP3 и
 * FLAC. OGG/OPUS/контейнеры (m4a/aac/webm) не декодируются — обещать их
 * нельзя, иначе пользователь получит непонятную ошибку уже на сервере.
 * Неподдерживаемый формат отсекается здесь, до запуска модели.
 */
const AUDIO_EXTENSIONS: Record<string, string> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
}

/**
 * Расширения, которые вообще являются аудио.
 *
 * Отдельно от поддерживаемых: если пользователь прикрепил `.ogg`, модель с
 * аудио-энкодером обязана сказать «этот формат не поддерживается», а не
 * молча отправить текстовый хэндл файла. `miniaudio` в llama.cpp декодирует
 * только WAV/MP3/FLAC, поэтому остальное здесь — повод для понятной ошибки.
 */
const AUDIO_KNOWN = new Set([
  '.wav',
  '.mp3',
  '.flac',
  '.ogg',
  '.opus',
  '.m4a',
  '.aac',
  '.webm',
  '.wma',
  '.aiff',
  '.aif',
])

/** Пределы на вложение: защита от гигантских файлов в base64-запросе. */
const IMAGE_MAX_BYTES = 16 * 1024 * 1024
const AUDIO_MAX_BYTES = 32 * 1024 * 1024

/** Один блок мультимодального сообщения для воркера. */
interface MediaPart {
  type: 'text' | 'image' | 'audio'
  text?: string
  /** Base64 без префикса `data:`. */
  data?: string
  mediaType?: string
  name?: string
}

/**
 * Хэндл файла, который DSH подставляет вместо вложения.
 *
 * Файлы (в отличие от изображений) никогда не доходят до адаптера нативно:
 * `projectFilesToText` заменяет блок на детерминированный текст с абсолютным
 * путём к неизменной копии. Аудио в установленной версии DSH — это именно
 * файл, поэтому единственный способ отдать его модели нативно — распознать
 * этот хэндл и прочитать байты по указанному пути.
 */
const FILE_HANDLE =
  /\[File ("(?:[^"\\]|\\.)*") \((\d+) bytes, sha256:([0-9a-f]+)\): verbatim read-only copy saved at ("(?:[^"\\]|\\.)*")\./

/** Длительность WAV по заголовку: единственный формат с дешёвым разбором. */
function wavDurationSeconds(data: Buffer): number | null {
  if (data.length < 44) return null
  if (data.toString('latin1', 0, 4) !== 'RIFF' || data.toString('latin1', 8, 12) !== 'WAVE') return null
  let offset = 12
  let byteRate = 0
  let dataSize = 0
  while (offset + 8 <= data.length) {
    const id = data.toString('latin1', offset, offset + 4)
    const size = data.readUInt32LE(offset + 4)
    if (id === 'fmt ' && offset + 20 <= data.length) {
      byteRate = data.readUInt32LE(offset + 16)
    } else if (id === 'data') {
      dataSize = size
      break
    }
    offset += 8 + size + (size % 2)
  }
  if (!byteRate || !dataSize) return null
  return dataSize / byteRate
}

/** Разбирает текст на куски: обычный текст и аудио-вложения по хэндлам. */
function splitAudioHandles(text: string): {
  kind: 'text' | 'audio'
  value: string
  path?: string
  name?: string
  /** Формат декодируется MTMD (WAV/MP3/FLAC). */
  supported?: boolean
}[] {
  const out: {
    kind: 'text' | 'audio'
    value: string
    path?: string
    name?: string
    supported?: boolean
  }[] = []
  let cursor = 0
  for (;;) {
    FILE_HANDLE.lastIndex = 0
    const rest = text.slice(cursor)
    const match = FILE_HANDLE.exec(rest)
    if (!match) break
    const start = cursor + match.index
    const end = start + match[0].length
    const ext = path.extname(match[4].slice(1, -1)).toLowerCase()
    if (start > cursor) out.push({ kind: 'text', value: text.slice(cursor, start) })
    if (AUDIO_KNOWN.has(ext)) {
      let name = 'audio'
      let file = ''
      try {
        name = JSON.parse(match[1])
        file = JSON.parse(match[4])
      } catch {
        /* хэндл с экранированием — оставляем как текст */
      }
      if (file) out.push({ kind: 'audio', value: text.slice(start, end), path: file, name, supported: Boolean(AUDIO_EXTENSIONS[ext]) })
      else out.push({ kind: 'text', value: text.slice(start, end) })
    } else {
      out.push({ kind: 'text', value: text.slice(start, end) })
    }
    cursor = end
  }
  if (cursor < text.length) out.push({ kind: 'text', value: text.slice(cursor) })
  return out.length ? out : [{ kind: 'text', value: text }]
}

/** Base64 из байтов без лишних копий строк. */
function toBase64(data: Uint8Array): string {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64')
}

/* ------------------------------------------------------------------- модели */

interface ModelEntry {
  id: string
  name: string
  path: string
  relative: string
  size: number
  quant: string | null
  meta: GgufMeta | null
}

function modelIdFor(relative: string): string {
  const base = relative.replace(/\.gguf$/i, '')
  const slug = base
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
  return slug || 'model'
}

async function scanModels(dir: string): Promise<ModelEntry[]> {
  const found: ModelEntry[] = []
  const seen = new Map<string, number>()

  async function walk(current: string, depth: number): Promise<void> {
    let entries
    try {
      entries = await fs.readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        if (depth >= 3) continue
        if (entry.name === 'node_modules' || entry.name === '$Recycle.Bin' || entry.name === 'System Volume Information') continue
        await walk(full, depth + 1)
        continue
      }
      if (!/\.gguf$/i.test(entry.name)) continue
      // mmproj, MTP-головы, imatrix-калибровки и части сплитов — не модели:
      // тот же фильтр, что и в поиске HF, иначе в «Установленных» появляются
      // файлы, которые llama.cpp не запустит.
      if (isIgnorableGguf(entry.name)) continue
      const relative = path.relative(dir, full)
      let size = 0
      try {
        size = (await fs.stat(full)).size
      } catch {
        size = 0
      }
      const baseId = modelIdFor(relative)
      const count = (seen.get(baseId) ?? 0) + 1
      seen.set(baseId, count)
      found.push({
        id: count === 1 ? baseId : `${baseId}-${count}`,
        name: entry.name.replace(/\.gguf$/i, ''),
        path: full,
        relative,
        size,
        quant: quantOf(entry.name),
        meta: null,
      })
    }
  }

  await walk(dir, 0)
  found.sort((a, b) => a.name.localeCompare(b.name))
  return found
}

/* ------------------------------------------------- безопасное удаление */

/**
 * Лежит ли путь внутри каталога.
 *
 * Сравниваются нормализованные пути: `..`, абсолютные пути и сам каталог
 * (пустая относительная часть) считаются выходом наружу.
 */
function isPathInside(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  if (!relative) return false
  if (path.isAbsolute(relative)) return false
  return relative !== '..' && !relative.startsWith(`..${path.sep}`)
}

interface SafeModelPath {
  /** Реальный путь файла: после разрешения символических ссылок. */
  file: string
  /** Реальный каталог моделей — относительно него чистим пустые подпапки. */
  root: string
}

/**
 * Проверяет, что удаляемый файл действительно лежит внутри `modelsDir`.
 *
 * Защита от path traversal в два шага: сначала нормализация (`..`, абсолютные
 * пути, сам каталог), затем `realpath` — символическая ссылка внутри каталога
 * моделей не должна вывести за его пределы. Удаляются только `.gguf`.
 */
async function resolveModelFile(modelsDir: string, candidate: string): Promise<SafeModelPath | null> {
  if (!candidate) return null
  if (!/\.gguf$/i.test(candidate)) return null
  const root = path.resolve(modelsDir)
  const resolved = path.resolve(candidate)
  if (!isPathInside(root, resolved)) return null
  try {
    const realRoot = await fs.realpath(root)
    const realFile = await fs.realpath(resolved)
    if (!isPathInside(realRoot, realFile)) return null
    return { file: realFile, root: realRoot }
  } catch {
    return null
  }
}

/**
 * Удаляет пустые подпапки вверх до `modelsDir`, не трогая сам `modelsDir`.
 *
 * Модель может лежать во вложенной папке (`unsloth-UD-Q4_K_XL-V2\imatrix.gguf`):
 * после удаления единственного файла пустая папка остаётся мусором. Сам
 * каталог моделей не удаляется никогда — цикл останавливается перед ним.
 */
async function pruneEmptyDirs(start: string, root: string): Promise<string | null> {
  let current = start
  let removed: string | null = null
  while (isPathInside(root, current)) {
    let entries: string[]
    try {
      entries = await fs.readdir(current)
    } catch {
      return removed
    }
    if (entries.length) return removed
    try {
      await fs.rmdir(current)
    } catch {
      return removed
    }
    removed = current
    current = path.dirname(current)
  }
  return removed
}

/* -------------------------------------------------------------- worker мост */

interface PendingHandler {
  onMessage: (message: AnyRec) => void
}

class WorkerBridge {
  private worker: Worker | null = null
  private sequence = 1
  private readonly pending = new Map<number, PendingHandler>()
  private disposed = false
  /** Каталог CUDA, который воркер должен поставить в начало своего PATH. */
  cudaRuntimeDir = ''

  private ensure(): Worker {
    if (this.disposed) throw new Error('воркер локальных моделей уже остановлен')
    if (this.worker) return this.worker
    const worker = new Worker(WORKER_FILE, { workerData: { engineDir: path.join(pickBaseDir(), 'engine') } })
    worker.on('message', (message: AnyRec) => {
      const handler = this.pending.get(Number(message?.id))
      handler?.onMessage(message)
    })
    worker.on('error', (error: Error) => {
      this.failAll(error)
    })
    worker.on('exit', (code: number) => {
      if (this.worker === worker) this.worker = null
      this.failAll(new Error(`воркер локальных моделей завершился (код ${code})`))
    })
    worker.unref()
    this.worker = worker
    return worker
  }

  private failAll(error: Error): void {
    const handlers = [...this.pending.values()]
    this.pending.clear()
    for (const handler of handlers) handler.onMessage({ event: 'error', message: error.message })
  }

  private call<T>(payload: AnyRec, resolveEvent: string): Promise<T> {
    const worker = this.ensure()
    const id = this.sequence++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        onMessage: (message: AnyRec) => {
          if (message.event === resolveEvent) {
            this.pending.delete(id)
            resolve(message.value as T)
            return
          }
          if (message.event === 'error') {
            this.pending.delete(id)
            reject(new Error(String(message.message ?? 'неизвестная ошибка воркера')))
          }
        },
      })
      worker.postMessage({ id, cudaRuntimeDir: this.cudaRuntimeDir, ...payload })
    })
  }

  probe<T>(mode: ComputeMode = 'auto'): Promise<T> {
    return this.call<T>({ op: 'probe', mode }, 'probe-result')
  }

  /**
   * Предзагрузка модели в воркере: подтверждает, что Vision/Audio реально
   * поднялись. Долгий вызов (загрузка весов и проектора), поэтому только по
   * явному действию пользователя.
   */
  async load(spec: AnyRec): Promise<AnyRec> {
    return await this.call<AnyRec>({ op: 'load', spec }, 'done')
  }

  /** Разбор файла проектора: заголовок GGUF, модальности, размер. */
  async projector(path: string): Promise<AnyRec | null> {
    if (!this.worker) return null
    try {
      return await this.call<AnyRec>({ op: 'mmproj', path }, 'done')
    } catch {
      return null
    }
  }

  /**
   * Состояние запущенного `llama-server`. Короткий таймаут: `/state`
   * опрашивается панелью, и ожидание ответа не должно её подвешивать.
   */
  async serverStatus(): Promise<AnyRec> {
    if (!this.worker) return { running: false }
    const timeout = new Promise<AnyRec>((resolve) => {
      const timer = setTimeout(() => resolve({ running: false, timeout: true }), MEMORY_TIMEOUT_MS)
      timer.unref?.()
    })
    try {
      return await Promise.race([this.call<AnyRec>({ op: 'server-status' }, 'done'), timeout])
    } catch {
      return { running: false }
    }
  }

  /** Останавливает `llama-server`, освобождая VRAM процесса. */
  async serverStop(): Promise<AnyRec> {
    if (!this.worker) return { ok: true }
    try {
      return await this.call<AnyRec>({ op: 'server-stop' }, 'done')
    } catch {
      return { ok: false }
    }
  }

  /**
   * Выгружает модель из воркера, освобождая RAM/VRAM и файловый дескриптор.
   *
   * Нужно перед удалением `.gguf`: на Windows открытый llama.cpp файл нельзя
   * удалить, а держать в памяти уже удалённую модель бессмысленно.
   * `modelPath` ограничивает выгрузку одной моделью — остальные не трогаются.
   *
   * Ожидание ограничено: если идёт длинная генерация, воркер выполнит unload
   * только после неё, а удаление всё равно попробует освободить файл и честно
   * сообщит об ошибке блокировки.
   */
  async unload(modelPath?: string): Promise<AnyRec> {
    if (!this.worker) return { unloaded: false, skipped: true }
    const timeout = new Promise<AnyRec>((resolve) => {
      const timer = setTimeout(() => resolve({ unloaded: false, timeout: true }), UNLOAD_TIMEOUT_MS)
      timer.unref?.()
    })
    try {
      return await Promise.race([this.call<AnyRec>({ op: 'unload', modelPath }, 'done'), timeout])
    } catch {
      return { unloaded: false }
    }
  }

  /**
   * Живой снимок VRAM/RAM и загруженной модели.
   *
   * Воркера нет — значит и модели в памяти нет: возвращаем нули без запуска
   * потока. Таймаут короткий: счётчики нужны панели настроек, а не генерации,
   * и ожидание инициализации CUDA не должно подвешивать `/state`.
   */
  async memory(mode: ComputeMode = 'auto'): Promise<AnyRec> {
    const empty = {
      loaded: false,
      modelPath: null,
      modelId: null,
      modelName: null,
      backend: null,
      contextSize: null,
      modelVramBytes: 0,
      modelRamBytes: 0,
      vramTotalBytes: 0,
      vramFreeBytes: 0,
      vramUsedBytes: 0,
      ramTotalBytes: 0,
      ramFreeBytes: 0,
    }
    if (!this.worker) return empty
    const timeout = new Promise<AnyRec>((resolve) => {
      const timer = setTimeout(() => resolve(empty), MEMORY_TIMEOUT_MS)
      timer.unref?.()
    })
    try {
      return { ...empty, ...(await Promise.race([this.call<AnyRec>({ op: 'memory', mode }, 'done'), timeout])) }
    } catch {
      return empty
    }
  }

  /** Сбрасывает кэш `getLlama` в воркере: нужен после смены каталога CUDA. */
  async reset(): Promise<void> {
    if (!this.worker) return
    try {
      await this.call<void>({ op: 'reset' }, 'done')
    } catch {
      /* воркер уже перезапускается сам */
    }
  }

  async *generate(payload: AnyRec, signal?: AbortSignal): AsyncGenerator<AnyRec> {
    const worker = this.ensure()
    const id = this.sequence++
    const queue: AnyRec[] = []
    let done = false
    let aborted = false
    let failure: Error | null = null
    let waiter: (() => void) | null = null

    const wake = (): void => {
      const resume = waiter
      waiter = null
      resume?.()
    }
    const cancel = (): void => {
      try {
        worker.postMessage({ id: this.sequence++, op: 'cancel', targetId: id })
      } catch {
        /* worker already gone */
      }
      wake()
    }

    signal?.addEventListener('abort', cancel, { once: true })
    this.pending.set(id, {
      onMessage: (message: AnyRec) => {
        switch (message.event) {
          case 'chunk':
            queue.push(message.chunk as AnyRec)
            break
          case 'done':
            done = true
            this.pending.delete(id)
            break
          case 'aborted':
            aborted = true
            done = true
            this.pending.delete(id)
            break
          case 'error':
            failure = new Error(String(message.message ?? 'ошибка локальной генерации'))
            done = true
            this.pending.delete(id)
            break
          default:
            return
        }
        wake()
      },
    })

    try {
      worker.postMessage({ id, cudaRuntimeDir: this.cudaRuntimeDir, ...payload })
      for (;;) {
        const next = queue.shift()
        if (next) {
          yield next
          continue
        }
        if (failure) throw failure
        if (aborted || signal?.aborted) throw new Error('локальная генерация прервана')
        if (done) return
        await new Promise<void>((resolve) => {
          waiter = resolve
        })
      }
    } finally {
      signal?.removeEventListener('abort', cancel)
      this.pending.delete(id)
    }
  }

  dispose(): void {
    this.disposed = true
    const worker = this.worker
    this.worker = null
    this.pending.clear()
    void worker?.terminate()
  }
}

/* ------------------------------------------------------------------- адаптер */

/**
 * Резерв, который встроенный `@deepseek-ai/dsh-compaction-basic` вычитает из
 * `contextWindow` перед автокомпакцией.
 *
 * Компакция считает доступное окно как `contextWindow - headroomTokens` и
 * падает с `MODEL_SWITCH_COMPACTION_FAILED`, если окно меньше резерва. У
 * локальной модели реальное окно 8–64K токенов, поэтому «честное» значение
 * заведомо меньше 65536, и переключение модели в открытом чате ломалось.
 * Компенсируем окно в `resolveModel()`, а в воркер по-прежнему отправляем
 * настоящий `contextSize`.
 */
const COMPACTION_HEADROOM_TOKENS = 65536

/**
 * Бюджет контекста для чата: реальное окно воркера, безопасный лимит ответа и
 * компенсированное окно для DSH.
 *
 * `contextWindow` отдаётся увеличенным на резерв компакции, чтобы после его
 * вычитания осталось `floor(realCtx * 0.8)` под историю и `safeMaxTokens` под
 * ответ. `realCtx` остаётся физическим окном: его использует `stream()`, и
 * лимит ответа никогда не превышает реальный контекст модели.
 */
function contextBudget(
  settings: Settings,
  effectiveContext?: number,
): {
  realCtx: number
  safeMaxTokens: number
  contextWindow: number
} {
  // Авто-режим может урезать контекст под доступную VRAM: DSH обязан видеть
  // то же окно, что реально получит движок, иначе компакция промахнётся.
  const realCtx = Math.max(2048, Math.round(effectiveContext ?? settings.contextSize))
  const safeMaxTokens = Math.min(
    Math.max(512, settings.maxTokens),
    Math.max(512, Math.floor(realCtx * 0.25)),
  )
  return {
    realCtx,
    safeMaxTokens,
    contextWindow: Math.max(realCtx, Math.floor(realCtx * 0.8) + safeMaxTokens + COMPACTION_HEADROOM_TOKENS),
  }
}

class LocalNodeLlmAdapter extends LlmAdapter {
  constructor(private readonly plugin: LocalNodeLlm) {
    super()
  }

  override providerInfo(provider: string): any {
    return {
      id: provider,
      name: PROVIDER_TITLES[this.plugin.lang()],
      description: 'Модели .gguf, исполняемые локально в worker_thread через node-llama-cpp.',
    }
  }

  override async listModels(provider: string): Promise<LlmModelInfo[]> {
    const models = await this.plugin.listModels()
    const lang = this.plugin.lang()
    return models.map((model) => ({
      provider,
      id: model.id,
      name: model.name,
      description: `${model.relative} · ${formatSize(model.size, lang)}${model.quant ? ` · ${model.quant}` : ''}`,
    }))
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo | undefined> {
    const models = await this.plugin.listModels()
    const found = models.find((entry) => entry.id === model)
    if (!found) return undefined
    // Окно отдаём компенсированным: компакция DSH вычтет свой фиксированный
    // headroom, и без компенсации переключение модели в открытом чате падало с
    // MODEL_SWITCH_COMPACTION_FAILED. Реальный контекст воркера не меняется.
    const resources = await this.plugin.resourcesFor(found)
    const budget = contextBudget(this.plugin.settings, Number(resources.contextSize))
    // Модальности объявляются только когда проектор совместим и движок
    // установлен. Иначе DSH прислал бы изображения адаптеру, который не может
    // их отдать модели, и пользователь получил бы ошибку вместо ответа.
    const [selection, engine] = await Promise.all([
      this.plugin.mmprojSelection(found),
      this.plugin.engineState(),
    ])
    const ready = this.plugin.multimodalReady(selection, engine)
    const inputModalities: string[] = ['text']
    if (ready && selection.vision) inputModalities.push('image')
    return {
      provider,
      id: found.id,
      name: found.name,
      description: found.relative,
      context: { contextWindow: budget.contextWindow },
      defaultMaxTokens: budget.safeMaxTokens,
      inputModalities,
      reasoning: {
        efforts: [
          { id: 'off', name: 'Off' },
          { id: 'low', name: 'Low' },
          { id: 'medium', name: 'Medium' },
          { id: 'high', name: 'High' },
        ],
        defaultEffort: 'off',
      },
    }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // Запуск модели из чата тоже требует принятого дисклеймера: UI-модалка
    // живёт в настройках, а чат может обратиться к провайдеру напрямую.
    if (!this.plugin.disclaimerAccepted()) {
      throw new Error(DISCLAIMER_GATE_TEXT[this.plugin.lang()])
    }
    const models = await this.plugin.listModels()
    const found = models.find((entry) => entry.id === options.model)
    if (!found) {
      throw new Error(
        `Модель "${options.model}" не найдена в ${this.plugin.settings.modelsDir}. Обновите список в настройках плагина.`,
      )
    }

    const settings = this.plugin.settings
    const [selection, engine] = await Promise.all([
      this.plugin.mmprojSelection(found),
      this.plugin.engineState(),
    ])
    const multimodal = this.plugin.multimodalReady(selection, engine)
    const spec = await this.plugin.specFor(found)
    const budget = contextBudget(settings, Number(spec.contextSize))
    // Ответ не может быть длиннее реального окна: компенсация нужна только
    // DSH-компакции, воркер должен получить физический лимит.
    const requestedMaxTokens = options.maxTokens ?? settings.maxTokens
    const maxTokens = Math.min(Math.max(1, requestedMaxTokens), budget.realCtx)

    // Сообщения собираются блоками: порядок текста и вложений сохраняется, а
    // изображения/аудио уходят нативными частями, а не текстовыми заглушками.
    this.plugin.pendingAudioSeconds = 0
    const messages: { role: string; parts: MediaPart[] }[] = []
    for (const raw of options.messages) {
      const built = await this.plugin.messageParts(raw, {
        vision: multimodal && selection.vision,
        audio: multimodal && selection.audio,
        signal: options.signal,
      })
      if (!built.parts.length) continue
      messages.push({ role: built.role, parts: built.parts })
    }

    // Оценка контекста: системный промпт и история считаются грубо
    // (символы/4), медиа — по реальным параметрам проектора. Точные числа
    // приходят из usage после ответа.
    let images = 0
    let currentText = 0
    let historyText = 0
    for (const [index, message] of messages.entries()) {
      const isLast = index === messages.length - 1
      for (const part of message.parts) {
        if (part.type === 'image') images += 1
        else if (part.type === 'text') {
          const tokens = Math.ceil((part.text?.length ?? 0) / 4)
          if (isLast) currentText += tokens
          else historyText += tokens
        }
      }
    }
    const audioSeconds = this.plugin.pendingAudioSeconds
    const systemText = this.plugin.systemPrompt(options.system)
    this.plugin.noteRequest({
      systemTokens: Math.ceil(systemText.length / 4),
      historyTokens: historyText,
      currentTokens: currentText,
      visualTokens: images
        ? visualTokensFor(selection.info?.meta ?? null, 1024, 1024, images)
        : 0,
      audioTokens: audioSeconds ? audioTokensFor(audioSeconds) : 0,
      images,
      audioSeconds,
    })

    const payload = {
      op: 'generate',
      spec,
      request: {
        system: systemText,
        messages,
        temperature: options.temperature ?? settings.temperature,
        maxTokens,
        repeatPenalty: settings.repeatPenalty,
        stop: Array.isArray(options.stop) ? [...options.stop] : undefined,
        reasoning: options.reasoningEffort,
        tools: Array.isArray(options.tools)
          ? options.tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            }))
          : undefined,
      },
    }

    for await (const chunk of this.plugin.bridge.generate(payload, options.signal)) {
      yield chunk as StreamChunk
    }
  }
}

/* -------------------------------------------------------------------- плагин */

interface DownloadFile {
  name: string
  url: string
  size: number
  received: number
}

interface DownloadJob {
  id: string
  label: string
  file: string
  repo?: string
  quant?: string
  /** `mmproj` — скачивается мультимодальный проектор, а не веса модели. */
  kind?: 'model' | 'mmproj'
  files: DownloadFile[]
  received: number
  total: number
  status: 'running' | 'done' | 'error' | 'cancelled'
  error?: string
  startedAt: number
}

/** Задача установки CUDA Runtime: прогресс виден в карточке настроек. */
interface CudaJob {  id: string
  status: 'running' | 'done' | 'error' | 'cancelled'
  stage: 'space' | 'resolve' | 'download' | 'extract' | 'apply' | 'detect' | 'done'
  targetDir: string
  /** Какой набор DLL ставится: CUDA 13, CUDA 12 или оба. */
  dllSet?: CudaDllSet
  file: string
  received: number
  total: number
  startedAt: number
  finishedAt?: number
  error?: string
}

/** Задача установки движка `llama-server` (мультимодальность). */
interface EngineJob {
  id: string
  status: 'running' | 'done' | 'error' | 'cancelled'
  stage: 'resolve' | 'download' | 'extract' | 'done'
  file: string
  received: number
  total: number
  startedAt: number
  finishedAt?: number
  variant?: string
  error?: string
}

/* ------------------------------------------------------------------- hugging face */

/* Поиск, фильтры и разбор параметров живут в `hf.ts`: модуль не зависит от DSH
 * и проверяется тестами напрямую против API. Здесь — только кэш и связка с
 * каталогом `.gguf`-файлов репозитория. */

/* ------------------------------------------------------------ CUDA runtime */

/**
 * Встроенный установщик CUDA Runtime для Windows x64.
 *
 * Нужен, когда `nvidia-smi` видит карту, а `node-llama-cpp` не может поднять
 * CUDA-бэкенд: не хватает `cudart64_*` и `cublas*64_*`. Вместо pip, cmake и
 * Visual Studio берём готовые wheel с PyPI (это обычные ZIP) и достаём из них
 * ровно три DLL на набор через System.IO.Compression из PowerShell.
 *
 * Наборов два: CUDA 13 (`cudart64_13` — основной быстрый движок под RTX 50xx
 * и новые драйверы) и CUDA 12 (`cudart64_12` — совместимость и fallback).
 */
const CUDA_DLLS_13 = ['cudart64_13.dll', 'cublas64_13.dll', 'cublasLt64_13.dll']
const CUDA_DLLS_12 = ['cudart64_12.dll', 'cublas64_12.dll', 'cublasLt64_12.dll']
/** Все известные DLL: по ним сканируются папки и считается статус. */
const CUDA_DLLS = [...CUDA_DLLS_12, ...CUDA_DLLS_13]

/** Пакеты PyPI набора CUDA 13 и что именно нужно из каждого wheel. */
const CUDA_WHEELS_13: { pkg: string; dlls: string[] }[] = [
  { pkg: 'nvidia-cuda-runtime', dlls: ['cudart64_13.dll'] },
  { pkg: 'nvidia-cublas', dlls: ['cublas64_13.dll', 'cublasLt64_13.dll'] },
]

/** Пакеты PyPI набора CUDA 12 (`-cu12`) и что именно нужно из каждого wheel. */
const CUDA_WHEELS_12: { pkg: string; dlls: string[] }[] = [
  { pkg: 'nvidia-cuda-runtime-cu12', dlls: ['cudart64_12.dll'] },
  { pkg: 'nvidia-cublas-cu12', dlls: ['cublas64_12.dll', 'cublasLt64_12.dll'] },
]

/** DLL выбранного набора: три штуки, а для `both` — все шесть. */
function cudaDllsFor(set: CudaDllSet): string[] {
  if (set === 'cuda13') return CUDA_DLLS_13
  if (set === 'both') return CUDA_DLLS
  return CUDA_DLLS_12
}

/** Wheel-пакеты выбранного набора: два пакета, а для `both` — четыре. */
function cudaWheelsFor(set: CudaDllSet): { pkg: string; dlls: string[] }[] {
  if (set === 'cuda13') return CUDA_WHEELS_13
  if (set === 'both') return [...CUDA_WHEELS_13, ...CUDA_WHEELS_12]
  return CUDA_WHEELS_12
}

/** Минимум для скачивания двух wheel и распаковки: 1.6 ГБ (1600 МБ) на набор. */
const CUDA_MIN_FREE_BYTES = 1600 * 1024 * 1024
/** На системном диске ниже 3 ГБ установку не блокируем, но предупреждаем. */
const CUDA_SYSTEM_DRIVE_FREE_BYTES = 3 * 1024 ** 3
/** Ориентир для подписи кнопки: после удаления wheel остаётся ~770 МБ на набор. */
const CUDA_DOWNLOAD_BYTES = 770 * 1024 * 1024

/** Сколько места нужно под выбранный набор: ~1.6 ГБ, а для обоих — ~3.2 ГБ. */
function cudaRequiredBytes(set: CudaDllSet): number {
  return set === 'both' ? CUDA_MIN_FREE_BYTES * 2 : CUDA_MIN_FREE_BYTES
}

/** Ориентир веса загрузки для подписи кнопки: ~770 МБ на набор. */
function cudaDownloadBytes(set: CudaDllSet): number {
  return set === 'both' ? CUDA_DOWNLOAD_BYTES * 2 : CUDA_DOWNLOAD_BYTES
}

interface CudaDllState {
  name: string
  present: boolean
  size: number
}

/** Сводка по одному набору: сколько DLL на месте из трёх. */
interface CudaSetState {
  present: number
  total: number
  complete: boolean
  missing: string[]
}

function cudaSetState(dir: string, set: CudaDllSet): CudaSetState {
  const dlls = cudaDllState(dir, cudaDllsFor(set))
  const present = dlls.filter((entry) => entry.present)
  return {
    present: present.length,
    total: dlls.length,
    complete: present.length === dlls.length,
    missing: dlls.filter((entry) => !entry.present).map((entry) => entry.name),
  }
}

/**
 * Состояние DLL в каталоге. По умолчанию проверяются все известные имена
 * (CUDA 12 + CUDA 13), а конкретный набор передаётся явно из `cudaSetState`.
 */
function cudaDllState(dir: string, names: string[] = CUDA_DLLS): CudaDllState[] {
  return names.map((name) => {
    let size = 0
    try {
      size = statSync(path.join(dir, name)).size
    } catch {
      size = 0
    }
    return { name, present: size > 0, size }
  })
}

/**
 * Свободное место на диске, где лежит (или будет лежать) каталог.
 *
 * `statfsSync` требует существующий путь, поэтому поднимаемся к ближайшему
 * существующему предку: пользователь ещё не создал папку установки.
 */
function freeBytesAt(target: string): number {
  let current = path.resolve(target || '.')
  for (let depth = 0; depth < 12; depth += 1) {
    try {
      const stat = statfsSync(current)
      const available = Number(stat.bavail)
      const blockSize = Number(stat.bsize)
      if (Number.isFinite(available) && Number.isFinite(blockSize)) return Math.max(0, available * blockSize)
    } catch {
      /* поднимаемся выше */
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return 0
}

/** Дописывает каталог CUDA в начало process.env.PATH (без дубликатов). */
function applyCudaPath(dir: string): void {
  const cleaned = String(dir ?? '').trim()
  if (!cleaned || !existsSync(cleaned)) {
    process.env.PATH = BASE_PATH
    return
  }
  const resolved = path.resolve(cleaned).toLowerCase()
  const rest = BASE_PATH.split(path.delimiter).filter(
    (part) => part && path.resolve(part).toLowerCase() !== resolved,
  )
  process.env.PATH = [cleaned, ...rest].join(path.delimiter)
}

/** Сравнение версий PyPI вида `12.9.3.13` без внешних зависимостей. */
function compareVersions(left: string, right: string): number {
  const a = left.split(/[.\-+]/).map((part) => Number(part))
  const b = right.split(/[.\-+]/).map((part) => Number(part))
  const size = Math.max(a.length, b.length)
  for (let index = 0; index < size; index += 1) {
    const x = Number.isFinite(a[index]) ? a[index] : 0
    const y = Number.isFinite(b[index]) ? b[index] : 0
    if (x !== y) return x - y
  }
  return 0
}

/** Первый win_amd64 wheel из списка файлов релиза. */
function winAmd64Wheel(entries: AnyRec[]): AnyRec | null {
  const list = Array.isArray(entries) ? entries : []
  return (
    list.find(
      (entry) => entry?.packagetype === 'bdist_wheel' && /win_amd64/i.test(String(entry?.filename ?? '')),
    ) ?? null
  )
}

/** Файлы последнего релиза PyPI: ищем win_amd64 wheel. */
async function pypiWheel(pkg: string): Promise<{ name: string; url: string; size: number }> {
  const response = await fetch(`https://pypi.org/pypi/${pkg}/json`, {
    headers: { 'user-agent': 'dsh-local-node-llm/0.1.0', accept: 'application/json' },
    signal: AbortSignal.timeout(30000),
  })
  if (!response.ok) throw new Error(`PyPI ${pkg}: HTTP ${response.status} ${response.statusText}`)
  const payload = (await response.json()) as AnyRec

  let wheel = winAmd64Wheel(payload?.urls)
  if (!wheel) {
    // У свежих релизов `nvidia-cublas-cu12` публикуются только Linux-wheel,
    // поэтому идём по предыдущим версиям и берём самую новую с win_amd64.
    const releases =
      payload?.releases && typeof payload.releases === 'object'
        ? (payload.releases as Record<string, AnyRec[]>)
        : {}
    const versions = Object.keys(releases).sort((left, right) => compareVersions(right, left))
    for (const version of versions) {
      const candidate = winAmd64Wheel(releases[version])
      if (candidate) {
        wheel = candidate
        break
      }
    }
  }

  if (!wheel || !wheel.url) throw new Error(`PyPI ${pkg}: нет wheel для win_amd64`)
  return {
    name: String(wheel.filename ?? `${pkg}-win_amd64.whl`),
    url: String(wheel.url),
    size: Number(wheel.size ?? 0) || 0,
  }
}

/**
 * Достаёт нужные DLL из wheel (ZIP) встроенным PowerShell-ом.
 *
 * `Add-Type -AssemblyName System.IO.Compression.FileSystem` есть в любой
 * Windows, поэтому ни pip, ни 7-Zip, ни npm-пакеты не нужны.
 */
async function extractCudaDlls(wheelPath: string, targetDir: string, names: string[]): Promise<string[]> {
  const script = path.join(path.dirname(wheelPath), `extract-${Date.now().toString(36)}.ps1`)
  const body = [
    'param([string]$Wheel,[string]$Target,[string]$Names)',
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    '$wanted = $Names -split ";"',
    '$zip = [System.IO.Compression.ZipFile]::OpenRead($Wheel)',
    'try {',
    '  foreach ($entry in $zip.Entries) {',
    '    $leaf = [System.IO.Path]::GetFileName($entry.FullName)',
    '    if ($wanted -contains $leaf) {',
    '      [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $Target $leaf), $true)',
    '      Write-Output $leaf',
    '    }',
    '  }',
    '} finally { $zip.Dispose() }',
  ].join('\r\n')
  await fs.writeFile(script, `${body}\r\n`, 'utf8')
  try {
    const result = await runCommand(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        script,
        '-Wheel',
        wheelPath,
        '-Target',
        targetDir,
        '-Names',
        names.join(';'),
      ],
      180000,
    )
    if (!result.ok) {
      throw new Error(`PowerShell не распаковал ${path.basename(wheelPath)}: ${result.stderr || result.stdout || 'ошибка'}`)
    }
    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  } finally {
    await fs.unlink(script).catch(() => {})
  }
}

/** Дописывает каталог в пользовательский PATH Windows (не в системный). */
async function addToUserPath(dir: string): Promise<{ ok: boolean; changed: boolean; error?: string }> {
  if (process.platform !== 'win32') return { ok: false, changed: false, error: 'только Windows' }
  const literal = dir.replace(/'/g, "''")
  const script = [
    `$dir = '${literal}'`,
    '$current = [Environment]::GetEnvironmentVariable("Path", "User")',
    'if ($null -eq $current) { $current = "" }',
    '$parts = @($current -split ";" | Where-Object { $_ -ne "" })',
    'if ($parts -contains $dir) { Write-Output "already" } else {',
    '  $next = (@($dir) + $parts) -join ";"',
    '  [Environment]::SetEnvironmentVariable("Path", $next, "User")',
    '  Write-Output "added"',
    '}',
  ].join('\r\n')
  const result = await runCommand(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    30000,
  )
  if (!result.ok) return { ok: false, changed: false, error: result.stderr || result.stdout || 'PowerShell' }
  return { ok: true, changed: result.stdout.trim() === 'added' }
}

/** Каталоги CUDA 12/13 из переменных окружения и установленного toolkit. */
function standardCudaDirs(): string[] {
  const dirs: string[] = []
  for (const [key, value] of Object.entries(process.env)) {
    if (!value) continue
    if (!/^CUDA_(PATH|HOME)$/i.test(key) && !/^CUDA_PATH_V1[23]/i.test(key)) continue
    dirs.push(value)
    dirs.push(path.join(value, 'bin'))
  }
  const roots = [
    'C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA',
    'C:\\Program Files (x86)\\NVIDIA GPU Computing Toolkit\\CUDA',
  ]
  for (const root of roots) {
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^v1[23]/i.test(entry.name)) continue
        dirs.push(path.join(root, entry.name, 'bin'))
      }
    } catch {
      /* toolkit не установлен */
    }
  }
  return dirs
}

/** `torch/lib` из установленного Python: там тоже лежат CUDA DLL. */
async function pythonTorchLibs(): Promise<string[]> {
  const script =
    'import os,sys\ntry:\n import torch\n print(os.path.join(os.path.dirname(torch.__file__), "lib"))\nexcept Exception:\n pass'
  const commands = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python']
  const found: string[] = []
  for (const command of commands) {
    const args = command === 'py' ? ['-3', '-c', script] : ['-c', script]
    const result = await runCommand(command, args, 9000)
    if (!result.ok) continue
    for (const line of result.stdout.split(/\r?\n/)) {
      const candidate = line.trim()
      if (candidate && existsSync(candidate) && !found.includes(candidate)) found.push(candidate)
    }
    if (found.length) break
  }
  return found
}

/* ------------------------------------------------------------------- плагин */

class LocalNodeLlm {
  readonly bridge = new WorkerBridge()
  settings: Settings
  hardware: AnyRec | null = null
  detectedPreset: PresetId | null = null
  /** Перерегистрация маршрутов адаптера: назначается в `apply()`. */
  refreshAdapter: (() => void) | null = null
  /** Локаль интерфейса, которую сообщил открытый клиент (для режима «Авто»). */
  private clientLang: Lang | null = null

  private readonly downloads = new Map<string, DownloadJob>()
  private readonly downloadAborts = new Map<string, AbortController>()
  private cache: { at: number; models: ModelEntry[] } | null = null
  private readonly metaCache = new Map<string, { at: number; meta: GgufMeta | null }>()
  private readonly hfCache = new Map<string, { at: number; value: HfRepo[] }>()
  /** Решения по проекторам кэшируются: `/state` опрашивается каждые 3 секунды. */
  private readonly mmprojCache = new Map<string, { at: number; value: AnyRec }>()
  /**
   * Состав последнего запроса в токенах: системный промпт, история, текущий
   * текст, медиа. Нужен, чтобы расчёт контекста показывал реальные цифры, а не
   * только «сколько влезет в KV-кеш».
   */
  lastRequest = {
    systemTokens: 0,
    historyTokens: 0,
    currentTokens: 0,
    visualTokens: 0,
    audioTokens: 0,
    images: 0,
    audioSeconds: 0,
    at: 0,
  }

  constructor(private readonly ctx: AnyRec, settings: Settings) {
    this.settings = settings
  }

  /* ---- окружение ---- */

  applyEnvironment(): void {
    const cacheDir = this.settings.cacheDir
    process.env.HF_HOME = path.join(cacheDir, 'huggingface')
    process.env.HUGGINGFACE_HUB_CACHE = path.join(cacheDir, 'huggingface', 'hub')
    process.env.HF_HUB_CACHE = path.join(cacheDir, 'huggingface', 'hub')
    process.env.TRANSFORMERS_CACHE = path.join(cacheDir, 'huggingface', 'hub')
    process.env.LLAMA_CPP_CACHE_DIR = path.join(cacheDir, 'llama-cpp')
    // CUDA 12 DLL ищутся загрузчиком Windows по PATH: каталог обязан быть
    // первым, иначе рядом лежащая старая версия выиграет у только что
    // установленной.
    applyCudaPath(this.settings.cudaRuntimeDir)
    this.bridge.cudaRuntimeDir = this.settings.cudaRuntimeDir
  }

  async prepareDirectories(): Promise<void> {
    await fs.mkdir(this.settings.modelsDir, { recursive: true }).catch(() => {})
    await fs.mkdir(this.settings.cacheDir, { recursive: true }).catch(() => {})
    await fs.mkdir(STATE_DIR, { recursive: true }).catch(() => {})
    await fs.mkdir(this.settings.cudaRuntimeDir, { recursive: true }).catch(() => {})
  }

  systemPrompt(system: unknown): string {
    const parts: string[] = []
    const base = contentText(system).trim()
    if (base) parts.push(base)
    if (this.settings.langLock) parts.push(LANG_LOCK_HINT)
    if (this.settings.pythonHint) parts.push(PYTHON_HINT)
    return parts.join('\n\n')
  }

  /* ---- модели ---- */

  async listModels(): Promise<ModelEntry[]> {
    const now = Date.now()
    if (this.cache && now - this.cache.at < 2000) return this.cache.models
    const models = await scanModels(this.settings.modelsDir)
    this.cache = { at: now, models }
    return models
  }

  async rescan(): Promise<ModelEntry[]> {
    this.cache = null
    return await this.listModels()
  }

  /* ---- удаление модели ---- */

  /**
   * Удаляет `.gguf` из каталога моделей.
   *
   * Порядок важен: сначала выгружаем модель из воркера (иначе Windows держит
   * файл открытым, а VRAM остаётся занятой), затем удаляем файл, чистим
   * опустевшую подпапку, сбрасываем выбор и публикуем свежий каталог.
   *
   * Путь никогда не берётся из запроса напрямую: файл ищется среди уже
   * просканированных моделей, а `resolveModelFile` дополнительно проверяет,
   * что он лежит внутри `modelsDir` (защита от path traversal).
   */
  /**
   * Выгрузка модели из памяти по кнопке в настройках.
   *
   * Воркер освобождает чат, контекст, KV-кеш и файловый дескриптор. В ответе
   * отдаём свежее состояние: панель сразу показывает, что VRAM свободна, и
   * следующая генерация загрузит модель заново.
   */
  async unloadNow(): Promise<AnyRec> {
    const unloaded = await this.bridge.unload()
    return {
      ok: true,
      unloaded: Boolean(unloaded?.unloaded),
      skipped: Boolean(unloaded?.skipped),
      timeout: Boolean(unloaded?.timeout),
      state: await this.state(),
    }
  }

  async deleteModel(payload: AnyRec): Promise<AnyRec> {
    const modelsDir = this.settings.modelsDir
    const models = await this.listModels()
    const wantedId = typeof payload.id === 'string' ? payload.id.trim() : ''
    const wantedFile = typeof payload.file === 'string' ? payload.file.trim() : ''
    const normalized = (value: string): string => value.replace(/\\/g, '/').toLowerCase()

    const entry =
      (wantedId ? models.find((model) => model.id === wantedId) : undefined) ??
      (wantedFile ? models.find((model) => normalized(model.relative) === normalized(wantedFile)) : undefined) ??
      (wantedFile
        ? models.find(
            (model) => model.name.toLowerCase() === path.basename(wantedFile).replace(/\.gguf$/i, '').toLowerCase(),
          )
        : undefined)

    if (!entry) {
      return { ok: false, error: `Модель не найдена в ${modelsDir}. Обновите список и повторите.` }
    }

    const safe = await resolveModelFile(modelsDir, entry.path)
    if (!safe) {
      return { ok: false, error: `Файл ${entry.relative} лежит вне каталога моделей и не может быть удалён.` }
    }

    const stat = await fs.stat(safe.file).catch(() => null)
    if (!stat || !stat.isFile()) {
      return { ok: false, error: `Файл модели не найден: ${entry.relative}` }
    }
    const freedBytes = stat.size || entry.size || 0

    // Файл, открытый llama.cpp, на Windows не удаляется: сначала dispose
    // модели и контекста, заодно освобождается VRAM.
    const unloaded = await this.bridge.unload(safe.file)

    try {
      await fs.unlink(safe.file)
    } catch (error) {
      return {
        ok: false,
        error: `Не удалось удалить ${entry.relative}: ${errorText(error)}`,
        unloaded: Boolean(unloaded?.unloaded),
      }
    }

    const removedDir = await pruneEmptyDirs(path.dirname(safe.file), safe.root)
    const remaining = await this.rescan()

    // Удалённая модель была выбрана для чата: переключаемся на первую
    // оставшуюся, иначе чат остался бы со ссылкой на несуществующий файл.
    const wasSelected =
      this.settings.selectedModel === entry.id ||
      normalized(this.settings.selectedModel) === normalized(entry.relative)
    if (wasSelected) {
      const next = sanitizeSettings({ ...this.settings, selectedModel: remaining[0]?.id ?? '' })
      this.settings = next
      await saveSettings(next)
    }

    // Каталог моделей и адаптер: список в чате и карточка должны совпасть.
    this.notifyModels()

    return {
      ok: true,
      id: entry.id,
      file: entry.relative,
      freedBytes,
      removedDir,
      unloaded: Boolean(unloaded?.unloaded),
      selectedModel: this.settings.selectedModel,
      state: await this.state(),
    }
  }

  notifyModels(): void {
    this.cache = null
    try {
      this.ctx.emit('llm/models-updated', PROVIDER)
    } catch {
      /* событие отсутствует в этой сборке */
    }
    this.notifyAdapters()
  }

  /**
   * Перерегистрирует маршруты адаптера. `providerInfo()` вызывается только при
   * регистрации, поэтому одного события мало: `replace()` заново читает
   * локализованное название и сам публикует `llm/adapters-updated`.
   */
  notifyAdapters(): void {
    try {
      if (this.refreshAdapter) {
        this.refreshAdapter()
        return
      }
    } catch {
      /* регистрация уже снята — падаем на обычное событие */
    }
    try {
      this.ctx.emit('llm/adapters-updated')
    } catch {
      /* событие отсутствует в этой сборке */
    }
  }

  /**
   * Язык для названия провайдера и единиц размера.
   *
   * Явный выбор в карточке важнее: он сохраняется в настройках. В режиме
   * «Авто» язык сообщает открытый клиент — он один знает активную локаль DSH.
   */
  lang(): Lang {
    const explicit = this.settings.uiLang
    if (explicit === 'ru' || explicit === 'en' || explicit === 'zh' || explicit === 'es') return explicit
    return this.clientLang ?? 'en'
  }

  /** Клиент сообщил активную локаль интерфейса: при смене обновляем адаптер. */
  setClientLang(value: unknown): Lang {
    // Локаль приходит тегом (`zh-CN`, `ru-RU`): смотрим основной подтег.
    const tag = String(value ?? '').toLowerCase()
    const next: Lang = tag.startsWith('ru') ? 'ru' : tag.startsWith('zh') ? 'zh' : tag.startsWith('es') ? 'es' : 'en'
    if (next !== this.clientLang) {
      this.clientLang = next
      this.notifyAdapters()
    }
    return this.lang()
  }

  /**
   * Принят ли Disclaimer / As-Is Waiver в актуальной редакции.
   *
   * Проверка идёт по версии, а не только по булеву флагу: если текст
   * обновился, пользователь должен подтвердить его заново.
   */
  disclaimerAccepted(): boolean {
    return this.settings.disclaimerAccepted && this.settings.disclaimerVersion >= DISCLAIMER_VERSION
  }

  /* ---- CUDA Runtime ---- */

  cudaJob: CudaJob | null = null
  private cudaAbort: AbortController | null = null

  /** Каталог по умолчанию: <cacheDir>/cuda-runtime на диске кеша (обычно не C:). */
  cudaPluginDir(): string {
    return path.join(this.settings.cacheDir, 'cuda-runtime')
  }

  cudaStatus(): AnyRec {
    const dir = this.settings.cudaRuntimeDir
    const set = this.settings.cudaDllSet
    // `dlls` — все известные имена (CUDA 12 + CUDA 13): по ним UI показывает,
    // чего не хватает. Сводка и готовность считаются по выбранному набору.
    const dlls = cudaDllState(dir)
    const state = cudaSetState(dir, set)
    const sets = {
      cuda13: cudaSetState(dir, 'cuda13'),
      cuda12: cudaSetState(dir, 'cuda12'),
    }
    const requiredBytes = cudaRequiredBytes(set)
    const freeBytes = freeBytesAt(dir)
    const systemDrive = isSystemDrive(dir)
    return {
      mode: this.settings.cudaTargetMode,
      dir,
      pluginDir: this.cudaPluginDir(),
      dllSet: set,
      dlls,
      sets,
      present: state.present,
      total: state.total,
      complete: state.complete,
      installed: state.complete && this.settings.cudaTargetMode === 'plugin',
      found: state.present > 0 && this.settings.cudaTargetMode === 'custom',
      missing: state.missing,
      freeBytes,
      requiredBytes,
      downloadBytes: cudaDownloadBytes(set),
      systemDrive,
      systemDriveTight: systemDrive && freeBytes < CUDA_SYSTEM_DRIVE_FREE_BYTES,
      systemDriveLimitBytes: CUDA_SYSTEM_DRIVE_FREE_BYTES,
      drive: driveRoot(dir),
      addToUserPath: this.settings.cudaAddToUserPath,
      gpuDetected: Boolean(this.hardware?.gpuDetected),
      engineCuda: String(this.hardware?.backend ?? '') === 'cuda',
      packageCuda: Boolean(this.hardware?.backendsCuda),
      engineBackend: this.hardware?.backend ?? null,
      pathFirst: (process.env.PATH ?? '').startsWith(dir),
      drives: existingDrives(),
      job: this.cudaJob,
    }
  }

  private cudaResolveTarget(mode: unknown, dir: unknown): { mode: CudaTargetMode; dir: string } {
    const target: CudaTargetMode = mode === 'custom' ? 'custom' : 'plugin'
    if (target === 'plugin') return { mode: target, dir: this.cudaPluginDir() }
    const raw = typeof dir === 'string' ? dir.trim() : ''
    return { mode: target, dir: raw ? path.resolve(raw) : this.settings.cudaRuntimeDir }
  }

  /** Проверка свободного места и запуск установки. Прогресс — в `cudaJob`. */
  cudaInstall(payload: AnyRec): AnyRec {
    if (this.cudaJob?.status === 'running') {
      return { ok: false, error: 'Установка CUDA уже идёт.', job: this.cudaJob }
    }
    const target = this.cudaResolveTarget(payload.mode, payload.dir)
    if (!target.dir) return { ok: false, error: 'Не указана папка установки CUDA Runtime.' }
    // Набор DLL выбирается в UI и приходит вместе с запросом; без него берём
    // сохранённый, чтобы старая форма продолжала работать.
    const set = normalizeCudaDllSet(payload.dllSet ?? this.settings.cudaDllSet)

    // 1.6 ГБ нужно на два wheel одного набора (для `both` — 3.2 ГБ); после
    // удаления архивов на диске остаётся ~770 МБ на набор — предупреждаем заранее.
    const requiredBytes = cudaRequiredBytes(set)
    const freeBytes = freeBytesAt(target.dir)
    if (freeBytes > 0 && freeBytes < requiredBytes) {
      return {
        ok: false,
        reason: 'no-space',
        freeBytes,
        requiredBytes,
        targetDir: target.dir,
        drive: driveRoot(target.dir),
        drives: existingDrives(),
      }
    }

    const job: CudaJob = {
      id: `cuda-${Date.now().toString(36)}`,
      status: 'running',
      stage: 'resolve',
      targetDir: target.dir,
      dllSet: set,
      file: '',
      received: 0,
      total: 0,
      startedAt: Date.now(),
    }
    this.cudaJob = job
    const addToUserPathWanted = Boolean(payload.addToUserPath)
    void this.runCudaInstall(job, target, addToUserPathWanted, set)

    return {
      ok: true,
      job,
      warn:
        isSystemDrive(target.dir) && freeBytes > 0 && freeBytes < CUDA_SYSTEM_DRIVE_FREE_BYTES
          ? 'system-drive'
          : null,
    }
  }

  private async runCudaInstall(
    job: CudaJob,
    target: { mode: CudaTargetMode; dir: string },
    addToUserPathWanted: boolean,
    set: CudaDllSet,
  ): Promise<void> {
    const controller = new AbortController()
    this.cudaAbort = controller
    const tempDir = path.join(target.dir, '.wheels')
    const wheels: { pkg: string; name: string; url: string; size: number; dlls: string[] }[] = []
    const wheelSpecs = cudaWheelsFor(set)

    const abortIfNeeded = (): void => {
      if (controller.signal.aborted) throw new Error('установка отменена')
    }

    try {
      await fs.mkdir(target.dir, { recursive: true })
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {})
      await fs.mkdir(tempDir, { recursive: true })

      job.stage = 'resolve'
      for (const entry of wheelSpecs) {
        abortIfNeeded()
        const wheel = await pypiWheel(entry.pkg)
        wheels.push({ pkg: entry.pkg, ...wheel, dlls: entry.dlls })
      }
      job.total = wheels.reduce((sum, wheel) => sum + wheel.size, 0)

      job.stage = 'download'
      for (const wheel of wheels) {
        abortIfNeeded()
        job.file = wheel.name
        const destination = path.join(tempDir, wheel.name)
        const partial = `${destination}.part`
        const response = await fetch(wheel.url, {
          redirect: 'follow',
          signal: controller.signal,
          headers: { 'user-agent': 'dsh-local-node-llm/0.1.0' },
        })
        if (!response.ok || !response.body) {
          throw new Error(`HTTP ${response.status} ${response.statusText} для ${wheel.name}`)
        }
        const headerTotal = Number(response.headers.get('content-length') ?? 0) || 0
        if (!wheel.size && headerTotal) {
          wheel.size = headerTotal
          job.total = wheels.reduce((sum, item) => sum + item.size, 0)
        }
        let received = 0
        const counter = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            received += chunk.length
            job.received += chunk.length
            done(null, chunk)
          },
        })
        await pipeline(Readable.fromWeb(response.body as any), counter, createWriteStream(partial))
        await fs.rename(partial, destination)
        wheel.size = received
      }

      job.stage = 'extract'
      for (const wheel of wheels) {
        abortIfNeeded()
        job.file = wheel.name
        await extractCudaDlls(path.join(tempDir, wheel.name), target.dir, wheel.dlls)
      }

      // Архивы сразу удаляем: на диске остаются только DLL набора (~770 МБ).
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {})

      // Проверяем именно выбранный набор: для `both` нужны все шесть DLL.
      const extracted = cudaSetState(target.dir, set)
      if (!extracted.complete) {
        throw new Error(`Не удалось извлечь DLL: ${extracted.missing.join(', ')}`)
      }

      job.stage = 'apply'
      const next = sanitizeSettings({
        ...this.settings,
        cudaTargetMode: target.mode,
        cudaRuntimeDir: target.dir,
        cudaDllSet: set,
        cudaAddToUserPath: addToUserPathWanted,
      })
      this.settings = next
      await saveSettings(next)
      await this.prepareDirectories()
      this.applyEnvironment()

      if (addToUserPathWanted && target.mode === 'custom') {
        const result = await addToUserPath(target.dir)
        if (!result.ok) {
          console.warn(`[local-node-llm] не удалось обновить User PATH: ${result.error ?? 'ошибка'}`)
        }
      }

      // Старый экземпляр getLlama держит DLL: без сброса кэша CUDA не подхватится.
      await this.bridge.reset()

      job.stage = 'detect'
      await this.detect().catch(() => undefined)

      job.status = 'done'
      job.stage = 'done'
      job.file = ''
      job.received = job.total
    } catch (error) {
      job.status = controller.signal.aborted ? 'cancelled' : 'error'
      job.error = errorText(error)
      job.stage = 'done'
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {})
    } finally {
      job.finishedAt = Date.now()
      this.cudaAbort = null
    }
  }

  cudaCancel(): AnyRec {
    const controller = this.cudaAbort
    if (!controller) return { ok: false, error: 'Установка CUDA не идёт.' }
    controller.abort()
    return { ok: true }
  }

  /** «Найти существующие DLL»: настроенный путь, стандартные места, torch/lib. */
  async cudaScan(payload: AnyRec): Promise<AnyRec> {
    const set = normalizeCudaDllSet(payload.dllSet ?? this.settings.cudaDllSet)
    const explicit =
      typeof payload.dir === 'string' && payload.dir.trim() ? path.resolve(payload.dir.trim()) : ''
    const seen = new Set<string>()
    const dirs: string[] = []
    const push = (value: string): void => {
      if (!value) return
      const resolved = path.resolve(value)
      const key = resolved.toLowerCase()
      if (seen.has(key)) return
      seen.add(key)
      dirs.push(resolved)
    }

    push(explicit)
    push(this.settings.cudaRuntimeDir)
    push(this.cudaPluginDir())
    for (const dir of standardCudaDirs()) push(dir)
    for (const dir of await pythonTorchLibs()) push(dir)

    const candidates: AnyRec[] = []
    for (const dir of dirs) {
      if (!existsSync(dir)) continue
      const dlls = cudaDllState(dir)
      const present = dlls.filter((entry) => entry.present).map((entry) => entry.name)
      if (!present.length) continue
      const selected = cudaSetState(dir, set)
      candidates.push({
        dir,
        present,
        // Полнота — по выбранному набору: папка только с CUDA 12 не должна
        // выглядеть готовой, если пользователь ставит CUDA 13.
        missing: selected.missing,
        complete: selected.complete,
        presentCount: selected.present,
        total: selected.total,
        sets: {
          cuda13: cudaSetState(dir, 'cuda13'),
          cuda12: cudaSetState(dir, 'cuda12'),
        },
        freeBytes: freeBytesAt(dir),
        active: dir.toLowerCase() === this.settings.cudaRuntimeDir.toLowerCase(),
      })
    }
    candidates.sort(
      (left, right) =>
        Number(right.complete) - Number(left.complete) || String(left.dir).localeCompare(String(right.dir)),
    )
    return { ok: true, scanned: dirs.length, dllSet: set, candidates }
  }

  /** Принимает уже готовую папку с DLL и сразу проверяет, поднялся ли CUDA. */
  async cudaUse(payload: AnyRec): Promise<AnyRec> {
    const raw = typeof payload.dir === 'string' ? payload.dir.trim() : ''
    if (!raw) return { ok: false, error: 'Не указана папка с DLL.' }
    const dir = path.resolve(raw)
    const dlls = cudaDllState(dir)
    const present = dlls.filter((entry) => entry.present).map((entry) => entry.name)
    if (!present.length) {
      return {
        ok: false,
        error: `В папке ${dir} нет DLL CUDA 12/13 (${CUDA_DLLS.join(', ')}).`,
        dir,
      }
    }
    // Набор фиксируем по содержимому папки: если CUDA 13 нет, а CUDA 12 есть,
    // не требуем от статуса несуществующие файлы.
    const has13 = cudaSetState(dir, 'cuda13').present > 0
    const has12 = cudaSetState(dir, 'cuda12').present > 0
    const set: CudaDllSet = has13 && has12 ? 'both' : has13 ? 'cuda13' : 'cuda12'
    const missing = cudaSetState(dir, set).missing
    const next = sanitizeSettings({
      ...this.settings,
      cudaTargetMode: 'custom',
      cudaRuntimeDir: dir,
      cudaDllSet: set,
    })
    this.settings = next
    await saveSettings(next)
    await this.prepareDirectories()
    this.applyEnvironment()
    await this.bridge.reset()
    const state = await this.detect().catch(() => null)
    return { ok: true, dir, dllSet: set, present, missing, state: state ?? (await this.state()) }
  }

  /* ---- GGUF-метаданные ---- */

  private async metaFor(entry: ModelEntry): Promise<GgufMeta | null> {
    if (entry.meta) return entry.meta
    const key = `file:${entry.path}:${entry.size}`
    const cached = this.metaCache.get(key)
    if (cached) return cached.meta
    const meta = await readGgufMeta(entry.path)
    this.metaCache.set(key, { at: Date.now(), meta })
    if (meta) entry.meta = meta
    return meta
  }

  private archForRepo(repo: string): GgufMeta | null {
    for (const preset of Object.keys(CATALOG) as PresetId[]) {
      const found = CATALOG[preset].find((item) => item.repo === repo)
      if (found?.arch) return found.arch
    }
    return null
  }

  private async remoteMeta(repo: string, file: string): Promise<GgufMeta | null> {
    const known = this.archForRepo(repo)
    if (known) return known
    const key = `repo:${repo}/${file}`
    const cached = this.metaCache.get(key)
    if (cached && (cached.meta || Date.now() - cached.at < 60000)) return cached.meta
    const meta = await readRemoteGgufMeta(hfResolveUrl(repo, file))
    this.metaCache.set(key, { at: Date.now(), meta })
    return meta
  }

  /* ---- расчёт ресурсов ---- */

  private limits(): { vramTotalBytes: number; vramFreeBytes: number; ramTotalBytes: number; ramFreeBytes: number } {
    const hardware = this.hardware
    const vramTotal = Number(hardware?.vramTotalBytes ?? 0) || 0
    const vramFree = Number(hardware?.vramFreeBytes ?? 0) || 0
    return {
      vramTotalBytes: vramTotal,
      vramFreeBytes: vramFree || vramTotal,
      ramTotalBytes: Number(hardware?.ramTotalBytes ?? 0) || os.totalmem(),
      ramFreeBytes: Number(hardware?.ramFreeBytes ?? 0) || os.freemem(),
    }
  }

  private estimateWith(input: {
    sizeBytes: number
    meta: GgufMeta | null
    quant: string | null
    contextSize?: number
    kvCache?: 'q8_0' | 'f16'
    flashAttention?: boolean
    computeMode?: ComputeMode
    gpuLayers?: number | 'auto'
    reserveMb?: number
    mmprojBytes?: number
    mmprojOnGpu?: boolean
    visualTokens?: number
    audioTokens?: number
    systemTokens?: number
    historyTokens?: number
    currentTokens?: number
    reservedOutputTokens?: number
  }): Estimate {
    const limits = this.limits()
    return estimateFit({
      sizeBytes: input.sizeBytes,
      meta: input.meta,
      quant: input.quant,
      contextSize: input.contextSize ?? this.settings.contextSize,
      kvCache: input.kvCache ?? this.settings.kvCache,
      flashAttention: input.flashAttention ?? this.settings.flashAttention,
      computeMode: input.computeMode ?? this.settings.computeMode,
      gpuLayers: input.gpuLayers ?? this.settings.gpuLayers,
      vramTotalBytes: limits.vramTotalBytes,
      vramFreeBytes: limits.vramFreeBytes,
      ramTotalBytes: limits.ramTotalBytes,
      ramFreeBytes: limits.ramFreeBytes,
      reserveMb: input.reserveMb ?? this.settings.vramReserveMb,
      threads: this.settings.threads,
      mmprojBytes: input.mmprojBytes,
      mmprojOnGpu: input.mmprojOnGpu,
      visualTokens: input.visualTokens,
      audioTokens: input.audioTokens,
      systemTokens: input.systemTokens,
      historyTokens: input.historyTokens,
      currentTokens: input.currentTokens,
      reservedOutputTokens: input.reservedOutputTokens,
    })
  }

  /* -------------------------------------------------- мультимодальность */

  /** Состояние движка `llama-server`: установлен ли, какая сборка, идёт ли установка. */
  async engineState(): Promise<AnyRec> {
    const dir = serverDir(this.settings)
    const manifest = await installedServer(dir)
    const cudaDlls = cudaDllsIn(this.settings.cudaRuntimeDir)
    return {
      dir,
      installed: Boolean(manifest),
      manifest,
      variant: manifest?.variant ?? pickVariant(process.platform, process.arch, this.settings.mmServerBuild, cudaDlls),
      cudaDlls,
      job: this.engineJob,
      platform: `${process.platform}-${process.arch}`,
    }
  }

  /**
   * Кандидаты в проекторы для модели.
   *
   * Ручной выбор из настроек идёт первым: даже если автопоиск нашёл другой
   * файл, пользователь явно указал этот. Совместимость проверяется всегда —
   * ручной выбор не отменяет проверку, иначе llama.cpp упадёт на загрузке.
   */
  async mmprojCandidates(model: ModelEntry): Promise<MmprojCandidate[]> {
    const manual = this.settings.mmprojMap[model.id]
    const mainMeta = await this.metaFor(model)
    const found = await discoverProjectors(model.path, [this.settings.modelsDir])
    if (!manual) return found
    const info = await readProjector(manual)
    if (!info) return found
    const verdict = checkCompatibility(mainMeta, info)
    const manualCandidate: MmprojCandidate = { ...info, ...verdict }
    return [manualCandidate, ...found.filter((entry) => entry.path !== manual)]
  }

  /**
   * Итоговое решение по проектору для модели.
   *
   * Статусы:
   *  - `disabled` — мультимодальность выключена в настройках;
   *  - `missing` — файла проектора нет рядом с моделью;
   *  - `mismatch` — файл есть, но не совместим (другое семейство/размерность);
   *  - `unsupported` — совместимый проектор не объявляет ни Vision, ни Audio;
   *  - `available` — совместимый проектор найден (готовность подтверждается
   *    только после реальной инициализации сервера).
   */
  async mmprojSelection(model: ModelEntry): Promise<AnyRec> {
    const cacheKey = [
      model.id,
      model.path,
      model.size,
      this.settings.mmprojMap[model.id] ?? '',
      this.settings.multimodal ? '1' : '0',
    ].join('|')
    const cached = this.mmprojCache.get(cacheKey)
    if (cached && Date.now() - cached.at < 60_000) return cached.value

    const disabled = !this.settings.multimodal
    const candidates = disabled ? [] : await this.mmprojCandidates(model)
    const best = candidates.find((entry) => entry.compatible && (entry.hasVision || entry.hasAudio)) ?? null

    let status: string
    const reasons: string[] = []
    if (disabled) {
      status = 'disabled'
      reasons.push('мультимодальность выключена в настройках')
    } else if (best) {
      status = 'available'
    } else if (candidates.length) {
      status = candidates.some((entry) => entry.hasVision || entry.hasAudio) ? 'mismatch' : 'unsupported'
      for (const entry of candidates.slice(0, 3)) {
        reasons.push(`${entry.name}: ${entry.reasons.join('; ')}`)
      }
    } else {
      status = 'missing'
      reasons.push('рядом с моделью нет файла mmproj-*.gguf')
    }

    const value = {
      status,
      path: best?.path ?? null,
      info: best ?? null,
      vision: Boolean(best?.hasVision),
      audio: Boolean(best?.hasAudio),
      reasons,
      candidates,
    }
    this.mmprojCache.set(cacheKey, { at: Date.now(), value })
    return value
  }

  /** Готова ли модель принимать изображения/аудио с точки зрения конфигурации. */
  multimodalReady(selection: AnyRec, engine: AnyRec): boolean {
    return Boolean(
      this.settings.multimodal &&
        selection?.path &&
        engine?.installed &&
        (selection.vision || selection.audio),
    )
  }

  /**
   * Контекст, который реально уйдёт в движок.
   *
   * В авто-режиме берётся рекомендованный, но только если железо уже
   * определено: до первого опроса VRAM/RAM неизвестны, и «рекомендация»
   * урезала бы контекст до минимума из-за случайно занятой памяти.
   */
  effectiveContextSize(estimate?: Estimate | null, limitsKnown = true): number {
    const requested = Math.max(2048, this.settings.contextSize)
    if (this.settings.resourceMode !== 'auto') return requested
    if (!limitsKnown) return requested
    const recommended = estimate?.recommendedContextSize ?? 0
    return recommended > 0 ? Math.min(requested, recommended) : requested
  }

  /**
   * Полный расчёт ресурсов для модели: VRAM, RAM, KV-кеш, проектор, контекст.
   *
   * Оценка помечает `approximate`, если в заголовке GGUF нет по-слойных данных:
   * для Gemma 4 точные размеры буферов появятся только в логах сервера после
   * загрузки, и подменять их «точными» цифрами нельзя.
   */
  async resourcesFor(model: ModelEntry): Promise<AnyRec> {
    // Железо могло ещё не определиться: тогда авто-режим не имеет права
    // урезать контекст по случайно занятой памяти.
    if (!this.hardware) void this.ensureHardware()
    const limits = this.limits()
    const limitsKnown = limits.vramTotalBytes > 0
    const [meta, selection, engine] = await Promise.all([
      this.metaFor(model),
      this.mmprojSelection(model),
      this.engineState(),
    ])
    const last = this.lastRequest
    const estimate = this.estimateWith({
      sizeBytes: model.size,
      meta,
      quant: model.quant,
      mmprojBytes: Number(selection?.info?.size ?? 0) || 0,
      mmprojOnGpu: this.settings.mmprojOnGpu,
      visualTokens: last.visualTokens,
      audioTokens: last.audioTokens,
      systemTokens: last.systemTokens,
      historyTokens: last.historyTokens,
      currentTokens: last.currentTokens,
      reservedOutputTokens: Math.max(512, this.settings.maxTokens),
    })
    const contextSize = this.effectiveContextSize(estimate, limitsKnown)
    // Если авто-режим урезал контекст, пересчитываем расход под фактическое окно.
    const effective =
      contextSize === estimate.contextSize
        ? estimate
        : this.estimateWith({
            sizeBytes: model.size,
            meta,
            quant: model.quant,
            contextSize,
            mmprojBytes: Number(selection?.info?.size ?? 0) || 0,
            mmprojOnGpu: this.settings.mmprojOnGpu,
            visualTokens: last.visualTokens,
            audioTokens: last.audioTokens,
            systemTokens: last.systemTokens,
            historyTokens: last.historyTokens,
            currentTokens: last.currentTokens,
            reservedOutputTokens: Math.max(512, this.settings.maxTokens),
          })

    return {
      modelId: model.id,
      mode: this.settings.resourceMode,
      limitsKnown,
      requestedContextSize: this.settings.contextSize,
      contextSize,
      recommendedContextSize: estimate.recommendedContextSize,
      estimate: effective,
      multimodal: {
        status: selection.status,
        path: selection.path,
        vision: selection.vision,
        audio: selection.audio,
        reasons: selection.reasons,
        engineInstalled: engine.installed,
        engineVariant: engine.variant,
        mmprojOnGpu: this.settings.mmprojOnGpu,
      },
      lastRequest: last,
    }
  }

  /** Запоминает состав последнего запроса: панель показывает реальный контекст. */
  noteRequest(sample: {
    systemTokens: number
    historyTokens: number
    currentTokens: number
    visualTokens: number
    audioTokens: number
    images: number
    audioSeconds: number
  }): void {
    this.lastRequest = { ...sample, at: Date.now() }
  }

  /* ---- проектор: выбор и загрузка ---- */

  /** Разбор одного проектора по запросу UI (размер, модальности, совместимость). */
  async projectorInfo(payload: AnyRec): Promise<AnyRec> {
    const file = typeof payload.path === 'string' ? payload.path.trim() : ''
    if (!file) return { ok: false, error: 'Не указан путь к проектору' }
    const info = await readProjector(file)
    if (!info) return { ok: false, error: `Файл проектора не найден: ${file}` }
    let compatible: boolean | null = null
    let reasons: string[] = []
    const modelId = typeof payload.model === 'string' ? payload.model : ''
    if (modelId) {
      const models = await this.listModels()
      const model = models.find((entry) => entry.id === modelId)
      if (model) {
        const verdict = checkCompatibility(await this.metaFor(model), info)
        compatible = verdict.compatible
        reasons = verdict.reasons
      }
    }
    return { ok: true, info, compatible, reasons }
  }

  /** Сохраняет ручной выбор проектора для модели (пустая строка — сброс). */
  async selectProjector(payload: AnyRec): Promise<AnyRec> {
    const modelId = typeof payload.model === 'string' ? payload.model.trim() : ''
    const file = typeof payload.path === 'string' ? payload.path.trim() : ''
    if (!modelId) return { ok: false, error: 'Не указана модель' }
    if (file) {
      const info = await readProjector(file)
      if (!info) return { ok: false, error: `Файл проектора не найден или не читается: ${file}` }
      if (info.error) return { ok: false, error: info.error }
      if (!info.hasVision && !info.hasAudio) {
        return { ok: false, error: 'В выбранном проекторе нет ни зрительного, ни аудио-энкодера' }
      }
      const models = await this.listModels()
      const model = models.find((entry) => entry.id === modelId)
      if (model) {
        const verdict = checkCompatibility(await this.metaFor(model), info)
        if (!verdict.compatible) {
          return { ok: false, error: `Проектор не совместим с моделью: ${verdict.reasons.join('; ')}` }
        }
      }
    }
    const map = { ...this.settings.mmprojMap }
    if (file) map[modelId] = file
    else delete map[modelId]
    const next = sanitizeSettings({ ...this.settings, mmprojMap: map })
    this.settings = next
    await saveSettings(next)
    this.mmprojCache.clear()
    // Запущенный сервер держит старый проектор: следующий запрос обязан
    // подняться с новым, поэтому останавливаем его сразу.
    await this.bridge.serverStop()
    return { ok: true, state: await this.state() }
  }

  /* ---- движок llama-server ---- */

  engineJob: EngineJob | null = null
  private engineAbort: AbortController | null = null

  /** Ставит `llama-server` в фоне; прогресс виден в `/state`. */
  engineInstall(payload: AnyRec): AnyRec {
    if (!this.disclaimerAccepted()) {
      return { ok: false, code: 'disclaimer-required', error: DISCLAIMER_GATE_TEXT[this.lang()] }
    }
    if (this.engineJob?.status === 'running') return { ok: false, error: 'Установка уже идёт' }
    const controller = new AbortController()
    this.engineAbort = controller
    const job: EngineJob = {
      id: `engine-${Date.now().toString(36)}`,
      status: 'running',
      stage: 'resolve',
      file: '',
      received: 0,
      total: 0,
      startedAt: Date.now(),
    }
    this.engineJob = job
    const variant = normalizeServerBuild(payload?.variant ?? this.settings.mmServerBuild)
    void (async () => {
      try {
        const manifest = await installServer({
          dir: serverDir(this.settings),
          variant,
          cudaRuntimeDir: this.settings.cudaRuntimeDir,
          signal: controller.signal,
          onLog: (line) => console.log('[llama-server] ' + line),
          onProgress: (progress) => {
            job.stage = progress.stage
            job.file = progress.file
            job.received = progress.received
            job.total = progress.total
          },
        })
        job.status = 'done'
        job.stage = 'done'
        job.variant = manifest.variant
        job.received = 1
        job.total = 1
        this.mmprojCache.clear()
      } catch (error) {
        job.status = controller.signal.aborted ? 'cancelled' : 'error'
        job.error = errorText(error)
      } finally {
        job.finishedAt = Date.now()
        this.engineAbort = null
      }
    })()
    return { ok: true, job }
  }

  engineCancel(): AnyRec {
    if (!this.engineAbort) return { ok: false, error: 'Установка не идёт' }
    this.engineAbort.abort()
    return { ok: true }
  }

  /** Удаляет установленный `llama-server` (освобождает диск). */
  async engineRemove(): Promise<AnyRec> {
    // Windows не даёт удалить запущенный .exe: сначала останавливаем сервер.
    await this.bridge.serverStop()
    await removeServer(serverDir(this.settings))
    this.engineJob = null
    return { ok: true, state: await this.state() }
  }

  /**
   * Предзагрузка модели для проверки готовности Vision/Audio.
   *
   * Панель вызывает это по кнопке: статус «Ready» появляется только после
   * реального ответа сервера, а не после обнаружения файла проектора.
   */
  async loadModel(payload: AnyRec): Promise<AnyRec> {
    const modelId = typeof payload.model === 'string' ? payload.model : this.settings.selectedModel
    const models = await this.listModels()
    const model = models.find((entry) => entry.id === modelId) ?? models[0]
    if (!model) return { ok: false, error: 'В каталоге нет моделей' }
    if (!this.disclaimerAccepted()) {
      return { ok: false, code: 'disclaimer-required', error: DISCLAIMER_GATE_TEXT[this.lang()] }
    }
    const spec = await this.specFor(model)
    const result = await this.bridge.load(spec)
    return { ok: true, modelId: model.id, ...result, state: await this.state() }
  }

  /** Спецификация модели для воркера: прямой путь или мультимодальный сервер. */
  async specFor(model: ModelEntry): Promise<AnyRec> {
    const resources = await this.resourcesFor(model)
    const engine = await this.engineState()
    const selection = resources.multimodal as AnyRec
    const multimodal = this.multimodalReady(
      { path: selection.path, vision: selection.vision, audio: selection.audio },
      engine,
    )
    return {
      modelPath: model.path,
      modelId: model.id,
      model: model.id,
      contextSize: Number(resources.contextSize) || this.settings.contextSize,
      gpuLayers: this.settings.gpuLayers,
      flashAttention: this.settings.flashAttention,
      kvCacheType: this.settings.kvCache,
      threads: this.settings.threads > 0 ? this.settings.threads : undefined,
      computeMode: this.settings.computeMode,
      ...(multimodal
        ? {
            mmprojPath: selection.path,
            serverExe: engine.manifest?.exe,
            serverVariant: engine.manifest?.variant,
            mmprojOnGpu: this.settings.mmprojOnGpu,
          }
        : {}),
    }
  }

  /**
   * Собирает блоки одного сообщения DSH в мультимодальные части.
   *
   * Порядок текста и вложений сохраняется: изображения и аудио вставляются
   * ровно туда, где они были в исходном сообщении. Аудио приходит текстовым
   * хэндлом файла — распознаём его и подменяем нативным блоком только если
   * модель действительно умеет аудио.
   */
  async messageParts(
    raw: unknown,
    options: { vision: boolean; audio: boolean; signal?: AbortSignal },
  ): Promise<{ role: string; parts: MediaPart[] }> {
    const message = (raw && typeof raw === 'object' ? raw : {}) as AnyRec
    const role = typeof message.role === 'string' ? message.role : 'user'
    const content = message.content ?? message.parts ?? message.text
    const blocks: AnyRec[] = Array.isArray(content)
      ? content
      : content && typeof content === 'object'
        ? [content]
        : [{ type: 'text', text: typeof content === 'string' ? content : '' }]

    const parts: MediaPart[] = []
    let images = 0

    const pushText = async (text: string): Promise<void> => {
      if (!text) return
        if (splitAudioHandles(text).some((s) => s.kind === 'audio')) {
          throw new Error('Аудио в этой версии плагина пока не поддерживается. Прикрепите изображение.')
        }
      if (!options.audio) {
        if (text) parts.push({ type: 'text', text })
        return
      }
      for (const segment of splitAudioHandles(text)) {
        if (segment.kind === 'text') {
          if (segment.value) parts.push({ type: 'text', text: segment.value })
          continue
        }
        if (segment.supported === false) {
          // Формат аудио не декодируется MTMD: лучше явная ошибка, чем
          // молчаливая отправка хэндла файла вместо звука.
          const ext = path.extname(segment.path ?? '').toLowerCase() || '(без расширения)'
          throw new Error(
            `Формат аудио ${ext} не поддерживается локальной моделью. ` +
              `Поддерживаются: ${Object.keys(AUDIO_EXTENSIONS).join(', ')}.`,
          )
        }
        try {
          const part = await this.audioPart(segment.path as string, segment.name ?? 'audio')
          parts.push(part)
        } catch (error) {
          // Ошибка чтения/размера/длительности должна дойти до пользователя
          // целиком, а не превратиться в текстовую заглушку.
          throw error
        }
      }
    }

    for (const block of blocks) {
      const type = String(block?.type ?? '')
      if (type === 'text') {
        await pushText(typeof block.text === 'string' ? block.text : '')
        continue
      }
      if (type === 'image') {
        if (block.offloaded === true || !options.vision) {
          parts.push({ type: 'text', text: '[изображение пропущено: у модели нет зрительного проектора]' })
          continue
        }
        images += 1
        if (images > this.settings.imagesMax) {
          throw new Error(
            `В запросе больше ${this.settings.imagesMax} изображений: уменьшите количество или увеличьте лимит в настройках.`,
          )
        }
        parts.push(await this.imagePart(block.attachment as AnyRec, options.signal))
        continue
      }
      // Остальные блоки (tool-call, tool-result, file, reasoning) — текстом,
      // как и раньше: их формат не меняется.
      const text = partText(block)
      if (text) parts.push({ type: 'text', text })
    }
    return { role, parts }
  }

  /** Читает изображение из сервиса вложений DSH и кодирует в base64. */
  private async imagePart(ref: AnyRec, signal?: AbortSignal): Promise<MediaPart> {
    // Сервис берётся через `ctx.get('attachments')`: так же его читает сам
    // LLM-рантайм DSH, и отсутствие сервиса возвращает undefined, а не бросает.
    let attachments: AnyRec | null = null
    try {
      attachments = this.ctx?.get?.('attachments') ?? this.ctx?.attachments ?? null
    } catch {
      attachments = null
    }
    if (!attachments) {
      throw new Error('Сервис вложений DSH недоступен: изображение нельзя прочитать.')
    }
    const mediaType = String(ref?.mediaType ?? 'image/png')
    let data: Uint8Array | null = null
    // Сначала просим «версию для запроса»: сервис сам уменьшит картинку под
    // бюджет байтов. Если бэкенд не умеет проекции — читаем нормализованный
    // оригинал.
    try {
      if (typeof attachments.readImageRequest === 'function') {
        const version = await attachments.readImageRequest(
          ref,
          {
            width: Number(ref?.width ?? 0) || 0,
            height: Number(ref?.height ?? 0) || 0,
            maxBytes: 4 * 1024 * 1024,
          },
          signal,
        )
        if (version?.data) data = version.data as Uint8Array
      }
    } catch {
      data = null
    }
    if (!data) {
      try {
        const stored = await attachments.readImage(ref, signal)
        if (stored?.data) data = stored.data as Uint8Array
      } catch (error) {
        throw new Error(`Не удалось прочитать изображение из вложений DSH: ${errorText(error)}`)
      }
    }
    if (!data) throw new Error('Сервис вложений DSH вернул пустое изображение.')
    if (data.byteLength > IMAGE_MAX_BYTES) {
      throw new Error(
        `Изображение больше ${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)} МБ и не может быть отправлено локальной модели.`,
      )
    }
    const detectedMime = detectImageMime(data)
    let outMime = detectedMime ?? mediaType
    if (outMime === 'image/webp') {
      data = await webpToPng(data)
      outMime = 'image/png'
    }
    return { type: 'image', data: toBase64(data), mediaType: outMime, name: ref?.name }
  }

  /** Читает аудиофайл по хэндлу DSH и кодирует в base64. */
  private async audioPart(file: string, name: string): Promise<MediaPart> {
    const ext = path.extname(file).toLowerCase()
    const mediaType = AUDIO_EXTENSIONS[ext]
    if (!mediaType) {
      throw new Error(
        `Формат аудио ${ext || '(без расширения)'} не поддерживается локальной моделью. ` +
          `Поддерживаются: ${Object.keys(AUDIO_EXTENSIONS).join(', ')}.`,
      )
    }
    const info = await fs.stat(file).catch(() => null)
    if (!info || !info.isFile()) throw new Error(`Аудиофайл не найден: ${name}`)
    if (info.size > AUDIO_MAX_BYTES) {
      throw new Error(
        `Аудиофайл ${name} больше ${Math.round(AUDIO_MAX_BYTES / 1024 / 1024)} МБ: сократите запись.`,
      )
    }
    const data = await fs.readFile(file)
    const seconds = wavDurationSeconds(data)
    if (seconds != null && seconds > this.settings.audioMaxSeconds) {
      throw new Error(
        `Аудио ${name} длится ${seconds.toFixed(1)} с — больше лимита ${this.settings.audioMaxSeconds} с. ` +
          'Сократите запись или увеличьте лимит в настройках.',
      )
    }
    this.pendingAudioSeconds += seconds ?? Math.min(30, data.length / (128 * 1024 / 8))
    return { type: 'audio', data: toBase64(data), mediaType, name }
  }

  /** Накопитель длительности аудио текущего запроса (сбрасывается адаптером). */
  pendingAudioSeconds = 0

  /** Оценка для произвольного файла: локального или удалённого из HF. */
  async estimateOne(payload: AnyRec): Promise<AnyRec> {
    const repo = typeof payload.repo === 'string' ? payload.repo : ''
    const file = typeof payload.file === 'string' ? payload.file : ''
    const quant = typeof payload.quant === 'string' ? payload.quant : quantOf(file)

    let sizeBytes = Number(payload.sizeBytes ?? 0)
    let meta: GgufMeta | null = null

    const local = await this.findLocalFile(file)
    if (local) {
      sizeBytes = local.size
      meta = await this.metaFor(local)
    } else if (repo && file) {
      meta = await this.remoteMeta(repo, file)
    }

    if (!sizeBytes) {
      const known = this.findQuant(repo, file, quant)
      if (known) sizeBytes = known.size
    }

    const estimate = this.estimateWith({
      sizeBytes,
      meta,
      quant,
      contextSize: Number(payload.contextSize ?? this.settings.contextSize),
      kvCache: payload.kvCache === 'f16' ? 'f16' : payload.kvCache === 'q8_0' ? 'q8_0' : this.settings.kvCache,
      flashAttention:
        typeof payload.flashAttention === 'boolean' ? payload.flashAttention : this.settings.flashAttention,
      computeMode: normalizeComputeMode(payload.computeMode, this.settings.computeMode),
      gpuLayers:
        payload.gpuLayers === 'auto' || typeof payload.gpuLayers === 'number'
          ? (payload.gpuLayers as number | 'auto')
          : this.settings.gpuLayers,
      reserveMb: Number(payload.reserveMb ?? this.settings.vramReserveMb),
    })

    return { ok: true, estimate, meta, sizeBytes, quant }
  }

  /** Пакетная оценка: один запрос на все карточки сразу. */
  async estimateMany(items: AnyRec[]): Promise<AnyRec> {
    const results = await Promise.all(
      items.slice(0, 40).map(async (item) => {
        try {
          return await this.estimateOne(item)
        } catch (error) {
          return { ok: false, error: errorText(error) }
        }
      }),
    )
    return { ok: true, results }
  }

  private findLocalFile(file: string): Promise<ModelEntry | null> {
    if (!file) return Promise.resolve(null)
    return this.listModels().then((models) => {
      const wanted = file.replace(/\\/g, '/').toLowerCase()
      return (
        models.find((entry) => entry.relative.replace(/\\/g, '/').toLowerCase() === wanted) ??
        models.find((entry) => entry.name.toLowerCase() === path.basename(file).replace(/\.gguf$/i, '').toLowerCase()) ??
        null
      )
    })
  }

  private findQuant(repo: string, file: string, quant: string | null): QuantOption | null {
    for (const preset of Object.keys(CATALOG) as PresetId[]) {
      for (const item of CATALOG[preset]) {
        if (repo && item.repo !== repo) continue
        const found = (item.quants ?? []).find(
          (entry) => entry.file === file || (quant && entry.quant === quant),
        )
        if (found) return found
      }
    }
    return null
  }

  /** Подбирает конфигурацию, которая гарантированно помещается. */
  async planOne(payload: AnyRec): Promise<AnyRec> {
    const repo = typeof payload.repo === 'string' ? payload.repo : ''
    const file = typeof payload.file === 'string' ? payload.file : ''
    const quant = typeof payload.quant === 'string' ? payload.quant : quantOf(file)
    const limits = this.limits()

    const candidates: QuantCandidate[] = []
    const local = await this.findLocalFile(file)
    const recommendation = this.findRecommendationByRepo(repo)
    if (local) {
      candidates.push({
        quant: quant ?? local.quant ?? 'Q4_K_M',
        sizeBytes: local.size,
        meta: await this.metaFor(local),
      })
    } else if (recommendation?.quants?.length) {
      for (const option of recommendation.quants) {
        candidates.push({ quant: option.quant, sizeBytes: option.size, meta: recommendation.arch ?? null })
      }
    } else {
      const sizeBytes = Number(payload.sizeBytes ?? 0) || this.findQuant(repo, file, quant)?.size || 0
      if (!sizeBytes) return { ok: false, error: 'Не удалось определить размер модели для подбора режима.' }
      candidates.push({ quant: quant ?? 'Q4_K_M', sizeBytes, meta: await this.remoteMeta(repo, file) })
    }

    const currentQuant =
      quant ??
      (recommendation?.defaultQuant as string | undefined) ??
      candidates[Math.floor(candidates.length / 2)]?.quant ??
      'Q4_K_M'

    const plan = planFit({
      candidates,
      currentQuant,
      contextSize: Number(payload.contextSize ?? this.settings.contextSize),
      kvCache: payload.kvCache === 'f16' ? 'f16' : this.settings.kvCache,
      flashAttention:
        typeof payload.flashAttention === 'boolean' ? payload.flashAttention : this.settings.flashAttention,
      computeMode: normalizeComputeMode(payload.computeMode, this.settings.computeMode),
      gpuLayers:
        payload.gpuLayers === 'auto' || typeof payload.gpuLayers === 'number'
          ? (payload.gpuLayers as number | 'auto')
          : this.settings.gpuLayers,
      reserveMb: Number(payload.reserveMb ?? this.settings.vramReserveMb),
      vramTotalBytes: limits.vramTotalBytes,
      vramFreeBytes: limits.vramFreeBytes,
      ramTotalBytes: limits.ramTotalBytes,
      ramFreeBytes: limits.ramFreeBytes,
    })

    if (!plan) return { ok: false, error: 'Ни одна конфигурация не помещается в доступную VRAM и RAM.' }
    return { ok: true, plan }
  }

  private findRecommendationByRepo(repo: string): Recommendation | undefined {
    if (!repo) return undefined
    for (const preset of Object.keys(CATALOG) as PresetId[]) {
      const found = CATALOG[preset].find((item) => item.repo === repo)
      if (found) return found
    }
    return undefined
  }

  /* ---- состояние для UI ---- */

  recommendations(): Recommendation[] {
    return CATALOG[this.settings.preset] ?? CATALOG.potato
  }

  private recommendationView(item: Recommendation, models: ModelEntry[]): AnyRec {
    const installedFiles = new Set(models.map((entry) => entry.relative.replace(/\\/g, '/')))
    const quants = (item.quants ?? []).map((option) => {
      const estimate = this.estimateWith({
        sizeBytes: option.size,
        meta: item.arch ?? null,
        quant: option.quant,
      })
      return {
        quant: option.quant,
        file: option.file,
        size: option.size,
        installed: installedFiles.has(option.file),
        estimate,
      }
    })
    const defaultQuant = item.defaultQuant ?? quants[0]?.quant ?? null
    const active = quants.find((entry) => entry.quant === defaultQuant) ?? quants[0] ?? null
    return {
      id: item.id,
      label: item.label,
      params: item.params,
      repo: item.repo ?? null,
      note: item.note ?? null,
      search: item.search ?? null,
      quants,
      defaultQuant,
      estimate: active?.estimate ?? null,
      installed: quants.some((entry) => entry.installed),
    }
  }

  async state(): Promise<AnyRec> {
    // Первичная автопроверка: панель должна ожить без нажатия кнопки.
    if (!this.hardware) void this.ensureHardware()
    const models = await this.listModels()
    const modelsView = await Promise.all(
      models.map(async (model) => {
        const meta = await this.metaFor(model)
        const selection = await this.mmprojSelection(model)
        return {
          id: model.id,
          name: model.name,
          relative: model.relative,
          size: model.size,
          quant: model.quant,
          estimate: this.estimateWith({
            sizeBytes: model.size,
            meta,
            quant: model.quant,
            mmprojBytes: Number(selection?.info?.size ?? 0) || 0,
          }),
          multimodal: {
            status: selection.status,
            vision: selection.vision,
            audio: selection.audio,
            mmprojPath: selection.path,
            mmprojSize: Number(selection?.info?.size ?? 0) || 0,
            reasons: selection.reasons,
          },
        }
      }),
    )

    const selected =
      models.find((model) => model.id === this.settings.selectedModel) ?? models[0] ?? null
    const [engine, server, resources] = await Promise.all([
      this.engineState(),
      this.bridge.serverStatus(),
      selected ? this.resourcesFor(selected) : Promise.resolve(null),
    ])

    return {
      provider: PROVIDER,
      packageDir: PACKAGE_DIR,
      settingsFile: SETTINGS_FILE,
      settings: this.settings,
      // Клиент показывает модальное окно, пока accepted = false. Версия
      // приходит с сервера, чтобы UI и блокировка скачивания/запуска
      // руководствовались одной и той же редакцией текста.
      disclaimer: {
        version: DISCLAIMER_VERSION,
        accepted: this.disclaimerAccepted(),
        acceptedAt: this.settings.disclaimerAcceptedAt || null,
      },
      presets: (Object.keys(PRESETS) as PresetId[]).map((id) => ({ id, ...PRESETS[id] })),
      computeModes: COMPUTE_MODES,
      uiLangs: UI_LANGS,
      statusLabels: STATUS_LABEL,
      recommended: this.recommendations().map((item) => this.recommendationView(item, models)),
      models: modelsView,
      hardware: this.hardware,
      detectedPreset: this.detectedPreset,
      downloads: [...this.downloads.values()],
      drives: existingDrives(),
      environment: this.environment ?? null,
      cuda: this.cudaStatus(),
      cudaJob: this.cudaJob,
      // Мультимодальность: движок, проекторы и реальное состояние сервера.
      // `vision`/`audio` здесь означают «сервер поднялся и подтвердил
      // модальность», а не «файл проектора найден».
      multimodal: {
        enabled: this.settings.multimodal,
        resourceMode: this.settings.resourceMode,
        mmprojOnGpu: this.settings.mmprojOnGpu,
        imagesMax: this.settings.imagesMax,
        audioMaxSeconds: this.settings.audioMaxSeconds,
        serverBuild: this.settings.mmServerBuild,
        engine,
        server,
        resources,
        lastRequest: this.lastRequest,
      },
      // Живые счётчики: панель показывает, что занято в VRAM прямо сейчас, и
      // какая модель держится в памяти. Кэш железа для этого не годится — он
      // снят один раз при проверке и не меняется после выгрузки модели.
      memory: await this.bridge.memory(this.settings.computeMode),
    }
  }

  /**
   * Руководство пользователя для вкладки «Документация».
   *
   * Читается из `docs/DETAIL.<lang>.md`, а если локализованной версии нет —
   * из `docs/DETAIL.md`. Клиент получает markdown-текст и рендерит его
   * React-элементами, поэтому HTML из файла в DOM не попадает.
   */
  async docs(lang: unknown): Promise<AnyRec> {
    // Локаль может прийти тегом (`zh-CN`, `ru-RU`): смотрим основной подтег.
    const tag = String(lang ?? '').toLowerCase()
    const normalized: Lang = tag.startsWith('ru')
      ? 'ru'
      : tag.startsWith('zh')
        ? 'zh'
        : tag.startsWith('es')
          ? 'es'
          : 'en'
    const docsDir = path.join(PACKAGE_DIR, 'docs')
    const candidates = [`DETAIL.${normalized}.md`, 'DETAIL.md']
    for (const name of candidates) {
      const file = path.join(docsDir, name)
      try {
        const [markdown, stat] = await Promise.all([fs.readFile(file, 'utf8'), fs.stat(file)])
        return {
          ok: true,
          lang: normalized,
          path: file,
          updatedAt: stat.mtimeMs,
          markdown,
        }
      } catch {
        /* локализованной версии нет — пробуем следующий вариант */
      }
    }
    return {
      ok: false,
      lang: normalized,
      path: path.join(docsDir, 'DETAIL.md'),
      error: `Файл документации не найден: ${path.join(docsDir, 'DETAIL.md')}`,
    }
  }

  async save(patch: AnyRec): Promise<AnyRec> {
    const previousMode = this.settings.computeMode
    const previousLang = this.settings.uiLang
    const previousCuda = `${this.settings.cudaTargetMode}|${this.settings.cudaRuntimeDir}`
    // Мультимодальные поля снимаются ДО присваивания: иначе сравнение
    // «изменилось ли» всегда даёт false.
    const previousMultimodal = JSON.stringify({
      multimodal: this.settings.multimodal,
      mmprojOnGpu: this.settings.mmprojOnGpu,
      resourceMode: this.settings.resourceMode,
      mmServerBuild: this.settings.mmServerBuild,
      mmprojMap: this.settings.mmprojMap,
    })
    // Принятие дисклеймера фиксируем версией и временем: в локальном конфиге
    // остаётся аудит, а смена редакции текста автоматически требует нового
    // подтверждения. Отказ (false) сбрасывает версию.
    const acceptedNow = patch.disclaimerAccepted === true
    const next = sanitizeSettings({
      ...this.settings,
      ...patch,
      ...(acceptedNow
        ? {
            disclaimerAccepted: true,
            disclaimerVersion: DISCLAIMER_VERSION,
            disclaimerAcceptedAt: new Date().toISOString(),
          }
        : {}),
      ...(patch.disclaimerAccepted === false
        ? { disclaimerAccepted: false, disclaimerVersion: 0, disclaimerAcceptedAt: '' }
        : {}),
    })
    this.settings = next
    await saveSettings(next)
    await this.prepareDirectories()
    this.applyEnvironment()
    // Смена каталога CUDA меняет PATH: старый getLlama уже загрузил DLL,
    // поэтому кэш воркера нужно сбросить до следующего опроса.
    if (`${next.cudaTargetMode}|${next.cudaRuntimeDir}` !== previousCuda) {
      await this.bridge.reset()
    }
    // Мультимодальные настройки влияют на выбор движка и размещение проектора:
    // кэш решений и запущенный сервер обязаны быть сброшены, иначе панель
    // покажет старый статус, а генерация пойдёт со старым проектором.
    const multimodalChanged =
      previousMultimodal !==
      JSON.stringify({
        multimodal: next.multimodal,
        mmprojOnGpu: next.mmprojOnGpu,
        resourceMode: next.resourceMode,
        mmServerBuild: next.mmServerBuild,
        mmprojMap: next.mmprojMap,
      })
    this.mmprojCache.clear()
    if (multimodalChanged) await this.bridge.serverStop()
    this.notifyModels()
    // Смена языка перерисовывает название провайдера и единицы размера в
    // списке моделей чата: providerInfo() читается только при регистрации.
    if (next.uiLang !== previousLang) this.notifyAdapters()
    // Ручное переключение на GPU-режим сразу должно пересчитать карточки
    // по VRAM, а не показывать CPU-оценку до первого «Определить железо».
    if (next.computeMode !== previousMode && next.computeMode !== 'cpu' && !this.hardware) {
      await this.ensureHardware()
    }
    return await this.state()
  }

  environment: AnyRec | null = null

  private hardwareJob: Promise<void> | null = null

  /**
   * Опрашивает железо по цепочке auto → cuda → vulkan → cpu.
   *
   * Режим из настроек здесь намеренно не используется: даже в режиме «Только
   * CPU» панель должна показать живую видеокарту, иначе получается «GPU: не
   * найдено» при работающей RTX. Воркер внутри каждого режима сам идёт по
   * лестнице CUDA → Vulkan → CPU с `build: 'never'`, поэтому несовместимый
   * prebuilt CUDA больше не подвешивает опрос: он падает сразу, и Vulkan
   * подхватывает за миллисекунды. Первый ускоренный ответ выигрывает сразу,
   * иначе остаётся самый информативный из полученных.
   */
  private async probeChain(): Promise<AnyRec> {
    const attempts: ComputeMode[] = ['auto', 'cuda', 'vulkan']
    const tried: AnyRec[] = []
    let fallback: AnyRec | null = null

    for (const mode of attempts) {
      try {
        const result = await this.bridge.probe<AnyRec>(mode)
        const backend = String(result.backend ?? result.gpu ?? 'cpu')
        tried.push({ mode, ok: true, backend, gpu: result.gpu, accelerated: Boolean(result.gpuAccelerated) })
        if (result.gpuAccelerated) return { ...result, attempts: tried, acceleratedBy: mode, effectiveBackend: backend }
        if (!fallback || Number(result.vramTotalBytes ?? 0) > Number(fallback.vramTotalBytes ?? 0)) {
          fallback = { ...result, effectiveBackend: backend }
        }
      } catch (error) {
        tried.push({ mode, ok: false, error: errorText(error) })
      }
    }

    // 'auto' уже дал CPU-способный экземпляр: отдельный опрос 'cpu' не нужен.
    if (!fallback) {
      try {
        fallback = await this.bridge.probe<AnyRec>('cpu')
        tried.push({ mode: 'cpu', ok: true, backend: String(fallback.backend ?? 'cpu'), accelerated: false })
      } catch (error) {
        tried.push({ mode: 'cpu', ok: false, error: errorText(error) })
      }
    }

    if (!fallback) throw new Error('node-llama-cpp не инициализировался ни в одном режиме вычислений')
    return { ...fallback, attempts: tried, acceleratedBy: null }
  }

  /** Полный опрос: движок, Python, процессы, физические ядра. Настройки не трогает. */
  private async probeOnly(): Promise<AnyRec> {
    const [hardware, python, processes, cpu] = await Promise.all([
      this.probeChain(),
      detectPython(),
      detectProcesses(),
      detectCpu(),
    ])
    const merged = mergeHardware(hardware, processes, cpu)
    this.hardware = merged
    this.environment = { python, processes, cpu, detectedAt: Date.now() }
    return merged
  }

  /** Первичная автопроверка: один фоновый опрос, без изменения настроек. */
  private ensureHardware(): Promise<void> {
    if (this.hardware) return Promise.resolve()
    if (!this.hardwareJob) {
      this.hardwareJob = this.probeOnly()
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          this.hardwareJob = null
        })
    }
    return this.hardwareJob
  }

  async detect(): Promise<AnyRec> {
    const hardware = await this.probeOnly()
    const gpuDetected = Boolean(hardware.gpuDetected)
    const wasCpu = this.settings.computeMode === 'cpu'

    // GPU есть, а режим стоял «Только CPU» — включаем ускорение и берём пресет
    // по реальному объёму VRAM (nvidia-smi подстрахует, если бэкенд не поднялся).
    let computeMode: ComputeMode = this.settings.computeMode
    if (gpuDetected && (wasCpu || computeMode === 'cpu')) {
      // Берём именно тот бэкенд, который реально поднялся (например, vulkan,
      // когда prebuilt CUDA несовместим), иначе 'auto' — который сам пройдёт по
      // лестнице CUDA → Vulkan → CPU.
      computeMode = hardware.gpuAccelerated ? normalizeComputeMode(hardware.effectiveBackend, 'auto') : 'auto'
    } else if (
      hardware.gpuAccelerated &&
      computeMode === 'cuda' &&
      hardware.effectiveBackend &&
      hardware.effectiveBackend !== 'cuda'
    ) {
      // CUDA запрошен явно, но поднялся Vulkan: фиксируем рабочий бэкенд, чтобы
      // следующие запуски не тратили время на заведомо падающий CUDA.
      computeMode = normalizeComputeMode(hardware.effectiveBackend, 'cuda')
    }

    const preset = pickPreset(hardware)
    this.detectedPreset = preset
    const spec = PRESETS[preset]
    const next = sanitizeSettings({
      ...this.settings,
      preset,
      computeMode,
      contextSize: spec.contextSize,
      gpuLayers: spec.gpuLayers,
      flashAttention: spec.flashAttention,
      kvCache: spec.kvCache,
      vramReserveMb: spec.vramReserveMb,
    })
    this.settings = next
    await saveSettings(next)
    return await this.state()
  }

  async browse(target?: string | null): Promise<AnyRec> {
    const requested = target && target.trim() ? path.resolve(target.trim()) : this.settings.modelsDir
    let current = requested
    try {
      const stat = await fs.stat(current)
      if (stat.isFile()) current = path.dirname(current)
    } catch {
      current = path.dirname(current)
    }

    const parent = path.dirname(current)
    const dirs: { name: string; path: string }[] = []
    const files: { name: string; size: number }[] = []
    let entries: any[] = []
    try {
      entries = await fs.readdir(current, { withFileTypes: true })
    } catch {
      entries = []
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name.startsWith('$')) continue
      if (entry.name === 'node_modules' || entry.name === 'System Volume Information') continue
      if (entry.isDirectory()) {
        dirs.push({ name: entry.name, path: path.join(current, entry.name) })
        continue
      }
      if (/\.gguf$/i.test(entry.name)) {
        let size = 0
        try {
          size = (await fs.stat(path.join(current, entry.name))).size
        } catch {
          size = 0
        }
        files.push({ name: entry.name, size })
      }
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name))
    return {
      path: current,
      parent: parent === current ? null : parent,
      dirs,
      files,
      drives: existingDrives(),
    }
  }

  /* ---- поиск на Hugging Face ---- */

  /**
   * Поиск GGUF-репозиториев с фильтрами «как на сайте HF».
   *
   * `filters`: `{ minB, maxB, sort }`. Диапазон уходит в API как
   * `num_parameters`, но окончательно проверяется локально по `gguf.total`:
   * для GGUF-репозиториев сервер этот параметр не применяет.
   */
  async hfSearch(query: string, filters: AnyRec = {}): Promise<AnyRec> {
    const trimmed = query.trim()
    const { minB, maxB, sort } = normalizeHfFilters(filters)
    const range = { minB, maxB, sort }
    if (!trimmed) return { ok: true, query: trimmed, items: [], ...range }

    const cacheKey = `${trimmed}|${minB ?? ''}|${maxB ?? ''}|${sort}`
    const cached = this.hfCache.get(cacheKey)
    if (cached && Date.now() - cached.at < 60000) {
      return { ok: true, query: trimmed, items: this.hfView(cached.value), cached: true, ...range }
    }

    const found = await hfSearchModels({ query: trimmed, minB, maxB, sort, wanted: 10 })
    const detailed = await Promise.all(
      found.hits.map(async (hit) => {
        try {
          const repo = await this.hfRepoFiles(hit.repo)
          if (!repo) return null
          return {
            ...repo,
            // Параметры из списка (`gguf.total`) — запасной источник, если в
            // подробном ответе их не оказалось.
            paramsB: repo.paramsB ?? hit.paramsB,
            paramsLabel: repo.paramsLabel ?? hit.paramsLabel,
            downloads: repo.downloads || hit.downloads,
            likes: repo.likes || hit.likes,
          }
        } catch {
          return null
        }
      }),
    )

    const value = detailed.filter((entry): entry is HfRepo => Boolean(entry && entry.quants.length))
    this.hfCache.set(cacheKey, { at: Date.now(), value })
    return { ok: true, query: trimmed, items: this.hfView(value), fetched: found.fetched, ...range }
  }

  private hfView(repos: HfRepo[]): AnyRec[] {
    return repos.map((repo) => ({
      repo: repo.repo,
      label: repo.label,
      downloads: repo.downloads,
      likes: repo.likes,
      quants: repo.quants,
      mmproj: repo.mmproj ?? [],
      defaultQuant: this.pickDefaultQuant(repo.quants),
      paramsB: repo.paramsB,
      paramsLabel: repo.paramsLabel,
      contextLength: repo.contextLength,
    }))
  }

  private pickDefaultQuant(quants: HfFile[]): string | null {
    if (!quants.length) return null
    const preferred = ['Q4_K_M', 'UD-Q4_K_XL', 'Q4_K_S', 'Q5_K_M', 'Q3_K_M', 'Q8_0', 'Q2_K']
    for (const quant of preferred) {
      const found = quants.find((entry) => entry.quant === quant)
      if (found) return found.quant
    }
    return quants[0].quant
  }

  /** Список `.gguf`-файлов репозитория с точными размерами, квантами и параметрами. */
  async hfRepoFiles(repoId: string): Promise<HfRepo | null> {
    if (!repoId) return null
    const info = await hfJson<AnyRec>(hfModelInfoUrl(repoId))
    const siblings: AnyRec[] = Array.isArray(info?.siblings) ? info.siblings : []
    const quants: HfFile[] = []
    const projectors: { name: string; size: number }[] = []
    for (const sibling of siblings) {
      const name = String(sibling?.rfilename ?? '')
      if (!name) continue
      const size = Number(sibling?.size ?? sibling?.lfs?.size ?? 0) || 0
      // Проектор — не вес модели, но каталог обязан его видеть: иначе
      // мультимодальную модель нельзя доукомплектовать из того же репозитория.
      if (isProjectorName(name)) {
        projectors.push({ name, size })
        continue
      }
      if (isIgnorableGguf(name)) continue
      const quant = quantOf(name)
      if (!quant) continue
      quants.push({ name, size, quant })
    }
    quants.sort((a, b) => a.size - b.size)
    projectors.sort((a, b) => a.size - b.size)
    if (!quants.length && !projectors.length) return null
    // Точное число параметров из заголовка GGUF: его и показывает HF в теге.
    // Имя репозитория учитывается, когда метаданные описывают лишь часть модели.
    const exact = effectiveParamsB(metadataParamsB(info), paramsBFromName(repoId))
    return {
      repo: repoId,
      label: String(info?.cardData?.model_name ?? info?.modelId ?? repoId.split('/').pop() ?? repoId),
      downloads: Number(info?.downloads ?? 0) || 0,
      likes: Number(info?.likes ?? 0) || 0,
      quants,
      mmproj: projectors,
      paramsB: nominalParamsB(exact),
      paramsLabel: formatParamsLabel(exact),
      contextLength: Number(info?.gguf?.context_length ?? 0) || null,
    }
  }

  /* ---- загрузка моделей ---- */

  private findRecommendation(id: string): Recommendation | undefined {
    for (const preset of Object.keys(CATALOG) as PresetId[]) {
      const found = CATALOG[preset].find((item) => item.id === id)
      if (found) return found
    }
    return undefined
  }

  startDownload(payload: AnyRec): AnyRec {
    // Скачивание весов — операция, на которую распространяется Disclaimer:
    // до подтверждения сервер не начинает загрузку даже в обход UI.
    if (!this.disclaimerAccepted()) {
      return { ok: false, code: 'disclaimer-required', error: DISCLAIMER_GATE_TEXT[this.lang()] }
    }
    // Проектор скачивается тем же механизмом, но без выбора кванта: это не
    // вес модели, а отдельный файл в корне каталога моделей.
    if (payload.kind === 'mmproj') {
      const repo = String(payload.repo ?? '')
      const file = String(payload.file ?? '')
      if (!repo || !file) return { ok: false, error: 'Не указан репозиторий или файл проектора.' }
      const destination = path.join(this.settings.modelsDir, path.basename(file))
      if (existsSync(destination)) return { ok: true, already: true, file, kind: 'mmproj' }
      const jobId = `${repo}/${file}`
      if (this.downloads.get(jobId)?.status === 'running') {
        return { ok: true, already: true, file, id: jobId, kind: 'mmproj' }
      }
      const size = Number(payload.size ?? 0) || 0
      const job: DownloadJob = {
        id: jobId,
        label: `${repo} · проектор`,
        file: path.basename(file),
        repo,
        kind: 'mmproj',
        files: [{ name: path.basename(file), url: hfResolveUrl(repo, file), size, received: 0 }],
        received: 0,
        total: size,
        status: 'running',
        startedAt: Date.now(),
      }
      this.downloads.set(jobId, job)
      void this.runDownload(job, destination)
      return { ok: true, file: path.basename(file), id: jobId, kind: 'mmproj' }
    }
    const id = String(payload.id ?? '')
    const repo = String(payload.repo ?? '')
    const file = String(payload.file ?? '')
    const quant = payload.quant ? String(payload.quant) : null

    const knownRepo = this.findRecommendationByRepo(repo)
    let label = knownRepo ? knownRepo.label : repo || file || id
    let targetFile = file
    let targetRepo = repo
    let targetQuant = quant

    if (!targetRepo || !targetFile) {
      const recommendation = this.findRecommendation(id)
      if (!recommendation) return { ok: false, error: `Неизвестная рекомендация: ${id}` }
      if (!recommendation.repo || !recommendation.quants?.length) {
        return {
          ok: false,
          error: recommendation.note ?? 'Для этой модели нет подтверждённого GGUF-файла.',
          search: hfSearchPageUrl(recommendation.search ?? 'gguf'),
        }
      }
      const wanted = quant ?? recommendation.defaultQuant ?? recommendation.quants[0].quant
      const option = recommendation.quants.find((entry) => entry.quant === wanted) ?? recommendation.quants[0]
      label = `${recommendation.label} · ${option.quant}`
      targetRepo = recommendation.repo
      targetFile = option.file
      targetQuant = option.quant
    }

    if (!targetRepo || !targetFile) return { ok: false, error: 'Не указан репозиторий или файл модели.' }

    if (targetQuant && !label.includes(targetQuant)) label = `${label} · ${targetQuant}`

    const jobId = `${targetRepo}/${targetFile}`
    const destination = path.join(this.settings.modelsDir, targetFile)
    if (existsSync(destination)) return { ok: true, already: true, file: targetFile }
    if (this.downloads.get(jobId)?.status === 'running') return { ok: true, already: true, file: targetFile }

    const known = this.findQuant(targetRepo, targetFile, targetQuant)
    const job: DownloadJob = {
      id: jobId,
      label,
      file: targetFile,
      repo: targetRepo,
      quant: targetQuant ?? quantOf(targetFile) ?? undefined,
      files: [
        {
          name: targetFile,
          url: hfResolveUrl(targetRepo, targetFile),
          size: known?.size ?? 0,
          received: 0,
        },
      ],
      received: 0,
      total: known?.size ?? 0,
      status: 'running',
      startedAt: Date.now(),
    }
    this.downloads.set(jobId, job)
    void this.runDownload(job, destination)
    return { ok: true, file: targetFile, id: jobId }
  }

  private async runDownload(job: DownloadJob, destination: string): Promise<void> {
    const controller = new AbortController()
    this.downloadAborts.set(job.id, controller)
    const temporary = `${destination}.part`
    const source = job.files[0]

    try {
      await fs.mkdir(path.dirname(destination), { recursive: true })
      const response = await fetch(source.url, {
        redirect: 'follow',
        signal: controller.signal,
        headers: { 'user-agent': 'dsh-local-node-llm/0.1.0' },
      })
      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status} ${response.statusText} для ${source.url}`)
      }
      const headerTotal = Number(response.headers.get('content-length') ?? 0) || 0
      job.total = headerTotal || source.size || 0
      source.size = job.total
      const counter = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          source.received += chunk.length
          job.received += chunk.length
          done(null, chunk)
        },
      })
      await pipeline(Readable.fromWeb(response.body as any), counter, createWriteStream(temporary))
      await fs.rename(temporary, destination)
      job.status = 'done'
      await this.rescan()
      // Новый проектор обязан сразу появиться в статусе модели: кэш решений
      // сбрасывается, иначе панель ещё минуту показывала бы «Missing projector».
      this.mmprojCache.clear()
      this.notifyModels()
    } catch (error) {
      job.status = controller.signal.aborted ? 'cancelled' : 'error'
      job.error = errorText(error)
      await fs.unlink(temporary).catch(() => {})
    } finally {
      this.downloadAborts.delete(job.id)
    }
  }

  downloadsOf(): DownloadJob[] {
    return [...this.downloads.values()]
  }

  cancelDownload(id: string): AnyRec {
    const controller = this.downloadAborts.get(id)
    if (!controller) return { ok: false, error: 'Загрузка не найдена' }
    controller.abort()
    return { ok: true }
  }

  dispose(): void {
    for (const controller of this.downloadAborts.values()) controller.abort()
    // Сначала просим воркер остановить llama-server: на Windows дочерний
    // процесс не умирает вместе с родителем и держал бы VRAM до перезапуска.
    // Ожидание ограничено, чтобы выключение DSH не зависло.
    const bridge = this.bridge
    const timeout = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 3000)
      timer.unref?.()
    })
    void Promise.race([bridge.serverStop().then(() => undefined), timeout]).finally(() => bridge.dispose())
  }
}

/* ------------------------------------------------------- окружение и процессы */

interface RunResult {
  ok: boolean
  stdout: string
  stderr: string
}

function runCommand(command: string, args: string[], timeoutMs = 8000): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: String(stdout ?? '').trim(),
          stderr: String(stderr ?? error?.message ?? '').trim(),
        })
      },
    )
  })
}

/** Python для вычислений: наличие, версия, доступность torch и CUDA. */
async function detectPython(): Promise<AnyRec> {
  const candidates = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python']
  for (const command of candidates) {
    const args = command === 'py' ? ['-3', '--version'] : ['--version']
    const version = await runCommand(command, args, 6000)
    if (!version.ok) continue
    const text = `${version.stdout} ${version.stderr}`.trim()
    const probe = await runCommand(
      command,
      [
        '-c',
        'import sys,platform;print(sys.version.split()[0]);print(platform.platform());' +
          'import importlib.util as u;print("torch" if u.find_spec("torch") else "no-torch")',
      ],
      8000,
    )
    const lines = probe.stdout.split(/\r?\n/).map((line) => line.trim())
    const torchInstalled = lines.includes('torch')
    let torchVersion: string | null = null
    let cudaAvailable: boolean | null = null
    if (torchInstalled) {
      const torch = await runCommand(
        command,
        ['-c', 'import torch;print(torch.__version__);print(torch.cuda.is_available())'],
        10000,
      )
      if (torch.ok) {
        const out = torch.stdout.split(/\r?\n/).map((line) => line.trim())
        torchVersion = out[0] ?? null
        cudaAvailable = out[1] === 'True'
      }
    }
    return {
      available: true,
      command,
      version: text.replace(/^Python\s*/i, ''),
      fullVersion: lines[0] ?? null,
      platform: lines[1] ?? null,
      torch: torchInstalled,
      torchVersion,
      cudaAvailable,
    }
  }
  return { available: false, command: null, version: null, torch: false, torchVersion: null, cudaAvailable: null }
}

/** Физические ядра: Node умеет только логические, поэтому спрашиваем ОС. */
async function detectCpu(): Promise<{ physicalCores: number | null; logicalCores: number }> {
  const logicalCores = os.cpus().length
  if (process.platform === 'win32') {
    const shell = await runCommand(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum',
      ],
      9000,
    )
    const viaShell = Number((shell.stdout || '').trim())
    if (shell.ok && Number.isFinite(viaShell) && viaShell > 0) {
      return { physicalCores: Math.round(viaShell), logicalCores }
    }
    const wmic = await runCommand('wmic', ['cpu', 'get', 'NumberOfCores', '/value'], 6000)
    const match = /NumberOfCores=(\d+)/i.exec(wmic.stdout || '')
    if (wmic.ok && match) return { physicalCores: Number(match[1]), logicalCores }
  }
  return { physicalCores: null, logicalCores }
}

/**
 * Сводит ответ node-llama-cpp с данными nvidia-smi и ОС.
 *
 * Если GPU-бэкенд не поднялся, движок сообщает «CPU и 0 байт VRAM», хотя карта
 * физически есть. В этом случае берём имя и объём из nvidia-smi, чтобы панель
 * и пресет считались по реальной видеопамяти.
 */
function mergeHardware(hardware: AnyRec, processes: AnyRec, cpu: AnyRec): AnyRec {
  const devices: AnyRec[] = Array.isArray(processes?.gpuDevices) ? processes.gpuDevices : []
  const deviceTotal = devices.reduce((sum, device) => sum + (Number(device.totalBytes) || 0), 0)
  const deviceFree = devices.reduce((sum, device) => sum + (Number(device.freeBytes) || 0), 0)
  const deviceNames = devices.map((device) => String(device.name ?? '')).filter(Boolean)

  const accelerated = Boolean(hardware.gpuAccelerated)
  const vramTotalBytes = Number(hardware.vramTotalBytes ?? 0) || deviceTotal
  const vramFreeBytes = Number(hardware.vramFreeBytes ?? 0) || deviceFree || vramTotalBytes
  const gpuNames: string[] = Array.isArray(hardware.gpuNames) && hardware.gpuNames.length
    ? hardware.gpuNames
    : deviceNames

  return {
    ...hardware,
    gpuNames,
    gpuCount: gpuNames.length,
    vramTotalBytes,
    vramFreeBytes,
    vramUsedBytes: Number(hardware.vramUsedBytes ?? 0) || Math.max(0, vramTotalBytes - vramFreeBytes),
    physicalCores: cpu.physicalCores,
    logicalCores: cpu.logicalCores,
    cpuCores: cpu.logicalCores,
    gpuDetected: accelerated || gpuNames.length > 0 || vramTotalBytes > 0,
    gpuSource: accelerated ? 'engine' : deviceNames.length ? 'nvidia-smi' : 'none',
    devices,
  }
}

/** Кто сейчас занимает GPU и RAM: nvidia-smi + список процессов ОС. */
async function detectProcesses(): Promise<AnyRec> {
  const [gpuProcesses, gpuDevices, tasklist] = await Promise.all([
    runCommand(
      'nvidia-smi',
      ['--query-compute-apps=pid,process_name,used_memory', '--format=csv,noheader,nounits'],
      6000,
    ),
    runCommand(
      'nvidia-smi',
      ['--query-gpu=name,memory.total,memory.used,memory.free', '--format=csv,noheader,nounits'],
      6000,
    ),
    process.platform === 'win32'
      ? runCommand('tasklist', ['/FO', 'CSV', '/NH'], 10000)
      : runCommand('ps', ['-eo', 'pid,rss,comm', '--no-headers'], 10000),
  ])

  const gpu: AnyRec[] = []
  if (gpuProcesses.ok) {
    for (const line of gpuProcesses.stdout.split(/\r?\n/)) {
      const parts = line.split(',').map((part) => part.trim())
      if (parts.length < 3) continue
      const usedMb = Number(parts[2])
      if (!Number.isFinite(usedMb)) continue
      gpu.push({ pid: Number(parts[0]) || null, name: parts[1], usedBytes: usedMb * 1024 * 1024 })
    }
    gpu.sort((a, b) => Number(b.usedBytes) - Number(a.usedBytes))
  }

  const devices: AnyRec[] = []
  if (gpuDevices.ok) {
    for (const line of gpuDevices.stdout.split(/\r?\n/)) {
      const parts = line.split(',').map((part) => part.trim())
      if (parts.length < 4) continue
      devices.push({
        name: parts[0],
        totalBytes: (Number(parts[1]) || 0) * 1024 * 1024,
        usedBytes: (Number(parts[2]) || 0) * 1024 * 1024,
        freeBytes: (Number(parts[3]) || 0) * 1024 * 1024,
      })
    }
  }

  const ram: AnyRec[] = []
  if (tasklist.ok) {
    if (process.platform === 'win32') {
      for (const line of tasklist.stdout.split(/\r?\n/)) {
        const match = /^"([^"]*)","(\d+)","[^"]*","[^"]*","([^"]*)"/.exec(line.trim())
        if (!match) continue
        const kb = Number(match[3].replace(/[^\d]/g, ''))
        if (!Number.isFinite(kb)) continue
        ram.push({ name: match[1], pid: Number(match[2]), usedBytes: kb * 1024 })
      }
    } else {
      for (const line of tasklist.stdout.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/)
        if (parts.length < 3) continue
        ram.push({ name: parts.slice(2).join(' '), pid: Number(parts[0]), usedBytes: (Number(parts[1]) || 0) * 1024 })
      }
    }
    ram.sort((a, b) => Number(b.usedBytes) - Number(a.usedBytes))
  }

  return {
    gpu: gpu.slice(0, 6),
    gpuDevices: devices,
    ram: ram.slice(0, 8),
    nvidiaSmi: gpuProcesses.ok || gpuDevices.ok,
  }
}

function pickPreset(hardware: AnyRec): PresetId {
  const vramTotal = Number(hardware?.vramTotalBytes ?? 0)
  const gib = vramTotal / 1024 ** 3
  if (gib >= 11.5) return 'vram12'
  if (gib >= 7) return 'vram8'
  return 'potato'
}

/* ------------------------------------------------------------------ маршруты */

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      // /state отдаёт живые счётчики VRAM/RAM: кэшировать их нельзя, иначе
      // панель будет показывать занятую память после выгрузки модели.
      'cache-control': 'no-store',
    },
  })

const readBody = async (request: Request): Promise<AnyRec> => {
  const text = await request.text()
  if (text.length > MAX_BODY) throw new Error('тело запроса слишком большое')
  if (!text.trim()) return {}
  const parsed = JSON.parse(text)
  return parsed && typeof parsed === 'object' ? (parsed as AnyRec) : {}
}

const guard =
  (handler: (request: Request) => Promise<Response>) =>
  async (request: Request): Promise<Response> => {
    try {
      return await handler(request)
    } catch (error) {
      return json({ error: errorText(error) }, 500)
    }
  }

/* ---------------------------------------------------------------------- apply */

export const inject = ['llm']

export async function apply(ctx: AnyRec): Promise<void> {
  const settings = await loadSettings()
  const plugin = new LocalNodeLlm(ctx, settings)
  await plugin.prepareDirectories()
  plugin.applyEnvironment()

  ctx.effect(() => () => plugin.dispose())

  const adapter = new LocalNodeLlmAdapter(plugin)
  const handle = ctx.llm.registerAdapter([PROVIDER], adapter)
  // `providerInfo()` читается только при регистрации, поэтому смену языка
  // применяем перерегистрацией маршрутов: replace() заново отдаёт название
  // провайдера и сам публикует llm/adapters-updated.
  plugin.refreshAdapter = () => handle.replace([PROVIDER])
  ctx.effect(() => () => {
    try {
      handle()
    } catch {
      /* уже снят */
    }
  })

  const routes = [
    { path: `${API_PREFIX}/state`, methods: ['GET'], fetch: guard(async () => json(await plugin.state())) },
    {
      // Руководство для вкладки «Документация»: markdown читается с диска
      // при каждом открытии вкладки, поэтому правка docs/DETAIL.md видна без
      // пересборки и перезапуска DSH.
      path: `${API_PREFIX}/docs`,
      methods: ['GET'],
      fetch: guard(async (request: Request) => {
        const lang = new URL(request.url).searchParams.get('lang')
        return json(await plugin.docs(lang))
      }),
    },
    {
      path: `${API_PREFIX}/settings`,
      methods: ['POST'],
      fetch: guard(async (request: Request) => json(await plugin.save(await readBody(request)))),
    },
    { path: `${API_PREFIX}/detect`, methods: ['POST'], fetch: guard(async () => json(await plugin.detect())) },
    {
      // Клиент сообщает активную локаль DSH: по ней локализуются название
      // провайдера и единицы размера в списке моделей чата.
      path: `${API_PREFIX}/lang`,
      methods: ['POST'],
      fetch: guard(async (request: Request) => {
        const payload = await readBody(request)
        return json({ ok: true, lang: plugin.setClientLang(payload.lang) })
      }),
    },
    {
      path: `${API_PREFIX}/browse`,
      methods: ['GET'],
      fetch: guard(async (request: Request) =>
        json(await plugin.browse(new URL(request.url).searchParams.get('path'))),
      ),
    },
    {
      path: `${API_PREFIX}/estimate`,
      methods: ['POST'],
      fetch: guard(async (request: Request) => json(await plugin.estimateOne(await readBody(request)))),
    },
    {
      path: `${API_PREFIX}/estimates`,
      methods: ['POST'],
      fetch: guard(async (request: Request) => {
        const payload = await readBody(request)
        const items = Array.isArray(payload.items) ? (payload.items as AnyRec[]) : []
        return json(await plugin.estimateMany(items))
      }),
    },
    {
      path: `${API_PREFIX}/plan`,
      methods: ['POST'],
      fetch: guard(async (request: Request) => json(await plugin.planOne(await readBody(request)))),
    },
    {
      path: `${API_PREFIX}/hf/search`,
      methods: ['GET'],
      fetch: guard(async (request: Request) => {
        const params = new URL(request.url).searchParams
        return json(
          await plugin.hfSearch(params.get('q') ?? '', {
            minB: params.get('min'),
            maxB: params.get('max'),
            sort: params.get('sort'),
          }),
        )
      }),
    },
    {
      path: `${API_PREFIX}/hf/repo`,
      methods: ['GET'],
      fetch: guard(async (request: Request) => {
        const repo = new URL(request.url).searchParams.get('repo') ?? ''
        const found = await plugin.hfRepoFiles(repo)
        return json(found ? { ok: true, ...found } : { ok: false, error: `Репозиторий ${repo} без GGUF-файлов` })
      }),
    },
    {
      path: `${API_PREFIX}/download`,
      methods: ['POST'],
      fetch: guard(async (request: Request) => {
        const payload = await readBody(request)
        return json(plugin.startDownload(payload))
      }),
    },
    {
      path: `${API_PREFIX}/download/cancel`,
      methods: ['POST'],
      fetch: guard(async (request: Request) => {
        const payload = await readBody(request)
        return json(plugin.cancelDownload(String(payload.id ?? '')))
      }),
    },
    { path: `${API_PREFIX}/downloads`, methods: ['GET'], fetch: guard(async () => json({ downloads: [...plugin.downloadsOf()] })) },
    {
      path: `${API_PREFIX}/cuda/status`,
      methods: ['GET'],
      fetch: guard(async () => json({ ok: true, cuda: plugin.cudaStatus() })),
    },
    {
      path: `${API_PREFIX}/cuda/install`,
      methods: ['POST'],
      fetch: guard(async (request: Request) => json(plugin.cudaInstall(await readBody(request)))),
    },
    {
      path: `${API_PREFIX}/cuda/cancel`,
      methods: ['POST'],
      fetch: guard(async () => json(plugin.cudaCancel())),
    },
    {
      path: `${API_PREFIX}/cuda/scan`,
      methods: ['POST'],
      fetch: guard(async (request: Request) => json(await plugin.cudaScan(await readBody(request)))),
    },
    {
      path: `${API_PREFIX}/cuda/use`,
      methods: ['POST'],
      fetch: guard(async (request: Request) => json(await plugin.cudaUse(await readBody(request)))),
    },
    { path: `${API_PREFIX}/rescan`, methods: ['POST'], fetch: guard(async () => {
      const models = await plugin.rescan()
      plugin.notifyModels()
      return json({ models })
    }) },
    {
      // Удаление установленной модели: выгрузка из воркера, удаление файла
      // (и опустевшей подпапки), сброс выбора, свежее состояние в ответе.
      path: `${API_PREFIX}/delete`,
      methods: ['POST'],
      fetch: guard(async (request: Request) => json(await plugin.deleteModel(await readBody(request)))),
    },
    {
      // Выгрузка модели из VRAM по требованию: освобождает память, не удаляя
      // файл. Ответ содержит свежее состояние, поэтому панель обновляется
      // одним запросом.
      path: `${API_PREFIX}/unload`,
      methods: ['POST'],
      fetch: guard(async () => json(await plugin.unloadNow())),
    },
    /* ---- мультимодальность ---- */
    {
      // Кандидаты в проекторы и текущее решение для модели: файл, размер,
      // модальности и причины, по которым файл не подошёл.
      path: `${API_PREFIX}/mmproj`,
      methods: ['GET'],
      fetch: guard(async (request: Request) => {
        const modelId = new URL(request.url).searchParams.get('model') ?? ''
        const models = await plugin.listModels()
        const model = models.find((entry) => entry.id === modelId) ?? models[0]
        if (!model) return json({ ok: false, error: 'В каталоге нет моделей' })
        const selection = await plugin.mmprojSelection(model)
        return json({ ok: true, modelId: model.id, ...selection })
      }),
    },
    {
      path: `${API_PREFIX}/mmproj/info`,
      methods: ['POST'],
      fetch: guard(async (request: Request) => json(await plugin.projectorInfo(await readBody(request)))),
    },
    {
      path: `${API_PREFIX}/mmproj/select`,
      methods: ['POST'],
      fetch: guard(async (request: Request) => json(await plugin.selectProjector(await readBody(request)))),
    },
    {
      // Скачивание проектора из того же репозитория Hugging Face: общий
      // механизм загрузок, но с `kind: 'mmproj'`.
      path: `${API_PREFIX}/mmproj/download`,
      methods: ['POST'],
      fetch: guard(async (request: Request) => {
        const payload = await readBody(request)
        return json(plugin.startDownload({ ...payload, kind: 'mmproj' }))
      }),
    },
    {
      // Полный расчёт ресурсов: VRAM, RAM, KV-кеш, проектор, медиа и контекст.
      path: `${API_PREFIX}/resources`,
      methods: ['GET'],
      fetch: guard(async (request: Request) => {
        const modelId = new URL(request.url).searchParams.get('model') ?? ''
        const models = await plugin.listModels()
        const model = models.find((entry) => entry.id === modelId) ?? models[0]
        if (!model) return json({ ok: false, error: 'В каталоге нет моделей' })
        return json({ ok: true, ...(await plugin.resourcesFor(model)) })
      }),
    },
    {
      path: `${API_PREFIX}/multimodal/engine`,
      methods: ['POST'],
      fetch: guard(async (request: Request) => json(plugin.engineInstall(await readBody(request)))),
    },
    {
      path: `${API_PREFIX}/multimodal/engine/cancel`,
      methods: ['POST'],
      fetch: guard(async () => json(plugin.engineCancel())),
    },
    {
      path: `${API_PREFIX}/multimodal/engine/remove`,
      methods: ['POST'],
      fetch: guard(async () => json(await plugin.engineRemove())),
    },
    {
      path: `${API_PREFIX}/multimodal/status`,
      methods: ['GET'],
      fetch: guard(async () => {
        const [engine, server] = await Promise.all([plugin.engineState(), plugin.bridge.serverStatus()])
        return json({ ok: true, engine, server })
      }),
    },
    {
      // Предзагрузка и подтверждение готовности: «Ready» появляется только
      // после того, как сервер реально поднялся с проектором.
      path: `${API_PREFIX}/multimodal/load`,
      methods: ['POST'],
      fetch: guard(async (request: Request) => json(await plugin.loadModel(await readBody(request)))),
    },
    {
      path: `${API_PREFIX}/multimodal/unload`,
      methods: ['POST'],
      fetch: guard(async () => {
        const result = await plugin.bridge.serverStop()
        return json({ ok: true, ...result, state: await plugin.state() })
      }),
    },
  ]

  ctx.inject(['connection'], (scope: AnyRec) => {
    for (const route of routes) {
      scope.effect(
        () => scope.connection.fetch.register({ ...route, requestBody: 'buffered' }),
        `local-node-llm: ${route.path}`,
      )
    }
  })
}

function detectImageMime(data: Uint8Array): string | null {
  if (
    data.byteLength >= 12 &&
    data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 &&
    data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50
  ) return 'image/webp'
  if (
    data.byteLength >= 8 &&
    data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 &&
    data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
  ) return 'image/png'
  if (data.byteLength >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.byteLength >= 4 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38) return 'image/gif'
  if (data.byteLength >= 2 && data[0] === 0x42 && data[1] === 0x4d) return 'image/bmp'
  return null
}

let webpDecoderPromise: Promise<(buf: ArrayBuffer) => Promise<{ width: number; height: number; data: Uint8ClampedArray }>> | null = null

async function getWebpDecoder() {
  if (!webpDecoderPromise) {
    webpDecoderPromise = (async () => {
      const { readFile } = await import('node:fs/promises')
      const { dirname, join } = await import('node:path')
      const { createRequire } = await import('node:module')
      const { fileURLToPath } = await import('node:url')
      const decId = '@jsquash/webp/decode.js'
      const decMod: any = await import(decId)
      const metaResolve = (import.meta as unknown as { resolve?: (id: string) => string }).resolve
      let decEntryPath: string
      if (typeof metaResolve === 'function') {
        const resolved = metaResolve(decId)
        decEntryPath = resolved.startsWith('file://') ? fileURLToPath(resolved) : resolved
      } else {
        decEntryPath = createRequire(import.meta.url).resolve(decId)
      }
      const candidates = [
        join(dirname(decEntryPath), 'codec', 'dec', 'webp_dec.wasm'),
        join(dirname(decEntryPath), '..', 'codec', 'dec', 'webp_dec.wasm'),
      ]
      let wasmBytes: Uint8Array | null = null
      for (const p of candidates) {
        try {
          wasmBytes = new Uint8Array(await readFile(p))
          break
        } catch {}
      }
      if (!wasmBytes) throw new Error(`Не найден webp_dec.wasm рядом с ${decEntryPath}`)
      const wasmApi = (globalThis as any).WebAssembly
      const wasmModule = await wasmApi.compile(wasmBytes)
      await decMod.init(wasmModule)
      return decMod.default
    })().catch((err) => {
      webpDecoderPromise = null
      throw err
    })
  }
  return webpDecoderPromise
}

const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
})()

function pngCrc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = PNG_CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.byteLength, false)
  out[4] = type.charCodeAt(0)
  out[5] = type.charCodeAt(1)
  out[6] = type.charCodeAt(2)
  out[7] = type.charCodeAt(3)
  out.set(data, 8)
  const crc = pngCrc32(out.subarray(4, 8 + data.byteLength))
  view.setUint32(8 + data.byteLength, crc, false)
  return out
}

async function webpToPng(webpBytes: Uint8Array): Promise<Uint8Array> {
  const decode = await getWebpDecoder()
  const ab = webpBytes.slice().buffer as ArrayBuffer
  const img = await decode(ab)
  if (!img || !img.width || !img.height || !img.data) {
    throw new Error('Не удалось декодировать WebP-изображение')
  }
  const { deflateSync } = await import('node:zlib')
  const { width, height, data: rgba } = img
  const rowBytes = width * 4
  const raw = new Uint8Array(height * (1 + rowBytes))
  for (let y = 0; y < height; y++) {
    const dst = y * (1 + rowBytes)
    const src = y * rowBytes
    raw[dst] = 0
    raw.set(rgba.subarray(src, src + rowBytes), dst + 1)
  }
  const ihdr = new Uint8Array(13)
  const iv = new DataView(ihdr.buffer)
  iv.setUint32(0, width, false)
  iv.setUint32(4, height, false)
  ihdr[8] = 8
  ihdr[9] = 6
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const c1 = pngChunk('IHDR', ihdr)
  const c2 = pngChunk('IDAT', new Uint8Array(deflateSync(raw)))
  const c3 = pngChunk('IEND', new Uint8Array(0))
  const png = new Uint8Array(sig.length + c1.length + c2.length + c3.length)
  let off = 0
  for (const part of [sig, c1, c2, c3]) {
    png.set(part, off)
    off += part.length
  }
  return png
}