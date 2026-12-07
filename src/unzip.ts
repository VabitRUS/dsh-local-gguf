/**
 * Минимальный ZIP-распаковщик без внешних зависимостей.
 *
 * Нужен ровно для одного: распаковать официальный архив `llama-server` из
 * релизов llama.cpp на Windows. Пакеты `unzipper`/`adm-zip` тянут дерево
 * зависимостей ради одной операции, а `PowerShell Expand-Archive` недоступен
 * в ConstrainedLanguage и зависит от локали. Формат ZIP (без Zip64) читается
 * центральным каталогом: он лежит в конце файла и содержит точные смещения,
 * поэтому весь архив в память не загружается — читается только нужный кусок.
 */
import { mkdir, open, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { inflateRawSync } from 'node:zlib'

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
const MAX_COMMENT = 0xffff

export interface UnzipEntry {
  /** Относительный путь внутри архива (нормализованные прямые слэши). */
  name: string
  /** Размер распакованных данных. */
  size: number
}

interface CentralEntry {
  name: string
  method: number
  compressedSize: number
  size: number
  localOffset: number
}

/**
 * Ищет End Of Central Directory: он всегда в хвосте файла, но перед ним может
 * лежать комментарий архива произвольной длины (до 65535 байт).
 */
function findEocd(buffer: Buffer): number {
  const start = Math.max(0, buffer.length - MAX_COMMENT - 22)
  for (let offset = buffer.length - 22; offset >= start; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset
  }
  return -1
}

/** Отбрасывает небезопасные имена: абсолютные пути, `..` и диски Windows. */
function safeEntryName(raw: string): string | null {
  const normalized = raw.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!normalized || normalized.endsWith('/')) return null
  if (/^[a-zA-Z]:/.test(normalized)) return null
  const parts = normalized.split('/')
  if (parts.some((part) => part === '..' || part === '')) return null
  return parts.join('/')
}

async function readCentralDirectory(
  handle: Awaited<ReturnType<typeof open>>,
  size: number,
): Promise<CentralEntry[]> {
  const tailLength = Math.min(size, MAX_COMMENT + 22 + 4096)
  const tail = Buffer.alloc(tailLength)
  await handle.read(tail, 0, tailLength, size - tailLength)
  const eocd = findEocd(tail)
  if (eocd < 0) throw new Error('ZIP: не найден End Of Central Directory (файл повреждён или это не ZIP)')

  const entryCount = tail.readUInt16LE(eocd + 10)
  const directorySize = tail.readUInt32LE(eocd + 12)
  const directoryOffset = tail.readUInt32LE(eocd + 16)
  if (directoryOffset === 0xffffffff || directorySize === 0xffffffff) {
    throw new Error('ZIP: архивы Zip64 не поддерживаются этим распаковщиком')
  }

  const directory = Buffer.alloc(directorySize)
  await handle.read(directory, 0, directorySize, directoryOffset)

  const entries: CentralEntry[] = []
  let cursor = 0
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > directory.length) break
    if (directory.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) break
    const flags = directory.readUInt16LE(cursor + 8)
    const method = directory.readUInt16LE(cursor + 10)
    const compressedSize = directory.readUInt32LE(cursor + 20)
    const sizeValue = directory.readUInt32LE(cursor + 24)
    const nameLength = directory.readUInt16LE(cursor + 28)
    const extraLength = directory.readUInt16LE(cursor + 30)
    const commentLength = directory.readUInt16LE(cursor + 32)
    const localOffset = directory.readUInt32LE(cursor + 42)
    const name = directory.toString('utf8', cursor + 46, cursor + 46 + nameLength)
    cursor += 46 + nameLength + extraLength + commentLength
    // Шифрование (бит 0) в релизных архивах не встречается, распаковать нечем.
    if (flags & 0x1) continue
    if (compressedSize === 0xffffffff || sizeValue === 0xffffffff) {
      throw new Error('ZIP: архивы Zip64 не поддерживаются этим распаковщиком')
    }
    entries.push({ name, method, compressedSize, size: sizeValue, localOffset })
  }
  return entries
}

/**
 * Распаковывает архив в `targetDir` и возвращает список файлов.
 *
 * Записи каталогов и симлинки пропускаются: в релизах llama.cpp их нет, а
 * распаковка ссылки на произвольный путь — лишняя дыра в безопасности.
 */
export async function extractZip(archive: string, targetDir: string): Promise<UnzipEntry[]> {
  const handle = await open(archive, 'r')
  const written: UnzipEntry[] = []
  try {
    const stat = await handle.stat()
    const entries = await readCentralDirectory(handle, stat.size)
    for (const entry of entries) {
      const name = safeEntryName(entry.name)
      if (!name) continue
      if (entry.method !== 0 && entry.method !== 8) {
        throw new Error(`ZIP: метод сжатия ${entry.method} не поддерживается (${name})`)
      }

      const localHeader = Buffer.alloc(30)
      await handle.read(localHeader, 0, 30, entry.localOffset)
      if (localHeader.readUInt32LE(0) !== LOCAL_SIGNATURE) {
        throw new Error(`ZIP: повреждён локальный заголовок ${name}`)
      }
      const dataOffset =
        entry.localOffset + 30 + localHeader.readUInt16LE(26) + localHeader.readUInt16LE(28)
      const raw = Buffer.alloc(entry.compressedSize)
      if (entry.compressedSize > 0) await handle.read(raw, 0, entry.compressedSize, dataOffset)
      const data = entry.method === 0 ? raw : inflateRawSync(raw)

      const destination = path.join(targetDir, ...name.split('/'))
      await mkdir(path.dirname(destination), { recursive: true })
      await writeFile(destination, data)
      written.push({ name, size: data.length })
    }
  } finally {
    await handle.close()
  }
  return written
}
