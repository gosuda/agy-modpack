import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { spawn } from 'node:child_process'

export type HttpInit = {
  readonly method: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string
  readonly redirect?: 'manual' | 'follow' | 'error'
  readonly timeoutMs?: number
}

export type HttpResponse = {
  readonly status: number
  readonly ok: boolean
  readonly headers: Readonly<Record<string, string>>
  readonly text: string
}

export type HttpHost = {
  readonly fetch: (url: string, init: HttpInit) => Promise<HttpResponse>
}

export type ProcessRunResult = {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly isStdoutTruncated: boolean
}

export type ProcessRunOptions = {
  readonly cwd?: string
  readonly stdin?: string
  readonly timeoutMs?: number
  readonly env?: Readonly<Record<string, string | undefined>>
}

export type ProcessHost = {
  readonly run: (command: readonly string[], options?: ProcessRunOptions) => Promise<ProcessRunResult>
}

export type FsEntry = {
  readonly name: string
  readonly kind: 'file' | 'dir' | 'other'
  readonly isLink: boolean
  readonly size: number
}

export type FsStat = {
  readonly kind: 'file' | 'dir' | 'other'
  readonly size: number
  readonly realPath?: string
}

export type FsHost = {
  readonly list: (dirPath: string) => Promise<readonly FsEntry[]>
  readonly read: (filePath: string) => Promise<string>
  readonly stat: (filePath: string, options?: { readonly resolve?: boolean }) => Promise<FsStat>
  readonly writeIfVersion?: (filePath: string, text: string) => Promise<{ readonly isSet: boolean }>
}

export type ClockHost = {
  readonly now: () => Promise<number>
  readonly sleep: (ms: number, options?: { readonly signal?: AbortSignal }) => Promise<void>
}

export type RuntimeHost = {
  readonly http: HttpHost
  readonly process: ProcessHost
  readonly fs: FsHost
  readonly clock: ClockHost
}

const MAX_STDOUT_BYTES = 4 * 1024 * 1024

export const nodeHttp: HttpHost = {
  async fetch(url, init) {
    const signal = init.timeoutMs !== undefined && init.timeoutMs > 0 ? AbortSignal.timeout(init.timeoutMs) : undefined
    const response = await globalThis.fetch(url, {
      method: init.method,
      ...(init.headers === undefined ? {} : { headers: init.headers }),
      ...(init.body === undefined ? {} : { body: init.body }),
      redirect: init.redirect ?? 'manual',
      ...(signal === undefined ? {} : { signal }),
    })
    const headers: Record<string, string> = {}
    response.headers.forEach((value, key) => {
      headers[key] = value
    })
    const text = await response.text()
    return {
      status: response.status,
      ok: response.ok,
      headers,
      text,
    }
  },
}

export const nodeProcess: ProcessHost = {
  run(command, options = {}) {
    return new Promise<ProcessRunResult>((resolve, reject) => {
      const [binary, ...args] = command
      if (binary === undefined || binary === '') {
        reject(new Error('empty command'))
        return
      }
      const child = spawn(binary, args, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.env === undefined ? {} : { env: { ...process.env, ...options.env } }),
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const stdoutChunks: Uint8Array[] = []
      const stderrChunks: Uint8Array[] = []
      let stdoutBytes = 0
      let isStdoutTruncated = false
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined

      const finish = (cb: () => void): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        cb()
      }

      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          child.kill('SIGKILL')
          finish(() => reject(new Error(`process ${binary} timed out after ${options.timeoutMs} ms`)))
        }, options.timeoutMs)
      }

      child.stdout?.on('data', (chunk) => {
        if (stdoutBytes + chunk.length <= MAX_STDOUT_BYTES) {
          stdoutChunks.push(chunk)
          stdoutBytes += chunk.length
        } else {
          const room = Math.max(0, MAX_STDOUT_BYTES - stdoutBytes)
          if (room > 0) {
            stdoutChunks.push(chunk.subarray(0, room))
            stdoutBytes += room
          }
          isStdoutTruncated = true
        }
      })

      child.stderr?.on('data', (chunk) => {
        if (stderrChunks.reduce((acc, part) => acc + part.length, 0) < 256 * 1024) {
          stderrChunks.push(chunk)
        }
      })

      child.on('error', (error) => {
        finish(() => reject(error))
      })

      child.on('close', (code) => {
        const decoder = new TextDecoder()
        const stdout = decoder.decode(concatBytes(stdoutChunks))
        const stderr = decoder.decode(concatBytes(stderrChunks))
        finish(() =>
          resolve({
            exitCode: code ?? 1,
            stdout,
            stderr,
            isStdoutTruncated,
          }),
        )
      })

      if (child.stdin !== null) {
        child.stdin.on('error', () => undefined)
        if (options.stdin !== undefined) child.stdin.write(options.stdin)
        child.stdin.end()
      }
    })
  },
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

