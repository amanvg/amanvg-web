// Frame-list loading with station-change safety.
//
// The bug this fixes: selecting a new radar left the previous radar's
// frames on the map, labelled with the new radar's name, until the new
// listing arrived (20+ s in the KOKX -> KDIX report); a failed load
// only displayed "retrying shortly" and never retried.
//
// Invariants:
// - Only the newest `load()` may deliver results. Starting a load for
//   a different key aborts the previous request and bumps a generation
//   counter; stale successes, failures and retries are dropped.
// - A load times out (LOAD_TIMEOUT_MS) instead of stalling forever,
//   then retries with exponential backoff, up to MAX_ATTEMPTS.
// - Re-loading the key already in flight coalesces onto that request
//   instead of firing a duplicate.
// The caller clears the displayed frames when a load for a *different*
// key starts (see `onStart` in main.ts); this module only owns the
// request lifecycle.

export const LOAD_TIMEOUT_MS = 30_000
export const MAX_ATTEMPTS = 3
const MAX_RETRY_DELAY_MS = 8_000

export class FrameLoadTimeoutError extends Error {
  constructor(key: string) {
    super(`loading ${key} timed out after ${LOAD_TIMEOUT_MS} ms`)
    this.name = 'FrameLoadTimeoutError'
  }
}

/** Delay before retry `attempt` (0 = first retry): 1 s, 2 s, 4 s, … capped. */
export function retryDelayMs(attempt: number): number {
  return Math.min(MAX_RETRY_DELAY_MS, 1_000 * 2 ** Math.max(0, attempt))
}

export interface FrameLoaderOptions<T> {
  timeoutMs?: number
  maxAttempts?: number
  /** Injectable for tests; defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>
  onStart?: (key: string) => void
  onSuccess?: (key: string, value: T) => void
  onError?: (key: string, error: Error) => void
}

interface InFlight<T> {
  key: string
  generation: number
  promise: Promise<T | null>
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

export class FrameLoader<T> {
  private readonly fetchFn: (key: string, signal: AbortSignal) => Promise<T>
  private readonly options: FrameLoaderOptions<T>
  private generation = 0
  private controller: AbortController | null = null
  private inFlight: InFlight<T> | null = null

  constructor(
    fetchFn: (key: string, signal: AbortSignal) => Promise<T>,
    options: FrameLoaderOptions<T> = {},
  ) {
    this.fetchFn = fetchFn
    this.options = options
  }

  /**
   * Load `key`, superseding any in-flight load for a different key.
   * Resolves with the value, or `null` if superseded, aborted, or all
   * attempts failed (the failure is reported via `onError`, so callers
   * don't need a second error path).
   */
  load(key: string): Promise<T | null> {
    if (this.inFlight?.key === key) return this.inFlight.promise
    this.abortCurrent()
    const generation = ++this.generation
    const controller = new AbortController()
    this.controller = controller
    this.options.onStart?.(key)
    const promise = this.attemptLoop(key, generation, controller.signal)
    this.inFlight = { key, generation, promise }
    // Drop the coalescing record once settled, unless a newer load
    // has already replaced it.
    void promise.then(() => {
      if (this.inFlight?.generation === generation) this.inFlight = null
    })
    return promise
  }

  private abortCurrent() {
    this.controller?.abort()
    this.controller = null
    this.inFlight = null
  }

  private isCurrent(generation: number, signal: AbortSignal): boolean {
    return generation === this.generation && !signal.aborted
  }

  private async attemptLoop(
    key: string,
    generation: number,
    signal: AbortSignal,
  ): Promise<T | null> {
    const timeoutMs = this.options.timeoutMs ?? LOAD_TIMEOUT_MS
    const maxAttempts = Math.max(1, this.options.maxAttempts ?? MAX_ATTEMPTS)
    const sleep = this.options.sleep ?? defaultSleep
    let lastError: Error = new Error(`loading ${key} failed`)
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (!this.isCurrent(generation, signal)) return null
      try {
        const value = await this.withTimeout(key, signal, timeoutMs)
        if (!this.isCurrent(generation, signal)) return null
        this.options.onSuccess?.(key, value)
        return value
      } catch (err) {
        // Superseded while in flight: stay silent, the newer load owns
        // the status line.
        if (!this.isCurrent(generation, signal) || signal.aborted) return null
        lastError = err instanceof Error ? err : new Error(String(err))
        if (attempt + 1 < maxAttempts) await sleep(retryDelayMs(attempt))
      }
    }
    if (this.isCurrent(generation, signal)) this.options.onError?.(key, lastError)
    return null
  }

  /** Fetch with a hard timeout that also aborts the underlying request. */
  private async withTimeout(
    key: string,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<T> {
    if (signal.aborted) throw new Error('load aborted')
    const attempt = new AbortController()
    const forwardAbort = () => attempt.abort()
    signal.addEventListener('abort', forwardAbort, { once: true })
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      return await Promise.race([
        this.fetchFn(key, attempt.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            attempt.abort()
            reject(new FrameLoadTimeoutError(key))
          }, timeoutMs)
        }),
      ])
    } finally {
      signal.removeEventListener('abort', forwardAbort)
      if (timer) clearTimeout(timer)
    }
  }
}
