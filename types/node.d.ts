declare namespace NodeJS {
  interface Dict<T> {
    [key: string]: T | undefined
  }

  interface ProcessEnv extends Dict<string> {}

  interface Process {
    readonly argv: readonly string[]
    readonly env: ProcessEnv
    readonly pid: number
    readonly execPath: string
    exitCode?: number | undefined
    cwd(): string
    exit(code?: number): never
    readonly stdin: {
      setEncoding(encoding: 'utf8'): void
      on(event: 'data', listener: (chunk: string) => void): void
      on(event: 'end', listener: () => void): void
      on(event: 'error', listener: (error: Error) => void): void
      [Symbol.asyncIterator](): AsyncIterableIterator<string | Uint8Array>
    }
    readonly stdout: {
      write(chunk: string | Uint8Array): boolean
    }
    readonly stderr: {
      write(chunk: string | Uint8Array): boolean
    }
  }
}

declare const process: NodeJS.Process

declare module 'node:fs/promises' {
  export interface Dirent {
    readonly name: string
    isFile(): boolean
    isDirectory(): boolean
    isSymbolicLink(): boolean
  }

  export interface Stats {
    readonly size: number
    readonly mtimeMs: number
    isFile(): boolean
    isDirectory(): boolean
    isSymbolicLink(): boolean
  }

  export interface FileHandle {
    writeFile(data: string | Uint8Array, encoding?: 'utf8'): Promise<void>
    close(): Promise<void>
  }

  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function writeFile(path: string, data: string | Uint8Array, options?: { readonly encoding?: 'utf8'; readonly flag?: string }): Promise<void>
  export function open(path: string, flags: string, mode?: number): Promise<FileHandle>
  export function rename(oldPath: string, newPath: string): Promise<void>
  export function unlink(path: string): Promise<void>
  export function rm(path: string, options?: { readonly recursive?: boolean; readonly force?: boolean }): Promise<void>
  export function mkdir(path: string, options?: { readonly recursive?: boolean }): Promise<string | undefined>
  export function mkdtemp(prefix: string): Promise<string>
  export function readdir(path: string, options: { readonly withFileTypes: true }): Promise<readonly Dirent[]>
  export function stat(path: string): Promise<Stats>
  export function lstat(path: string): Promise<Stats>
  export function realpath(path: string): Promise<string>
  export function symlink(target: string, path: string): Promise<void>
}

declare module 'node:path' {
  export const posix: {
    normalize(path: string): string
  }
  export function resolve(...paths: readonly string[]): string
  export function join(...paths: readonly string[]): string
  export function dirname(path: string): string
  export function basename(path: string, suffix?: string): string
  export function isAbsolute(path: string): boolean
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:crypto' {
  export interface Hash {
    update(data: string | Uint8Array): Hash
    digest(encoding: 'hex'): string
  }
  export function createHash(algorithm: 'sha256'): Hash
  export function randomBytes(size: number): Uint8Array & { toString(encoding: 'hex'): string }
}

declare module 'node:child_process' {
  export interface ChildProcess {
    readonly pid?: number
    readonly stdin: {
      write(chunk: string): void
      end(): void
      on(event: 'error', listener: (error: Error) => void): void
    } | null
    readonly stdout: {
      on(event: 'data', listener: (chunk: Uint8Array) => void): void
    } | null
    readonly stderr: {
      on(event: 'data', listener: (chunk: Uint8Array) => void): void
    } | null
    unref(): void
    kill(signal?: string): boolean
    on(event: 'error', listener: (error: Error) => void): void
    on(event: 'close', listener: (code: number | null, signal: string | null) => void): void
  }

  export interface SpawnOptions {
    readonly cwd?: string
    readonly env?: NodeJS.ProcessEnv
    readonly stdio?: 'pipe' | 'ignore' | readonly ('pipe' | 'ignore' | 'inherit')[]
    readonly detached?: boolean
  }

  export function spawn(command: string, args: readonly string[], options?: SpawnOptions): ChildProcess
}

declare module 'node:readline' {
  export interface Interface {
    on(event: 'line', listener: (input: string) => void): this
    on(event: 'close', listener: () => void): this
    close(): void
  }

  export interface ReadLineOptions {
    readonly input: NodeJS.Process['stdin']
    readonly crlfDelay?: number
  }

  export function createInterface(options: ReadLineOptions): Interface
}
