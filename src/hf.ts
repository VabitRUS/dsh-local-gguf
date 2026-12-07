/**
 * Поиск GGUF-моделей на Hugging Face: фильтры «как на сайте HF».
 *
 * Модуль намеренно не зависит от DSH: только `fetch` и разбор ответов API.
 * Хост берёт отсюда URL, заголовки и готовый список репозиториев, а тесты
 * могут вызывать `hfSearchModels` напрямую против живого API.
 *
 * Ключевой факт про API: у GGUF-репозиториев нет `safetensors.parameters`
 * (там лежат только `.gguf`-файлы), зато HF отдаёт поле `gguf.total` —
 * точное число параметров, прочитанное из заголовка файла. Поэтому
 * `num_parameters` в запросе работает не для всех репозиториев, и диапазон
 * всегда проверяется ещё и локально по `gguf.total`.
 */

const HF_API = 'https://huggingface.co/api'
const HF_SITE = 'https://huggingface.co'

/** Сортировка, которую понимает API (у сайта «trending» — это `trendingScore`). */
export type HfSort = 'trending' | 'downloads'

export interface HfSearchOptions {
  query: string
  /** Нижняя граница параметров в миллиардах (включительно). */
  minB?: number | null
  /** Верхняя граница параметров в миллиардах (включительно). */
  maxB?: number | null
  sort?: HfSort
  /** Сколько карточек нужно после локальной фильтрации. */
  wanted?: number
}

export interface HfSearchHit {
  repo: string
  label: string
  downloads: number
  likes: number
  /** Параметры в миллиардах, как их показывает HF (2.03 → 2, 1.54 → 1.5). */
  paramsB: number | null
  /** Готовая подпись для карточки: «1.5B», «4B», «27B», «750M». */
  paramsLabel: string | null
  contextLength: number | null
}

export interface HfSearchResult {
  hits: HfSearchHit[]
  /** Реальный URL запроса: его видно в ошибках и логах. */
  url: string
  /** Диапазон, который реально ушёл в API (null — без ограничения). */
  minB: number | null
  maxB: number | null
  sort: HfSort
  /** Сколько репозиториев API отдал до локальной фильтрации. */
  fetched: number
}

export interface HfFile {
  name: string
  size: number
  quant: string
}

export interface HfRepo {
  repo: string
  label: string
  downloads: number
  likes: number
  quants: HfFile[]
  /**
   * Мультимодальные проекторы того же репозитория (`mmproj-*.gguf`).
   * Раньше они отбрасывались как «не модель»; теперь каталог умеет их
   * находить и скачивать отдельно, не смешивая с квантами весов.
   */
  mmproj?: { name: string; size: number }[]
  paramsB: number | null
  paramsLabel: string | null
  contextLength: number | null
}

export function hfResolveUrl(repo: string, file: string): string {
  const encoded = file
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/')
  return `${HF_SITE}/${repo}/resolve/main/${encoded}?download=true`
}

/** `/api/models/{repo}?blobs=true`: файлы с размерами и GGUF-метаданные. */
export function hfModelInfoUrl(repo: string): string {
  const encoded = String(repo ?? '')
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/')
  return `${HF_API}/models/${encoded}?blobs=true`
}

/** Ссылка на поиск HF для случая, когда скачивать нечего. */
export function hfSearchPageUrl(query: string, minB?: number | null, maxB?: number | null): string {
  const params = new URLSearchParams()
  params.set('search', query)
  params.set('filter', 'gguf')
  const low = minB == null ? null : Number(minB)
  const high = maxB == null ? null : Number(maxB)
  if (low != null || high != null) params.set('num_parameters', numParametersValue(low, high))
  return `${HF_SITE}/models?${params.toString()}`
}

export function hfHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'user-agent': 'dsh-local-node-llm/0.1.0',
    accept: 'application/json',
  }
  const token = process.env.HF_TOKEN || process.env.HUGGING_FACE_HUB_TOKEN
  if (token) headers.authorization = `Bearer ${token}`
  return headers
}

