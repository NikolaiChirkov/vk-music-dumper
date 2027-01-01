import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  type BrowserLike,
  CLICK_OTHER_METHODS,
  CLICK_SUBMIT,
  FOCUS_LOGIN_INPUT,
  type FrameLike,
  HAS_LOGIN_INPUT,
  HAS_PASSWORD_INPUT,
  login,
  loginByQr,
  loginWithPassword,
  type PageLike,
  parseRejection,
  SELECT_EMAIL_TAB,
} from '../src/auth/login.ts'
import { describeSession, FileSessionStore, MemorySessionStore } from '../src/auth/session.ts'
import {
  createPuppeteerTokenIssuer,
  type IssuedToken,
  type TokenIssuer,
  WebTokenError,
  WebTokenProvider,
} from '../src/auth/web-token.ts'
import { findChrome, resolvePaths } from '../src/config.ts'

interface FakeState {
  otherMethods: boolean
  landingForm: boolean
  vkIdPage: boolean
  passwordStep: boolean
  text: string
  loggedIn: boolean
  userId?: number
}

interface HarnessOptions {
  pollsBeforeLogin?: number
  vkIdReasks?: boolean
  onPasswordSubmit?: (state: FakeState) => void
}

function fakeHarness(opts: HarnessOptions = {}) {
  const log: string[] = []
  const navigatedTo: string[] = []
  const state: FakeState = {
    otherMethods: true,
    landingForm: false,
    vkIdPage: false,
    passwordStep: false,
    text: '',
    loggedIn: false,
  }
  let polls = 0
  let submits = 0
  let disconnected: (() => void) | undefined
  const submit = (): boolean => {
    submits++
    log.push('submit')
    if (submits === 1) {
      if (opts.vkIdReasks === false) state.passwordStep = true
      else state.vkIdPage = true
    } else if (submits === 2 && !state.passwordStep) {
      state.passwordStep = true
    } else {
      opts.onPasswordSubmit?.(state)
    }
    return true
  }
  const makeFrame = (host: string): FrameLike => ({
    url: () => `https://${host}/`,
    async evaluate(pageFunction: string) {
      if (pageFunction.includes('window.vk')) return state.userId
      if (pageFunction.includes('document.body')) return state.text
      if (pageFunction.includes(CLICK_OTHER_METHODS)) {
        if (!state.otherMethods) return false
        log.push('click-other-methods')
        state.landingForm = true
        return true
      }
      if (pageFunction.includes(HAS_LOGIN_INPUT)) return state.landingForm
      if (pageFunction.includes(HAS_PASSWORD_INPUT)) return state.passwordStep
      if (pageFunction.includes(SELECT_EMAIL_TAB)) {
        log.push('select-email-tab')
        return true
      }
      if (pageFunction.includes(FOCUS_LOGIN_INPUT)) {
        log.push('focus')
        return true
      }
      if (pageFunction.includes(CLICK_SUBMIT)) return submit()
      return false
    },
    async type(selector: string, text: string) {
      log.push(
        `type ${selector.replace(/^input\[name="login"\].*$/, 'login').replace('input[type="password"]', 'password')} ${text}`,
      )
    },
  })
  const landing = makeFrame('vk.test')
  const idPage = makeFrame('id.test')
  const current = (): FrameLike => (state.vkIdPage ? idPage : landing)
  const page: PageLike = {
    url: () => current().url(),
    evaluate: (fn, ...args) => current().evaluate(fn, ...args),
    type: (selector, text) => current().type(selector, text),
    async goto(url: string) {
      navigatedTo.push(url)
    },
    frames: () => [current()],
  }
  const browser: BrowserLike = {
    async newPage() {
      return page
    },
    async cookies() {
      polls++
      if (opts.pollsBeforeLogin !== undefined && polls > opts.pollsBeforeLogin) state.loggedIn = true
      return state.loggedIn ? [{ name: 'remixsid' }] : [{ name: 'other' }]
    },
    async close() {},
    on(event, handler) {
      if (event === 'disconnected') disconnected = handler
      return this
    },
  }
  return { browser, state, log, navigatedTo, disconnect: () => disconnected?.() }
}

const noSleep = (): Promise<void> => Promise.resolve()
const yieldSleep = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
const fixedNow = () => new Date('2027-01-01T12:00:00Z')
function ticking(): () => Date {
  let t = Date.parse('2027-01-01T12:00:00Z')
  return () => {
    t += 1000
    return new Date(t)
  }
}

