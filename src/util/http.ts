import type { Browser, RequestInit as ImpitRequestInit } from 'impit'
import { Impit } from 'impit'

export interface HttpInit {
  method?: 'GET' | 'POST' | 'HEAD'
  headers?: Record<string, string>
  body?: string | URLSearchParams
  timeout?: number
  signal?: AbortSignal
}

export interface HttpResult {
  readonly status: number
  readonly ok: boolean
  readonly url: string
  readonly headers: Headers
  text(): Promise<string>
  bytes(): Promise<Uint8Array>
}

export interface HttpFetcher {
  fetch(url: string, init?: HttpInit): Promise<HttpResult>
}

export interface HttpOptions {
  browser?: Browser
  headers?: Record<string, string>
  timeoutMs?: number
}

export function createHttp(opts: HttpOptions = {}): HttpFetcher {
  const impit = new Impit({
    browser: opts.browser ?? 'chrome110',
    headers: opts.headers ?? {},
    timeout: opts.timeoutMs ?? 30_000,
  })
  return {
    fetch: (url, init) => impit.fetch(url, init as ImpitRequestInit | undefined) as Promise<HttpResult>,
  }
}

export class HttpError extends Error {
  readonly status: number
  readonly url: string

  constructor(status: number, url: string, body: string) {
    super(`HTTP ${status} for ${url}: ${body.slice(0, 200)}`)
    this.name = 'HttpError'
    this.status = status
    this.url = url
  }
}

export async function fetchText(http: HttpFetcher, url: string, init?: HttpInit): Promise<string> {
  const res = await http.fetch(url, init)
  const text = await res.text()
  if (!res.ok) throw new HttpError(res.status, url, text)
  return text
}

export async function fetchBytes(http: HttpFetcher, url: string, init?: HttpInit): Promise<Uint8Array> {
  const res = await http.fetch(url, init)
  const bytes = await res.bytes()
  if (!res.ok) throw new HttpError(res.status, url, String(bytes.subarray(0, 200)))
  return bytes
}

export async function withRetryFallback<T>(
  candidates: readonly string[],
  attempt: (url: string) => Promise<T>,
): Promise<T> {
  const errors: unknown[] = []
  for (const url of candidates) {
    try {
      return await attempt(url)
    } catch (error) {
      errors.push(error)
    }
  }
  const last = errors.at(-1)
  throw last instanceof Error
    ? new Error(`${last.message} (tried ${candidates.length} url(s))`)
    : new Error(`all ${candidates.length} url(s) failed`)
}
