import type { TokenProvider } from '../auth/web-token.ts'
import { VK_WEB_API_VERSION, VK_WEB_APP_ID } from '../auth/web-token.ts'
import { HttpError, type HttpFetcher } from '../util/http.ts'
import type { Logger } from '../util/log.ts'
import { RateLimiter } from '../util/ratelimit.ts'
import { withRetry } from '../util/retry.ts'

export const VK_WEB_API_BASE = 'https://web.api.vk.ru/method'

export type VkParam = string | number | boolean | undefined
export type VkParams = Record<string, VkParam>

export class VkApiError extends Error {
  readonly code: number
  readonly method: string

  constructor(code: number, method: string, message: string) {
    super(`${method}: [${code}] ${message}`)
    this.name = 'VkApiError'
    this.code = code
    this.method = method
  }
}

export const INVALID_TOKEN_CODES: ReadonlySet<number> = new Set([5])
export const RATE_LIMIT_CODES: ReadonlySet<number> = new Set([6, 9, 29])
export const TRANSIENT_CODES: ReadonlySet<number> = new Set([10, 11])

export function isRetryableVkError(error: unknown): boolean {
  return error instanceof VkApiError && (RATE_LIMIT_CODES.has(error.code) || TRANSIENT_CODES.has(error.code))
}

export interface VkWebClientOptions {
  http: HttpFetcher
  tokens: TokenProvider
  minIntervalMs?: number
  retries?: number
  logger?: Logger
}

export interface PaginateOptions<Page> {
  step?: number
  limit?: number
  offsetParam?: string
  extract: (page: Page) => unknown[]
  onPage?: (page: Page, offset: number) => void
}

export class VkWebClient {
  private readonly http: HttpFetcher
  private readonly tokens: TokenProvider
  private readonly limiter: RateLimiter
  private readonly retries: number
  private readonly logger?: Logger

  constructor(opts: VkWebClientOptions) {
    this.http = opts.http
    this.tokens = opts.tokens
    this.limiter = new RateLimiter(opts.minIntervalMs ?? 350)
    this.retries = opts.retries ?? 3
    this.logger = opts.logger
  }

  async call<Page = unknown>(method: string, params: VkParams = {}): Promise<Page> {
    return this.limiter.run(() => this.request<Page>(method, params, true))
  }

  async *paginate<Page>(
    method: string,
    params: VkParams,
    opts: PaginateOptions<Page>,
  ): AsyncIterable<unknown[]> {
    const step = opts.step ?? 100
    const offsetParam = opts.offsetParam ?? 'offset'
    let offset = 0
    let yielded = 0
    for (let page = 0; page < 200; page++) {
      const result = await this.call<Page>(method, { ...params, [offsetParam]: offset })
      opts.onPage?.(result, offset)
      const items = opts.extract(result)
      if (items.length === 0) return
      const remaining = opts.limit === undefined ? items : items.slice(0, Math.max(0, opts.limit - yielded))
      if (remaining.length > 0) {
        yield remaining
        yielded += remaining.length
      }
      if (opts.limit !== undefined && yielded >= opts.limit) return
      offset += step
    }
  }

  private async request<Page>(method: string, params: VkParams, allowReauth: boolean): Promise<Page> {
    const token = await this.tokens.get()
    const url = `${VK_WEB_API_BASE}/${method}?v=${VK_WEB_API_VERSION}&client_id=${VK_WEB_APP_ID}&vk_platform=web2`
    const init = {
      method: 'POST' as const,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://vk.ru',
        Referer: 'https://vk.ru/',
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36',
      },
      body: new URLSearchParams({ access_token: token, ...stringify(params) }).toString(),
    }
    const res = await withRetry(() => this.http.fetch(url, init), {
      attempts: this.retries,
      shouldRetry: (error) =>
        error instanceof HttpError ? error.status >= 500 || error.status === 429 : true,
      onRetry: (error, attempt) =>
        this.logger?.debug(`${method} attempt ${attempt} failed: ${String(error)}`),
    })
    const text = await res.text()
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      throw new VkApiError(0, method, `non-JSON response: ${text.slice(0, 120)}`)
    }
    const envelope = json as { response?: Page; error?: unknown }
    if (envelope.error !== undefined) {
      const error = normalizeError(envelope.error)
      if (INVALID_TOKEN_CODES.has(error.code) && allowReauth) {
        this.tokens.invalidate()
        return this.request<Page>(method, params, false)
      }
      throw new VkApiError(error.code, method, error.message)
    }
    if (!res.ok) throw new VkApiError(res.status, method, `HTTP ${res.status}`)
    return envelope.response as Page
  }
}

function stringify(params: VkParams): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue
    out[key] = typeof value === 'boolean' ? String(Number(value)) : String(value)
  }
  return out
}

function normalizeError(error: unknown): { code: number; message: string } {
  if (typeof error === 'string') return { code: 0, message: error }
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>
    return { code: Number(record.error_code ?? 0), message: String(record.error_msg ?? 'Unknown error') }
  }
  return { code: 0, message: String(error) }
}

export async function collectChunks<T>(iterable: AsyncIterable<T[]>): Promise<T[]> {
  const all: T[] = []
  for await (const chunk of iterable) all.push(...chunk)
  return all
}

export async function collectAll<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = []
  for await (const item of iterable) all.push(item)
  return all
}