describe('QR login', () => {
  it('polls for the session cookie, reads the user id and persists the session', async () => {
    const { browser, navigatedTo } = fakeHarness({ pollsBeforeLogin: 2 })
    const store = new MemorySessionStore()
    const statuses: string[] = []
    const session = await loginByQr({
      profileDir: '/tmp/profile',
      store,
      launch: async () => browser,
      sleep: noSleep,
      now: fixedNow,
      onStatus: (message) => statuses.push(message),
    })
    expect(session).toEqual({
      loggedIn: true,
      createdAt: '2027-01-01T12:00:00.000Z',
      profileDir: '/tmp/profile',
    })
    expect(store.load()).toEqual(session)
    expect(navigatedTo).toEqual(['https://vk.ru/login', 'https://vk.ru/feed'])
    expect(statuses[0]).toMatch(/Scan the QR code/)
  })

  it('times out without the session cookie and fails when the window is closed', async () => {
    const slow = fakeHarness()
    let tick = 0
    await expect(
      loginByQr({
        profileDir: '/tmp/profile',
        store: new MemorySessionStore(),
        launch: async () => slow.browser,
        timeoutMs: 5_000,
        sleep: noSleep,
        now: () => new Date(tick++ * 2000),
      }),
    ).rejects.toMatchObject({ name: 'LoginError', reason: 'timeout' })
    const closed = fakeHarness()
    const pending = loginByQr({
      profileDir: '/tmp/profile',
      store: new MemorySessionStore(),
      launch: async () => closed.browser,
      sleep: yieldSleep,
      now: ticking(),
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    closed.disconnect()
    await expect(pending).rejects.toMatchObject({ name: 'LoginError', reason: 'closed' })
  })
})

describe('password login', () => {
  const passwordFlow = (
    browser: BrowserLike,
    store = new MemorySessionStore(),
    loginName = 'me@example.com',
    password = 's3cret',
  ) =>
    loginWithPassword({
      profileDir: '/tmp/profile',
      store,
      credentials: { login: loginName, password },
      launch: async () => browser,
      sleep: yieldSleep,
      now: ticking(),
    })
  const loggedIn = (state: FakeState): void => {
    state.loggedIn = true
  }

  it('fills the landing form, re-enters the login on the VK ID page, types the password and persists the session', async () => {
    const { browser, log, navigatedTo } = fakeHarness({ onPasswordSubmit: loggedIn })
    const store = new MemorySessionStore()
    const session = await passwordFlow(browser, store)
    expect(session).toMatchObject({ loggedIn: true, profileDir: '/tmp/profile' })
    expect(store.load()).toEqual(session)
    expect(log).toEqual([
      'click-other-methods',
      'select-email-tab',
      'focus',
      'type login me@example.com',
      'submit',
      'select-email-tab',
      'focus',
      'type login me@example.com',
      'submit',
      'type password s3cret',
      'submit',
    ])
    expect(navigatedTo).toEqual(['https://vk.ru/login', 'https://vk.ru/feed'])
  })

  it('handles the flow where the password field follows the landing form directly', async () => {
    const { browser, log } = fakeHarness({ vkIdReasks: false, onPasswordSubmit: loggedIn })
    expect((await passwordFlow(browser)).loggedIn).toBe(true)
    expect(log.filter((entry) => entry.startsWith('type login'))).toHaveLength(1)
    expect(log.at(-1)).toBe('submit')
  })

  it('reads the user id after the login and keeps the phone tab for phone numbers', async () => {
    const withId = fakeHarness({ onPasswordSubmit: loggedIn })
    withId.state.userId = 42
    expect(await passwordFlow(withId.browser)).toMatchObject({ loggedIn: true, userId: 42 })
    const phone = fakeHarness({ onPasswordSubmit: loggedIn })
    await passwordFlow(phone.browser, undefined, '+7 900 000 00 00', 'x')
    expect(phone.log).not.toContain('select-email-tab')
  })

  it('reports VK rejections instead of waiting forever', async () => {
    const flood = fakeHarness({
      onPasswordSubmit: (state) => {
        state.text = 'Error Too many attempts. Please try again later. [9] Close'
      },
    })
    await expect(passwordFlow(flood.browser, undefined, 'me@example.com', 'bad')).rejects.toMatchObject({
      name: 'LoginError',
      reason: 'rejected',
      message: expect.stringMatching(/rate-limiting/),
    })
    const wrong = fakeHarness({
      vkIdReasks: false,
      onPasswordSubmit: (state) => {
        state.text = 'Неверный пароль'
      },
    })
    await expect(passwordFlow(wrong.browser, undefined, 'me@example.com', 'bad')).rejects.toMatchObject({
      reason: 'rejected',
      message: 'Неверный пароль',
    })
    const coded = fakeHarness({
      vkIdReasks: false,
      onPasswordSubmit: (state) => {
        state.text = 'Ошибка Превышен лимит попыток [9]'
      },
    })
    await expect(passwordFlow(coded.browser, undefined, 'me@example.com', 'bad')).rejects.toMatchObject({
      reason: 'rejected',
      message: expect.stringMatching(/rate-limiting/),
    })
  })

  it('succeeds without a password step when VK logs the user in right after the login', async () => {
    const { browser, state } = fakeHarness()
    state.loggedIn = true
    expect((await passwordFlow(browser)).loggedIn).toBe(true)
  })

  it('fails clearly when the form cannot be opened or credentials are missing', async () => {
    const { browser, state } = fakeHarness()
    state.otherMethods = false
    await expect(passwordFlow(browser, undefined, 'a', 'b')).rejects.toMatchObject({ reason: 'form' })
    let launched = 0
    const launch = async (): Promise<BrowserLike> => {
      launched++
      return browser
    }
    await expect(
      login({ method: 'password', profileDir: '/tmp/profile', store: new MemorySessionStore(), launch }),
    ).rejects.toMatchObject({
      reason: 'form',
    })
    expect(launched).toBe(0)
  })

  it('recognises rejections in English and Russian', () => {
    expect(
      parseRejection('Sign in to VK\n Error Too many attempts. Please try again later. [9] Close'),
    ).toMatch(/rate-limiting/)
    expect(parseRejection('Не удалось войти. Неверный пароль')).toBe('Не удалось войти')
    expect(parseRejection('Слишком много попыток. Попробуйте позже.')).toMatch(/rate-limiting/)
    expect(parseRejection('Ошибка Превышен лимит попыток [9]')).toMatch(/rate-limiting/)
    expect(
      parseRejection('Sign in to VK Enter the phone number or email address linked to this account'),
    ).toBeUndefined()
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
