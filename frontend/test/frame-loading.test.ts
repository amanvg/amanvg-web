import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  FrameLoader,
  FrameLoadTimeoutError,
  retryDelayMs,
} from '../src/frame-loading.ts'

const instantSleep = () => Promise.resolve()
const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('retryDelayMs doubles and caps', () => {
  assert.deepEqual([0, 1, 2, 3, 10].map(retryDelayMs), [1000, 2000, 4000, 8000, 8000])
})

test('a superseded load never delivers, even if it resolves later', async () => {
  const slow = deferred<string>()
  const loader = new FrameLoader<string>((key) =>
    key === 'KOKX' ? slow.promise : Promise.resolve(`ok:${key}`),
  )
  const first = loader.load('KOKX')
  const second = loader.load('KDIX')
  assert.equal(await second, 'ok:KDIX')
  slow.resolve('stale:KOKX')
  assert.equal(await first, null)
})

test('starting a different load aborts the in-flight request', async () => {
  const signals: AbortSignal[] = []
  const loader = new FrameLoader<string>(
    (_key, signal) => {
      signals.push(signal)
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    },
    { timeoutMs: 10, maxAttempts: 1 },
  )
  const first = loader.load('KOKX')
  const second = loader.load('KDIX')
  assert.equal(signals[0].aborted, true)
  assert.equal(await first, null)
  assert.equal(await second, null)
})

test('same-key loads coalesce onto one request', async () => {
  let calls = 0
  const loader = new FrameLoader<string>(() => {
    calls++
    return Promise.resolve('frames')
  })
  const [a, b] = await Promise.all([loader.load('KDDC'), loader.load('KDDC')])
  assert.equal(calls, 1)
  assert.equal(a, 'frames')
  assert.equal(b, 'frames')
})

test('times out and retries, then reports success', async () => {
  let calls = 0
  const loader = new FrameLoader<string>(
    () => {
      calls++
      return calls < 3 ? new Promise(() => {}) : Promise.resolve('third try')
    },
    { timeoutMs: 10, maxAttempts: 3, sleep: instantSleep },
  )
  assert.equal(await loader.load('KDDC'), 'third try')
  assert.equal(calls, 3)
})

test('exhausted attempts call onError once and resolve null', async () => {
  const errors: Error[] = []
  const loader = new FrameLoader<string>(
    () => Promise.reject(new Error('boom')),
    { maxAttempts: 2, sleep: instantSleep, onError: (_k, e) => errors.push(e) },
  )
  assert.equal(await loader.load('KDDC'), null)
  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /boom/)
})

test('timeout error is a FrameLoadTimeoutError and aborts the attempt', async () => {
  const seen: AbortSignal[] = []
  const loader = new FrameLoader<string>(
    (_k, signal) => {
      seen.push(signal)
      return new Promise(() => {})
    },
    { timeoutMs: 10, maxAttempts: 1 },
  )
  assert.equal(await loader.load('KDDC'), null)
  assert.equal(seen[0].aborted, true)
  assert.ok(FrameLoadTimeoutError.prototype instanceof Error)
})

test('a failure superseded by a newer load does not call onError', async () => {
  const errors: string[] = []
  const loader = new FrameLoader<string>(
    (key) =>
      key === 'KOKX'
        ? new Promise((_res, reject) => setTimeout(() => reject(new Error('old')), 20))
        : Promise.resolve('new'),
    { sleep: instantSleep, onError: (k) => errors.push(k) },
  )
  void loader.load('KOKX')
  assert.equal(await loader.load('KDIX'), 'new')
  await new Promise((r) => setTimeout(r, 40))
  assert.deepEqual(errors, [])
})
