import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const ENGINE_VERSION = '3.22.4'

export function engineEntry(dir: string): string {
  return path.join(dir, 'node_modules', 'node-llama-cpp', 'dist', 'index.js')
}
export function engineImportUrl(dir: string): string {
  return pathToFileURL(engineEntry(dir)).href
}
export function installedEngineVersion(dir: string): string | null {
  try {
    const p = path.join(dir, 'node_modules', 'node-llama-cpp', 'package.json')
    return JSON.parse(readFileSync(p, 'utf8')).version ?? null
  } catch {
    return null
  }
}
export function isEngineReady(dir: string): boolean {
  return existsSync(engineEntry(dir)) && installedEngineVersion(dir) === ENGINE_VERSION
}

let pending: Promise<void> | null = null

/** Ставит node-llama-cpp в отдельную папку БЕЗ postinstall-скриптов. */
export function ensureEngine(dir: string, onLog: (line: string) => void = () => {}): Promise<void> {
  if (isEngineReady(dir)) return Promise.resolve()
  if (pending) return pending

  pending = new Promise<void>((resolve, reject) => {
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'dsh-local-gguf-engine', private: true, version: '0.0.0' }, null, 2),
      )
    } catch (e) {
      return reject(e)
    }
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.NODE_OPTIONS
    const args = ['install', `node-llama-cpp@${ENGINE_VERSION}`, '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock']
    onLog(`npm ${args.join(' ')}  (cwd: ${dir})`)
    const child = spawn('npm', args, { cwd: dir, env, shell: true, windowsHide: true })
    const tail: string[] = []
    const feed = (b: Buffer) => {
      for (const line of String(b).split(/\r?\n/)) {
        if (!line.trim()) continue
        tail.push(line)
        if (tail.length > 30) tail.shift()
        onLog(line)
      }
    }
    child.stdout?.on('data', feed)
    child.stderr?.on('data', feed)
    child.on('error', (e) => reject(new Error(`Не удалось запустить npm (нужен Node.js с npm): ${e.message}`)))
    child.on('exit', (code) => {
      if (code === 0 && isEngineReady(dir)) resolve()
      else reject(new Error(`Установка движка не удалась (npm exit ${code}):\n${tail.join('\n')}`))
    })
  }).finally(() => { pending = null })

  return pending
}