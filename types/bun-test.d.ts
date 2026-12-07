declare module 'bun:test' {
  export function describe(name: string, fn: () => void | Promise<void>): void
  export function test(name: string, fn: () => void | Promise<void>): void
  export function it(name: string, fn: () => void | Promise<void>): void
  export function beforeEach(fn: () => void | Promise<void>): void
  export function afterEach(fn: () => void | Promise<void>): void
  export function afterAll(fn: () => void | Promise<void>): void

  export interface Matchers<T> {
    readonly not: Matchers<T>
    toBe(expected: unknown): void
    toEqual(expected: unknown): void
    toStrictEqual(expected: unknown): void
    toContain(expected: unknown): void
    toMatch(expected: string | RegExp): void
    toBeDefined(): void
    toBeUndefined(): void
    toBeNull(): void
    toBeTruthy(): void
    toBeFalsy(): void
    toBeGreaterThan(expected: number): void
    toBeGreaterThanOrEqual(expected: number): void
    toBeLessThan(expected: number): void
    toBeLessThanOrEqual(expected: number): void
    toHaveLength(expected: number): void
    toThrow(expected?: string | RegExp): void
    readonly resolves: Matchers<Awaited<T>>
    readonly rejects: Matchers<unknown>
  }

  export function expect<T>(value: T): Matchers<T>
}

declare namespace Bun {
  export interface BunFile {
    json(): Promise<unknown>
    text(): Promise<string>
  }
  export function file(path: string | URL): BunFile
  export interface Server {
    readonly port: number
    readonly hostname: string
    stop(closeActiveConnections?: boolean): void
  }
  export function serve(options: {
    readonly hostname?: string
    readonly port?: number
    readonly fetch: (request: Request) => Response | Promise<Response>
  }): Server
}
