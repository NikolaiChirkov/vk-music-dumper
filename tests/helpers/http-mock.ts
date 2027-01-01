import type { HttpFetcher, HttpInit, HttpResult } from '../../src/util/http.ts'

export interface MockRoute {
  match: (url: string, init?: HttpInit) => boolean
  status?: number
  body?: string | Uint8Array
  headers?: Record<string, string>
  failTimes?: number
  delayMs?: number
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export class MockHttp implements HttpFetcher {
  readonly calls: Array<{ url: string; init?: HttpInit }> = []
  private readonly routes: MockRoute[]

  constructor(routes: MockRoute[]) {
    this.routes = routes
  }

  async fetch(url: string, init?: HttpInit): Promise<HttpResult> {
    this.calls.push({ url, init })
    const route = this.routes.find((candidate) => candidate.match(url, init))
    if (!route) return toResult(url, 404, `no route for ${url} body=${String(init?.body)}`, {})
    if (route.delayMs) await sleep(route.delayMs)
    if (route.failTimes && route.failTimes > 0) {
      route.failTimes--
      throw new Error('network glitch')
    }
    const status = route.status ?? 200
    return toResult(url, status, route.body ?? '', route.headers ?? {})
  }

  callsTo(fragment: string): number {
    return this.calls.filter((call) => call.url.includes(fragment)).length
  }
}

function toResult(
  url: string,
  status: number,
  body: string | Uint8Array,
  headers: Record<string, string>,
): HttpResult {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body
  const allHeaders = new Headers({
    'content-type': typeof body === 'string' ? 'text/plain' : 'application/octet-stream',
    ...headers,
  })
  return {
    status,
    ok: status >= 200 && status < 300,
    url,
    headers: allHeaders,
    text: async () => new TextDecoder().decode(bytes),
    bytes: async () => bytes,
  }
}

export const byFragment = (
  fragment: string,
  body: string | Uint8Array,
  extra: Partial<MockRoute> = {},
): MockRoute => ({ match: (url) => url.includes(fragment), body, ...extra })
