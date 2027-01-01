import { describe, expect, it } from 'vitest'
import type { TokenProvider } from '../src/auth/web-token.ts'
import { collectChunks, VK_WEB_API_BASE, VkApiError, VkWebClient } from '../src/vk/web-client.ts'
import { byFragment, MockHttp, type MockRoute } from './helpers/http-mock.ts'

class CountingTokens implements TokenProvider {
  private token = 't0'
  invalidations = 0

  get(): Promise<string> {
    return Promise.resolve(this.token)
  }

  invalidate(): void {
    this.invalidations++
    this.token = `t${this.invalidations}`
  }
}

interface AudioPage {
  count: number
  items: Array<{ id: number; owner_id: number }>
}

const audioPage = (ids: number[], count = 422): AudioPage => ({
  count,
  items: ids.map((id) => ({ id, owner_id: 1 })),
})

describe('VkWebClient.call', () => {
  it('posts form-encoded params with the web token and unwraps the response', async () => {
    const http = new MockHttp([
      byFragment('/audio.get', JSON.stringify({ response: { count: 422, items: [] } })),
    ])
    const client = new VkWebClient({ http, tokens: new CountingTokens() })
    const page = await client.call<{ count: number; items: unknown[] }>('audio.get', {
      owner_id: 1,
      count: 100,
      offset: 0,
      skip: undefined,
    })
    expect(page.count).toBe(422)
    const call = http.calls[0]
    expect(call?.url).toBe(`${VK_WEB_API_BASE}/audio.get?v=5.163&client_id=6287487&vk_platform=web2`)
    expect(call?.init?.method).toBe('POST')
    const body = new URLSearchParams(String(call?.init?.body))
    expect(Object.fromEntries(body)).toEqual({ access_token: 't0', owner_id: '1', count: '100', offset: '0' })
    expect(call?.init?.headers?.Origin).toBe('https://vk.ru')
  })

  it('turns VK error envelopes into VkApiError', async () => {
    const http = new MockHttp([
      byFragment(
        '/audio.getCount',
        JSON.stringify({ error: { error_code: 3, error_msg: 'Unknown method passed' } }),
      ),
    ])
    const client = new VkWebClient({ http, tokens: new CountingTokens(), minIntervalMs: 0 })
    await expect(client.call('audio.getCount', { owner_id: 1 })).rejects.toMatchObject({
      name: 'VkApiError',
      code: 3,
    })
    await expect(client.call('audio.getCount', { owner_id: 1 })).rejects.toThrow(
      'audio.getCount: [3] Unknown method passed',
    )
  })

  it('handles string errors and non-JSON bodies', async () => {
    const http = new MockHttp([
      byFragment('/a', '{"error":"need_captcha"}'),
      byFragment('/b', '<html>oops</html>'),
    ])
    const client = new VkWebClient({ http, tokens: new CountingTokens(), minIntervalMs: 0 })
    await expect(client.call('a')).rejects.toThrow('a: [0] need_captcha')
    await expect(client.call('b')).rejects.toThrow(/non-JSON/)
  })

  it('retries transient HTTP failures and VK rate-limit codes', async () => {
    const http = new MockHttp([
      { ...byFragment('/flaky', JSON.stringify({ response: 'ok' })), failTimes: 1 },
      byFragment(
        '/limited',
        JSON.stringify({ error: { error_code: 6, error_msg: 'Too many requests per second' } }),
      ),
    ])
    const client = new VkWebClient({ http, tokens: new CountingTokens(), minIntervalMs: 0 })
    expect(await client.call('flaky')).toBe('ok')
    expect(http.callsTo('/flaky')).toBe(2)
    await expect(client.call('limited')).rejects.toBeInstanceOf(VkApiError)
  })

  it('invalidates the token and retries once on an invalid-token error', async () => {
    const http = new MockHttp([
      {
        match: (_url, init) => String(init?.body).includes('access_token=t0'),
        body: JSON.stringify({ error: { error_code: 5, error_msg: 'User authorization failed' } }),
      },
      {
        match: (_url, init) => String(init?.body).includes('access_token=t1'),
        body: JSON.stringify({ response: 'fresh' }),
      },
    ])
    const tokens = new CountingTokens()
    const client = new VkWebClient({ http, tokens, minIntervalMs: 0 })
    expect(await client.call('users.get')).toBe('fresh')
    expect(tokens.invalidations).toBe(1)
    expect(http.calls).toHaveLength(2)
  })
})

describe('VkWebClient.paginate', () => {
  it('walks by the requested offset until an empty page, as VK drops items', async () => {
    const pages = [98, 98, 98, 98, 21, 0]
    const routes: MockRoute[] = pages.map((size, index) => ({
      match: (url, init) =>
        url.includes('/audio.get') &&
        new URLSearchParams(String(init?.body)).get('offset') === String(index * 100),
      body: JSON.stringify({ response: audioPage(Array.from({ length: size }, (_, i) => index * 100 + i)) }),
    }))
    const paged = new MockHttp(routes)
    const client = new VkWebClient({ http: paged, tokens: new CountingTokens(), minIntervalMs: 0 })
    const items = await collectChunks(
      client.paginate('audio.get', { owner_id: 1, count: 100 }, { extract: (page: AudioPage) => page.items }),
    )
    expect(items).toHaveLength(413)
    expect(paged.callsTo('/audio.get')).toBe(6)
  })

  it('honours a limit', async () => {
    const http = new MockHttp([byFragment('/audio.get', JSON.stringify({ response: audioPage([1, 2, 3]) }))])
    const client = new VkWebClient({ http, tokens: new CountingTokens(), minIntervalMs: 0 })
    const items = await collectChunks(
      client.paginate(
        'audio.get',
        { owner_id: 1 },
        { step: 3, limit: 2, extract: (page: AudioPage) => page.items },
      ),
    )
    expect(items.map((item) => (item as { id: number }).id)).toEqual([1, 2])
  })
})
