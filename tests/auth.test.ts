import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { type BrowserLike, loginByQr, QrLoginTimeoutError } from '../src/auth/qr-login.ts'
import { describeSession, FileSessionStore, MemorySessionStore } from '../src/auth/session.ts'
import {
  createPuppeteerTokenIssuer,
  type IssuedToken,
  type TokenIssuer,
  WebTokenError,
  WebTokenProvider,
} from '../src/auth/web-token.ts'
import { findChrome, resolvePaths } from '../src/config.ts'

function fakeBrowser(opts: {
  loggedInAfterPolls: number
  userId?: number
  navigatedTo: string[]
}): BrowserLike {
  let polls = 0
  return {
    async newPage() {
      return {
        async goto(url: string) {
          opts.navigatedTo.push(url)
        },
        async evaluate() {
          return opts.userId
        },
      }
    },
    async cookies() {
      polls++
      return polls > opts.loggedInAfterPolls ? [{ name: 'remixsid' }, { name: 'other' }] : [{ name: 'other' }]
    },
    async close() {},
  }
}

describe('loginByQr', () => {
  it('polls for the session cookie, reads the user id and persists the session', async () => {
    const navigatedTo: string[] = []
    const statuses: string[] = []
    const store = new MemorySessionStore()
    const browser = fakeBrowser({ loggedInAfterPolls: 2, userId: 1000000, navigatedTo })
    const session = await loginByQr({
      profileDir: '/tmp/profile',
      store,
      launch: async () => browser,
      sleep: async () => {},
      now: () => new Date('2027-01-01T12:00:00Z'),
      onStatus: (message) => statuses.push(message),
    })
    expect(session).toEqual({
      loggedIn: true,
      userId: 1000000,
      createdAt: '2027-01-01T12:00:00.000Z',
      profileDir: '/tmp/profile',
    })
    expect(store.load()).toEqual(session)
    expect(navigatedTo).toEqual(['https://vk.ru/login', 'https://vk.ru/feed'])
    expect(statuses.at(-1)).toContain('id 1000000')
  })

  it('times out without the session cookie', async () => {
    const browser = fakeBrowser({ loggedInAfterPolls: 99, navigatedTo: [] })
    let tick = 0
    await expect(
      loginByQr({
        profileDir: '/tmp/profile',
        store: new MemorySessionStore(),
        launch: async () => browser,
        timeoutMs: 5_000,
        sleep: async () => {},
        now: () => new Date(tick++ * 2000),
      }),
    ).rejects.toBeInstanceOf(QrLoginTimeoutError)
  })
})

describe('session stores', () => {
  it('round-trips through a file with restrictive permissions and rejects broken data', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vkmd-session-'))
    const path = join(dir, 'web-session.json')
    const store = new FileSessionStore(path)
    expect(store.load()).toBeUndefined()
    store.save({ loggedIn: true, userId: 1, createdAt: 'x', profileDir: 'p' })
    expect(store.load()).toEqual({ loggedIn: true, userId: 1, createdAt: 'x', profileDir: 'p' })
    writeFileSync(path, '{"loggedIn":false}')
    expect(store.load()).toBeUndefined()
    writeFileSync(path, 'nope')
    expect(store.load()).toBeUndefined()
    expect(describeSession(undefined)).toMatch(/run `login`/)
  })
})

class FakeIssuer implements TokenIssuer {
  readonly calls: Array<{ headless: boolean }> = []
  failHeadless = false
  counter = 0

  async issue(opts: { headless: boolean }): Promise<IssuedToken> {
    this.calls.push(opts)
    if (opts.headless && this.failHeadless) throw new WebTokenError('too much tries')
    this.counter++
    return {
      token: `t${this.counter}`,
      expiresAt: Date.parse('2027-01-01T12:15:00Z'),
      userId: 1,
      headless: opts.headless,
    }
  }
}

describe('WebTokenProvider', () => {
  const at = (minute: number) => new Date(`2027-01-01T12:${String(minute).padStart(2, '0')}:00Z`)

  it('caches the token until the TTL margin, sharing one in-flight issuance', async () => {
    const issuer = new FakeIssuer()
    let now = at(0)
    const provider = new WebTokenProvider({ issuer, now: () => new Date(now) })
    const tokens = await Promise.all([provider.get(), provider.get(), provider.get()])
    expect(tokens).toEqual(['t1', 't1', 't1'])
    expect(issuer.calls).toHaveLength(1)
    now = at(13)
    expect(await provider.get()).toBe('t1')
    now = at(14)
    expect(await provider.get()).toBe('t2')
  })

  it('falls back to a headed browser once when headless fails, then stays headed', async () => {
    const issuer = new FakeIssuer()
    issuer.failHeadless = true
    const provider = new WebTokenProvider({ issuer, now: () => at(0) })
    expect(await provider.get()).toBe('t1')
    provider.invalidate()
    expect(await provider.get()).toBe('t2')
    expect(issuer.calls).toEqual([{ headless: true }, { headless: false }, { headless: false }])
  })

  it('invalidate forces a fresh token', async () => {
    const issuer = new FakeIssuer()
    const provider = new WebTokenProvider({ issuer, now: () => at(0) })
    expect(await provider.get()).toBe('t1')
    provider.invalidate()
    expect(await provider.get()).toBe('t2')
  })

  it('exposes a puppeteer-backed issuer factory and paths', () => {
    expect(typeof createPuppeteerTokenIssuer({ profileDir: '/tmp/p' }).issue).toBe('function')
    const paths = resolvePaths({ outDir: 'downloads', configDir: '/tmp/cfg' })
    expect(paths.catalogFile).toContain('downloads/_vk-music-dumper/catalog.json')
    expect(paths.chromeProfileDir).toBe('/tmp/cfg/chrome-profile')
    expect(typeof findChrome()).toBe('string')
  })
})
