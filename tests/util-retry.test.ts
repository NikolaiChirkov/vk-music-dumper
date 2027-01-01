import { describe, expect, it } from 'vitest'
import { AbortedError, delayForAttempt, RetryError, withRetry } from '../src/util/retry.ts'

const noSleep = async (): Promise<void> => {}

describe('withRetry', () => {
  it('returns the first successful result without retrying', async () => {
    let calls = 0
    const result = await withRetry(
      async () => {
        calls++
        return 'ok'
      },
      { sleep: noSleep },
    )
    expect(result).toBe('ok')
    expect(calls).toBe(1)
  })

  it('retries transient failures and passes the attempt number', async () => {
    const attempts: number[] = []
    const result = await withRetry(
      async (attempt) => {
        attempts.push(attempt)
        if (attempt < 3) throw new Error(`boom ${attempt}`)
        return 'done'
      },
      { attempts: 5, sleep: noSleep },
    )
    expect(result).toBe('done')
    expect(attempts).toEqual([1, 2, 3])
  })

  it('gives up after the configured attempts with a RetryError carrying every error', async () => {
    const waits: number[] = []
    await expect(
      withRetry(
        async () => {
          throw new Error('always')
        },
        {
          attempts: 3,
          sleep: async (ms) => {
            waits.push(ms)
          },
          baseDelayMs: 100,
          factor: 2,
        },
      ),
    ).rejects.toMatchObject({ name: 'RetryError', attempts: 3 })
    expect(waits).toHaveLength(2)
    const error = await withRetry(
      async () => {
        throw new Error('x')
      },
      { attempts: 2, sleep: noSleep },
    ).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RetryError)
    expect((error as RetryError).errors).toHaveLength(2)
  })

  it('stops immediately when shouldRetry says so', async () => {
    let calls = 0
    await expect(
      withRetry(
        async () => {
          calls++
          throw new Error('permanent')
        },
        { attempts: 5, sleep: noSleep, shouldRetry: () => false },
      ),
    ).rejects.toBeInstanceOf(RetryError)
    expect(calls).toBe(1)
  })

  it('honours an aborted signal', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(
      withRetry(async () => 'never', { sleep: noSleep, signal: controller.signal }),
    ).rejects.toBeInstanceOf(AbortedError)
  })
})

describe('delayForAttempt', () => {
  it('grows exponentially, caps at max and applies jitter', () => {
    expect(delayForAttempt(1, { baseDelayMs: 100, factor: 2, jitter: 0 })).toBe(100)
    expect(delayForAttempt(3, { baseDelayMs: 100, factor: 2, jitter: 0 })).toBe(400)
    expect(delayForAttempt(10, { baseDelayMs: 100, factor: 2, jitter: 0, maxDelayMs: 1000 })).toBe(1000)
    expect(delayForAttempt(1, { baseDelayMs: 100, jitter: 0.5 }, () => 1)).toBe(150)
    expect(delayForAttempt(1, { baseDelayMs: 100, jitter: 0.5 }, () => 0)).toBe(50)
  })
})