export async function hfJson<T>(url: string, timeoutMs = 20000): Promise<T> {
  const response = await fetch(url, { headers: hfHeaders(), signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`Hugging Face: HTTP ${response.status} ${response.statusText}`)
  return (await response.json()) as T
}

/**
 * Файлы, которые не являются весами запускаемой модели.
 *
 * Отбрасываются ровно четыре класса «фейковых» `.gguf`:
 *  - `mmproj` — проектор мультимодальности, без основной модели бесполезен;
 *  - MTP-головы (`mtp-…gguf`) — спекулятивное декодирование, не самостоятельная модель;
 *  - `imatrix` — калибровочные матрицы для квантования (`…imatrix…gguf`),
 *    они весят мегабайты и llama.cpp не загружает их как модель;
 *  - части многофайловых сплитов (`…-00001-of-00004.gguf`) — запускается
 *    только цельный одиночный файл, шард сам по себе не грузится.
 *
 * В списках поиска и в каталоге установленных моделей должны оставаться
 * только цельные запускаемые файлы.
 */
export function isIgnorableGguf(name: string): boolean {
  if (!/\.gguf$/i.test(name)) return true
  if (/mmproj/i.test(name)) return true
  if (/^mtp[-/]/i.test(name) || /(^|\/)mtp[-_.]/i.test(name)) return true
  // imatrix-калибровка: имя содержит отдельное слово `imatrix` в любом регистре.
  if (/(^|[\\/_-])imatrix/i.test(name)) return true
  // Части сплита в каноническом виде `-00001-of-00004.gguf` (и любые 5-значные).
  if (/-\d{5}-of-\d{5}\.gguf$/i.test(name) || /\d{5}-of-\d{5}/.test(name)) return true
  return false
}

/* ------------------------------------------------------------- параметры */

/** Миллиарды → подпись в стиле HF: «1.5B», «4B», «27B», «750M». */
export function formatParamsLabel(billions: number | null | undefined): string | null {
  const value = Number(billions)
  if (!Number.isFinite(value) || value <= 0) return null
  // 0.9999B — это «1B», а не «1000M»: подпись не должна выглядеть крупнее.
  if (value < 0.995) return `${Math.round(value * 1000)}M`
  if (value >= 10) return `${Math.round(value)}B`
  const rounded = Math.round(value * 10) / 10
  return `${rounded}B`
}

/**
 * «Номинальные» параметры для сравнения с фильтром.
 *
 * Точное число из `gguf.total` — 2 031 744 512 (2.03B), но и HF, и автор
 * модели называют её «2B». Сравнивать фильтр «до 2B» с 2.03 напрямую нельзя:
 * модель выпадет. Поэтому округляем так же, как подпись на карточке.
 */
export function nominalParamsB(billions: number | null | undefined): number | null {
  const value = Number(billions)
  if (!Number.isFinite(value) || value <= 0) return null
  if (value >= 10) return Math.round(value)
  if (value >= 1) return Math.round(value * 10) / 10
  return Math.round(value * 100) / 100
}

/** Размер из имени репозитория: `Qwen2.5-Coder-1.5B-Instruct-GGUF` → 1.5. */
export function paramsBFromName(name: string): number | null {
  const text = String(name ?? '')
  if (!text) return null
  // Сначала ищем «N B» рядом с границей слова, затем MoE-формы вида «8x7B».
  const matches = [...text.matchAll(/(?<![\d.])(\d+(?:[.,]\d+)?)\s*[bB](?![a-zA-Z0-9])/g)]
  if (matches.length) {
    const values = matches
      .map((match) => Number(String(match[1]).replace(',', '.')))
      .filter((value) => Number.isFinite(value) && value > 0 && value < 2000)
    if (values.length) return Math.max(...values)
  }
  const moe = /(\d+)\s*[x×]\s*(\d+(?:\.\d+)?)\s*[bB](?![a-zA-Z0-9])/.exec(text)
  if (moe) {
    const total = Number(moe[1]) * Number(moe[2])
    if (Number.isFinite(total) && total > 0) return total
  }
  return null
}

/**
 * Число параметров только из метаданных ответа API.
 *
 * `gguf.total` — точное значение из заголовка GGUF (есть у всех GGUF-репо),
 * `safetensors.total` — запасной вариант для репозиториев с обоими форматами.
 */
export function metadataParamsB(info: any): number | null {
  const total = Number(info?.gguf?.total ?? info?.safetensors?.total ?? 0)
  if (Number.isFinite(total) && total > 0) return total / 1e9
  return null
}

/** Метаданные, а при их отсутствии — число из имени репозитория. */
export function paramsBFromModelInfo(info: any): number | null {
  const metadata = metadataParamsB(info)
  if (metadata != null) return metadata
  return paramsBFromName(String(info?.id ?? info?.modelId ?? ''))
}

/**
 * Итоговое число параметров для фильтра и тега.
 *
 * `gguf.total` описывает файл, а не обязательно модель: у репозиториев с
 * MTP-головой, LoRA-адаптером или единственным shard'ом там стоят сотни
 * мегабайт. Если имя репозитория обещает заметно больше (например
 * «…-27B-…-MTP-GGUF» с 1.9B в метаданных), доверяем имени — иначе фильтр
 * «до 2B» показывает 27B-модели.
 */
export function effectiveParamsB(metadataB: number | null, nameB: number | null): number | null {
  if (metadataB == null) return nameB
  if (nameB == null) return metadataB
  return nameB > metadataB * 1.5 ? nameB : metadataB
}

/** Мельче этого — не модель, а адаптер, голова или мусорные метаданные. */
const MIN_MODEL_PARAMS_B = 0.02

/** Значение `num_parameters` в формате API: `min:0,max:5B`. */
function numParametersValue(minB: number | null, maxB: number | null): string {
  const min = minB != null && minB > 0 ? `${trimNumber(minB)}B` : '0'
  const max = maxB != null && maxB > 0 ? `${trimNumber(maxB)}B` : '1000B'
  return `min:${min},max:${max}`
}

function trimNumber(value: number): string {
  return String(Math.round(value * 100) / 100)
}

function clampRange(value: unknown): number | null {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return null
  return Math.min(2000, Math.max(0.05, Math.round(parsed * 100) / 100))
}

/** Нормализует фильтры из UI: пустые поля → без ограничения. */
export function normalizeHfFilters(filters: any): {
  minB: number | null
  maxB: number | null
  sort: HfSort
} {
  let minB = clampRange(filters?.minB)
  let maxB = clampRange(filters?.maxB)
  if (minB != null && maxB != null && minB > maxB) {
    const swap = minB
    minB = maxB
    maxB = swap
  }
  const sort: HfSort = filters?.sort === 'downloads' ? 'downloads' : 'trending'
  return { minB, maxB, sort }
}

/* ----------------------------------------------------------------- поиск */

/**
 * Один запрос к `/api/models` с фильтром `gguf`, сортировкой и диапазоном.
 *
 * `num_parameters` уходит в API (он полезен репозиториям с safetensors), но
 * окончательное решение принимает локальная проверка по `gguf.total`: у
 * GGUF-репо сервер этот фильтр игнорирует.
 */
export async function hfSearchModels(options: HfSearchOptions): Promise<HfSearchResult> {
  const query = String(options.query ?? '').trim()
  const { minB, maxB, sort } = normalizeHfFilters(options)
  const wanted = Math.min(20, Math.max(1, Math.round(Number(options.wanted) || 10)))

  if (!query) {
    return { hits: [], url: '', minB, maxB, sort, fetched: 0 }
  }

  const params = new URLSearchParams()
  params.set('search', query)
  // Строго только GGUF-репозитории: safetensors-репозитории отсекаются сервером.
  params.set('filter', 'gguf')
  params.set('sort', sort === 'downloads' ? 'downloads' : 'trendingScore')
  params.set('direction', '-1')
  // Берём с запасом: часть репозиториев отсеется локально по параметрам.
  params.set('limit', String(Math.min(100, wanted * 4)))
  params.append('expand[]', 'gguf')
  params.append('expand[]', 'safetensors')
  if (minB != null || maxB != null) params.set('num_parameters', numParametersValue(minB, maxB))

  const url = `${HF_API}/models?${params.toString()}`
  let list: any[]
  try {
    list = await hfJson<any[]>(url)
  } catch (error) {
    // Старые сборки API не знают `trendingScore`: не роняем поиск, а
    // переключаемся на проверенную сортировку по загрузкам.
    if (sort === 'trending') {
      const fallback = new URLSearchParams(params)
      fallback.set('sort', 'downloads')
      const retryUrl = `${HF_API}/models?${fallback.toString()}`
      list = await hfJson<any[]>(retryUrl)
      return collect(list, { url: retryUrl, minB, maxB, sort: 'downloads', wanted })
    }
    throw error
  }

  return collect(list, { url, minB, maxB, sort, wanted })
}

function collect(
  list: any[],
  context: { url: string; minB: number | null; maxB: number | null; sort: HfSort; wanted: number },
): HfSearchResult {
  const rows = Array.isArray(list) ? list : []
  const hits: HfSearchHit[] = []

  for (const raw of rows) {
    const repo = String(raw?.id ?? raw?.modelId ?? '')
    if (!repo) continue
    const exact = effectiveParamsB(metadataParamsB(raw), paramsBFromName(repo))
    // Адаптеры, MTP-головы и мусорные метаданные не должны попадать в список.
    if (exact != null && exact < MIN_MODEL_PARAMS_B) continue
    const nominal = nominalParamsB(exact)
    if (!matchesRange(nominal, context.minB, context.maxB)) continue
    hits.push({
      repo,
      label: String(raw?.cardData?.model_name ?? raw?.modelId ?? repo.split('/').pop() ?? repo),
      downloads: Number(raw?.downloads ?? 0) || 0,
      likes: Number(raw?.likes ?? 0) || 0,
      paramsB: nominal,
      paramsLabel: formatParamsLabel(exact),
      contextLength: Number(raw?.gguf?.context_length ?? 0) || null,
    })
    if (hits.length >= context.wanted) break
  }

  return { hits, url: context.url, minB: context.minB, maxB: context.maxB, sort: context.sort, fetched: rows.length }
}

function matchesRange(paramsB: number | null, minB: number | null, maxB: number | null): boolean {
  if (minB == null && maxB == null) return true
  // Без метаданных нельзя утверждать, что модель попадает в диапазон.
  if (paramsB == null) return false
  const epsilon = 0.001
  if (minB != null && paramsB < minB - epsilon) return false
  if (maxB != null && paramsB > maxB + epsilon) return false
  return true
}
