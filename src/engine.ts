import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const ENGINE_VERSION = '3.22.4'
export const ENGINE_REGISTRIES = ['https://registry.npmjs.org', 'https://registry.npmmirror.com']
const ATTEMPT_TIMEOUT_MS = 10 * 60 * 1000

export type EngineState = {
  state: 'idle' | 'installing' | 'ready' | 'failed'
  registry?: string
  error?: string
  tail: string[]
}
const status: EngineState = { state: 'idle', tail: [] }
export function engineStatus(): EngineState {
  return { ...status, tail: [...status.tail] }
}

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

function note(dir: string, line: string, onLog: (l: string) => void): void {
  status.tail.push(line)
  if (status.tail.length > 40) status.tail.shift()
  try {
    appendFileSync(path.join(dir, 'install.log'), line + '\n')
  } catch {
    /* лог необязателен */
  }
  onLog(line)
}

function runNpm(dir: string, registry: string, onLog: (l: string) => void): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.NODE_OPTIONS
    env.NODE_LLAMA_CPP_POSTINSTALL = 'auto'
    env.npm_config_ignore_scripts = 'false'

    const inheritedPath = env.PATH ?? env.Path ?? ''
    const pathEntries = inheritedPath.split(path.delimiter).filter(Boolean)

    const npmSearchDirs = [
      ...pathEntries,
      path.dirname(process.execPath),
      path.join(env.ProgramFiles || 'C:\\Program Files', 'nodejs'),
      env['ProgramFiles(x86)'] ? path.join(env['ProgramFiles(x86)'], 'nodejs') : '',
      env.APPDATA ? path.join(env.APPDATA, 'npm') : '',
    ].filter(Boolean)

    const npmDir = npmSearchDirs.find((candidate) =>
      existsSync(path.join(candidate, 'npm.cmd')),
    )

    if (npmDir) {
      env.PATH = [npmDir, ...pathEntries].join(path.delimiter)
    } else if (process.platform === 'win32') {
      throw new Error('npm.cmd не найден. Проверьте установку Node.js и PATH.')
    }

    const shellPath: string | false = process.platform === 'win32'
      ? (env.ComSpec && existsSync(env.ComSpec)
          ? env.ComSpec
          : path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'))
      : false

    if (shellPath && !existsSync(shellPath)) {
      throw new Error(`Windows shell not found: ${shellPath}`)
    }

    if (shellPath) env.ComSpec = shellPath
    env.NODE_LLAMA_CPP_POSTINSTALL = 'auto'
    env.npm_config_ignore_scripts = 'false'

    const inheritedPath = env.PATH ?? env.Path ?? ''
    const pathEntries = inheritedPath.split(path.delimiter).filter(Boolean)

    const npmSearchDirs = [
      ...pathEntries,
      path.dirname(process.execPath),
      path.join(env.ProgramFiles || 'C:\\Program Files', 'nodejs'),
      env['ProgramFiles(x86)'] ? path.join(env['ProgramFiles(x86)'], 'nodejs') : '',
      env.APPDATA ? path.join(env.APPDATA, 'npm') : '',
    ].filter(Boolean)

    const npmDir = npmSearchDirs.find((candidate) =>
      existsSync(path.join(candidate, 'npm.cmd')),
    )

    if (npmDir) {
      env.PATH = [npmDir, ...pathEntries].join(path.delimiter)
    } else if (process.platform === 'win32') {
      throw new Error('npm.cmd не найден. Проверьте установку Node.js и PATH.')
    }

    const shellPath: string | false = process.platform === 'win32'
      ? (env.ComSpec && existsSync(env.ComSpec)
          ? env.ComSpec
          : path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'))
      : false

    if (shellPath && !existsSync(shellPath)) {
      throw new Error(`Windows shell not found: ${shellPath}`)
    }

    if (shellPath) env.ComSpec = shellPath
    const args = [
      'install',
      `node-llama-cpp@${ENGINE_VERSION}`,
      '--ignore-scripts=false',
      '--node-llama-cpp-postinstall=auto',
      '--no-audit',
      '--no-fund',
      '--no-package-lock',
      `--registry=${registry}`,
      '--fetch-retries=1',
      '--fetch-timeout=45000',
      '--fetch-retry-mintimeout=2000',
      '--fetch-retry-maxtimeout=8000',
    ]
    note(dir, `npm ${args.join(' ')}`, onLog)
    const child = spawn('npm', args, {
      cwd: dir,
      env,
      shell: shellPath,
      windowsHide: true,
    })
    let finished = false
    const timer = setTimeout(() => {
      if (finished) return
      note(dir, 'таймаут установки, останавливаю npm', onLog)
      try {
        if (process.platform === 'win32' && child.pid) {
          spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'])
        } else {
          child.kill('SIGKILL')
        }
      } catch {
        /* уже завершён */
      }
    }, ATTEMPT_TIMEOUT_MS)
    const feed = (b: Buffer) => {
      for (const line of String(b).split(/\r?\n/)) if (line.trim()) note(dir, line, onLog)
    }
    child.stdout?.on('data', feed)
    child.stderr?.on('data', feed)
    child.on('error', (e) => {
      finished = true
      clearTimeout(timer)
      reject(new Error(`Не удалось запустить npm (нужен Node.js с npm): ${e.message}`))
    })
    child.on('exit', (code) => {
      finished = true
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`npm exit ${code}`))
    })
  })
}

let pending: Promise<void> | null = null

/** Ставит node-llama-cpp в отдельную папку без postinstall; пробует несколько реестров. */
export function ensureEngine(dir: string, onLog: (line: string) => void = () => {}): Promise<void> {
  if (isEngineReady(dir)) {
    status.state = 'ready'
    return Promise.resolve()
  }
  if (pending) return pending

  pending = (async () => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'dsh-local-gguf-engine', private: true, version: '0.0.0' }, null, 2),
    )
    status.state = 'installing'
    status.error = undefined
    let lastErr = ''
    for (const reg of ENGINE_REGISTRIES) {
      status.registry = reg
      try {
        await runNpm(dir, reg, onLog)
        if (isEngineReady(dir)) {
          status.state = 'ready'
          return
        }
        lastErr = 'npm завершился, но движок не найден'
      } catch (e: any) {
        lastErr = String(e?.message ?? e)
      }
      note(dir, `[${reg}] ${lastErr}`, onLog)
    }
    status.state = 'failed'
    status.error = lastErr
    throw new Error(`Установка движка не удалась: ${lastErr}\n${status.tail.slice(-15).join('\n')}`)
  })().finally(() => {
    pending = null
  })

  return pending
}