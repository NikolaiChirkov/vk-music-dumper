export interface RetryOptions {
  attempts?: number
  baseDelayMs?: number
  factor?: number
  maxDelayMs?: number
  jitter?: number
  shouldRetry?: (error: unknown, attempt: number) => boolean
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void
  sleep?: (ms: number) => Promise<void>
  signal?: AbortSignal
}

export class RetryError extends Error {
  readonly attempts: number
  readonly errors: unknown[]

  constructor(message: string, attempts: number, errors: unknown[]) {
    super(message)
    this.name = 'RetryError'
    this.attempts = attempts
    this.errors = errors
  }
}

export class AbortedError extends Error {
  constructor(message = 'Aborted') {
    super(message)
    this.name = 'AbortedError'
  }
}

export const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export function delayForAttempt(
  attempt: number,
  opts: RetryOptions,
  random: () => number = Math.random,
): number {
  const base = opts.baseDelayMs ?? 500
  const factor = opts.factor ?? 2
  const max = opts.maxDelayMs ?? 15_000
  const jitter = opts.jitter ?? 0.25
  const raw = Math.min(max, base * factor ** (attempt - 1))
  return Math.round(raw * (1 + (random() * 2 - 1) * jitter))
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AbortedError()
}

export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = Math.max(1, opts.attempts ?? 3)
  const sleep = opts.sleep ?? defaultSleep
  const errors: unknown[] = []
  for (let attempt = 1; attempt <= attempts; attempt++) {
    throwIfAborted(opts.signal)
    try {
      return await fn(attempt)
    } catch (error) {
      if (error instanceof AbortedError) throw error
      errors.push(error)
      const isLast = attempt === attempts
      if (isLast || (opts.shouldRetry && !opts.shouldRetry(error, attempt))) {
        throw new RetryError(`Failed after ${attempt} attempt(s): ${describe(error)}`, attempt, errors)
      }
      const delay = delayForAttempt(attempt, opts)
      opts.onRetry?.(error, attempt, delay)
      await sleep(delay)
    }
  }
  throw new RetryError('Failed', attempts, errors)
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