export const nodeFs: FsHost = {
  async list(dirPath) {
    const dirents = await fs.readdir(dirPath, { withFileTypes: true })
    return Promise.all(
      dirents.map(async (dirent): Promise<FsEntry> => {
        const isLink = dirent.isSymbolicLink()
        const kind: FsEntry['kind'] = dirent.isDirectory() ? 'dir' : dirent.isFile() ? 'file' : 'other'
        let size = 0
        if (kind === 'file') {
          const st = await fs.lstat(path.join(dirPath, dirent.name)).catch(() => null)
          size = st?.size ?? 0
        }
        return { name: dirent.name, kind, isLink, size }
      }),
    )
  },

  read(filePath) {
    return fs.readFile(filePath, 'utf8')
  },

  async stat(filePath, options) {
    const lstat = await fs.lstat(filePath)
    if (options?.resolve === true) {
      try {
        const resolvedPath = await fs.realpath(filePath)
        const targetStat = await fs.stat(resolvedPath)
        const kind: FsStat['kind'] = targetStat.isDirectory() ? 'dir' : targetStat.isFile() ? 'file' : 'other'
        return { kind, size: targetStat.size, realPath: resolvedPath }
      } catch {
        return { kind: 'other', size: 0 }
      }
    }
    if (lstat.isSymbolicLink()) {
      try {
        const targetStat = await fs.stat(filePath)
        const kind: FsStat['kind'] = targetStat.isDirectory() ? 'dir' : targetStat.isFile() ? 'file' : 'other'
        return { kind, size: targetStat.size }
      } catch {
        return { kind: 'other', size: 0 }
      }
    }
    const kind: FsStat['kind'] = lstat.isDirectory() ? 'dir' : lstat.isFile() ? 'file' : 'other'
    return { kind, size: lstat.size }
  },
}

export const nodeClock: ClockHost = {
  now: () => Promise.resolve(Date.now()),
  sleep(ms, options) {
    return new Promise<void>((resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(new Error('aborted'))
        return
      }
      const onAbort = (): void => {
        clearTimeout(timer)
        reject(new Error('aborted'))
      }
      const timer = setTimeout(() => {
        options?.signal?.removeEventListener('abort', onAbort)
        resolve()
      }, Math.max(0, ms))
      options?.signal?.addEventListener('abort', onAbort, { once: true })
    })
  },
}

export const NODE_HOST: RuntimeHost = {
  http: nodeHttp,
  process: nodeProcess,
  fs: nodeFs,
  clock: nodeClock,
}

export function parseLoopbackHttpOrigin(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  try {
    const url = new URL(raw)
    if (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]')) {
      return raw.replace(/\/+$/, '')
    }
  } catch {
    // Ignore malformed test URL overrides.
  }
  return undefined
}

export function spawnDetachedNode(scriptPath: string, args: readonly string[], stdinJson: string, env?: Readonly<Record<string, string | undefined>>): void {
  const child = spawn(process.execPath, [scriptPath, ...args], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    ...(env === undefined ? {} : { env: { ...process.env, ...env } }),
  })
  if (child.stdin !== null) {
    child.stdin.on('error', () => undefined)
    child.stdin.write(stdinJson)
    child.stdin.end()
  }
  child.unref()
}
