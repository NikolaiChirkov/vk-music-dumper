import type { PuppeteerLifeCycleEvent } from 'puppeteer-core'
import { launchChrome, readUserId } from './chrome.ts'
import type { SessionStore, WebSession } from './session.ts'

export type LoginMethod = 'qr' | 'password'

export interface Credentials {
  login: string
  password: string
}

export interface FrameLike {
  url(): string
  evaluate(pageFunction: string, ...args: unknown[]): Promise<unknown>
  type(selector: string, text: string): Promise<void>
}

export interface PageLike extends FrameLike {
  goto(
    url: string,
    options?: { waitUntil?: PuppeteerLifeCycleEvent | PuppeteerLifeCycleEvent[]; timeout?: number },
  ): Promise<unknown>
  frames(): FrameLike[]
}

export interface BrowserLike {
  newPage(): Promise<PageLike>
  cookies(): Promise<Array<{ name: string }>>
  close(): Promise<void>
  on(event: 'disconnected', handler: () => void): unknown
}

export type BrowserLauncher = (opts: { headless: boolean; profileDir: string }) => Promise<BrowserLike>

export interface LoginOptions {
  method?: LoginMethod
  credentials?: Credentials
  profileDir: string
  store: SessionStore
  timeoutMs?: number
  loginUrl?: string
  onStatus?: (message: string) => void
  onDebug?: (message: string) => void
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
  launch?: BrowserLauncher
}

export type LoginFailure = 'timeout' | 'rejected' | 'closed' | 'form'

export class LoginError extends Error {
  readonly reason: LoginFailure

  constructor(message: string, reason: LoginFailure) {
    super(message)
    this.name = 'LoginError'
    this.reason = reason
  }
}

export interface Flow {
  sleep: (ms: number) => Promise<void>
  now: () => Date
  onStatus: (message: string) => void
  hasSession: () => Promise<boolean>
  onDebug?: (message: string) => void
}

export const OTHER_METHODS =
  /other sign-in|sign in another way|другие способы|войти другим способом|другой способ|войти по (почте|паролю|номеру)/i
export const REJECTED =
  /too many attempts|try again later|слишком много попыток|incorrect (username|password|login|phone|email)|invalid (password|phone|email|login)|wrong password|неверн(ый|ая|ое|ого) (пароль|логин|номер|телефон|почт)|неправильн|не удалось войти|unable to log in|аккаунт (заблокирован|заблокировали)|\berror\b[^.]{0,160}\[\d+\]|ошибка[^.]{0,160}\[\d+\]/i
const FLOOD = /too many attempts|try again later|слишком много попыток|\[9\]/i
const FORM_TIMEOUT_MS = 15_000
const STEP_TIMEOUT_MS = 20_000
const MAX_ROUNDS = 4

export const VISIBLE_LOGIN_INPUT = 'input[name="login"]:not([type="radio"]):not([type="checkbox"])'
export const HAS_LOGIN_INPUT = `() => Array.from(document.querySelectorAll('${VISIBLE_LOGIN_INPUT}')).some((i) => i.offsetWidth || i.offsetHeight)`
export const HAS_PASSWORD_INPUT =
  '() => Array.from(document.querySelectorAll(\'input[type="password"]\')).some((i) => i.offsetWidth || i.offsetHeight)'
export const CLICK_OTHER_METHODS = `(() => {
  const nodes = Array.from(document.querySelectorAll('button, [role="button"], a'));
  const hit = nodes.find((n) => ${OTHER_METHODS.toString()}.test((n.innerText || '').trim()));
  if (!hit) return false;
  hit.click();
  return true;
})()`
export const SELECT_EMAIL_TAB = `(() => {
  const radios = Array.from(document.querySelectorAll('input[type="radio"][name="login-view"]'));
  const email = radios.find((r) => /email|почт/i.test(r.placeholder || ''));
  if (email) email.click();
  return Boolean(email);
})()`
export const FOCUS_LOGIN_INPUT = `(() => {
  const field = Array.from(document.querySelectorAll('${VISIBLE_LOGIN_INPUT}')).find((i) => i.offsetWidth || i.offsetHeight);
  if (!field) return false;
  field.focus();
  if (field.select) field.select();
  return true;
})()`
export const CLICK_SUBMIT = `(() => {
  const button = Array.from(document.querySelectorAll('button[type="submit"]')).find((b) => !b.disabled && (b.offsetWidth || b.offsetHeight));
  if (!button) return false;
  button.click();
  return true;
})()`

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export async function loginByQr(opts: LoginOptions): Promise<WebSession> {
  return login({ ...opts, method: 'qr' })
}

export async function loginWithPassword(
  opts: LoginOptions & { credentials: Credentials },
): Promise<WebSession> {
  return login({ ...opts, method: 'password' })
}

export async function login(opts: LoginOptions): Promise<WebSession> {
  const method = opts.method ?? 'qr'
  if (method === 'password' && !opts.credentials)
    throw new LoginError('Password login needs credentials', 'form')
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000
  const loginUrl = opts.loginUrl ?? 'https://vk.ru/login'
  const sleep = opts.sleep ?? defaultSleep
  const now = opts.now ?? (() => new Date())
  const launch = opts.launch ?? launchChrome
  const onStatus = opts.onStatus ?? (() => {})
  const browser = await launch({ headless: false, profileDir: opts.profileDir })
  let closed = false
  browser.on('disconnected', () => {
    closed = true
  })
  try {
    const page = await browser.newPage()
    await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {})
    const flow: Flow = {
      sleep,
      now,
      onStatus,
      hasSession: async () => {
        const cookies = await browser.cookies().catch(() => [])
        flow.onDebug?.(`cookies: ${cookies.map((cookie) => cookie.name).join(',') || '(none)'}`)
        return hasSessionCookie(cookies)
      },
      onDebug: opts.onDebug,
    }
    if (method === 'qr') {
      onStatus('Scan the QR code in the Chrome window with the VK app and confirm the login.')
    } else {
      onStatus('Opening the sign-in form…')
      await submitPassword(page, opts.credentials ?? { login: '', password: '' }, flow)
      onStatus(
        'Credentials submitted. Complete 2FA, captcha or the confirmation in the Chrome window if VK asks.',
      )
    }
    const session = await waitForSession(page, {
      ...flow,
      timeoutMs,
      isClosed: () => closed,
      profileDir: opts.profileDir,
    })
    opts.store.save(session)
    onStatus(`Logged in${session.userId ? ` as id ${session.userId}` : ''}.`)
    return session
  } finally {
    await browser.close().catch(() => {})
  }
}

type StepResult = { kind: 'password'; frame: FrameLike } | { kind: 'login-again'; frame: FrameLike }

export async function submitPassword(page: PageLike, credentials: Credentials, flow: Flow): Promise<void> {
  if (!credentials.login || !credentials.password)
    throw new LoginError('Login and password are required', 'form')
  if (await flow.hasSession()) return
  const deadline = flow.now().getTime() + FORM_TIMEOUT_MS + MAX_ROUNDS * STEP_TIMEOUT_MS
  if (!(await openSignInForm(page, flow, deadline))) return
  let lastLoginUrl = ''
  for (let round = 0; round < MAX_ROUNDS && flow.now().getTime() < deadline; round++) {
    const loginFrame = await findFrame(page, HAS_LOGIN_INPUT)
    if (!loginFrame) break
    lastLoginUrl = loginFrame.url()
    await typeLogin(loginFrame, credentials.login)
    await clickSubmit(loginFrame)
    flow.onStatus(
      round === 0
        ? 'Login submitted, waiting for the next step…'
        : 'Login re-entered on the VK ID page, waiting for the password field…',
    )
    const next = await waitForStep(
      page,
      flow,
      Math.min(STEP_TIMEOUT_MS, Math.max(0, deadline - flow.now().getTime())),
      async (): Promise<StepResult | undefined> => {
        const passwordFrame = await findFrame(page, HAS_PASSWORD_INPUT)
        if (passwordFrame) return { kind: 'password', frame: passwordFrame }
        const again = await findFrame(page, HAS_LOGIN_INPUT)
        if (again && again.url() !== lastLoginUrl) return { kind: 'login-again', frame: again }
        return undefined
      },
    )
    if (!next) {
      flow.onStatus(
        'No password field appeared: VK may have sent a confirmation to your phone instead. Finish in the Chrome window.',
      )
      return
    }
    if (next.kind === 'login-again') {
      flow.onStatus('VK asked for the login again on its sign-in page, re-entering it…')
      continue
    }
    await next.frame.type('input[type="password"]', credentials.password)
    await clickSubmit(next.frame)
    return
  }
}

async function openSignInForm(page: PageLike, flow: Flow, deadline: number): Promise<boolean> {
  let clicked = false
  while (flow.now().getTime() < deadline) {
    const rejected = await readRejection(page, flow.onDebug)
    if (rejected) throw new LoginError(rejected, 'rejected')
    if (await flow.hasSession()) return false
    if (await findFrame(page, HAS_LOGIN_INPUT)) return true
    const clicks = await Promise.all(
      page.frames().map((frame) => frame.evaluate(CLICK_OTHER_METHODS).catch(() => false)),
    )
    clicked = clicked || clicks.some(Boolean)
    await flow.sleep(500)
  }
  throw new LoginError(
    clicked
      ? 'The sign-in form did not open: VK may be blocking sign-ins from this network. Try later or use the QR code.'
      : 'Could not find the "Other sign-in options" control on the login page (VK may have changed it). Use the QR code.',
    'form',
  )
}

async function typeLogin(frame: FrameLike, login: string): Promise<void> {
  if (login.includes('@')) await frame.evaluate(SELECT_EMAIL_TAB).catch(() => null)
  await frame.evaluate(FOCUS_LOGIN_INPUT).catch(() => null)
  await frame.type(VISIBLE_LOGIN_INPUT, login)
}

async function clickSubmit(frame: FrameLike): Promise<void> {
  const clicked = await frame.evaluate(CLICK_SUBMIT).catch(() => false)
  if (clicked !== true) throw new LoginError('Could not find the submit button on the sign-in form', 'form')
}

async function waitForStep<T>(
  page: PageLike,
  flow: Flow,
  timeoutMs: number,
  probe: () => Promise<T | undefined>,
): Promise<T | undefined> {
  const started = flow.now().getTime()
  while (flow.now().getTime() - started < timeoutMs) {
    const rejected = await readRejection(page, flow.onDebug)
    if (rejected) throw new LoginError(rejected, 'rejected')
    if (await flow.hasSession()) return undefined
    const result = await probe()
    if (result) return result
    await flow.sleep(500)
  }
  return undefined
}

export async function waitForSession(
  page: PageLike,
  opts: Flow & { timeoutMs: number; isClosed: () => boolean; profileDir: string },
): Promise<WebSession> {
  const started = opts.now().getTime()
  while (opts.now().getTime() - started < opts.timeoutMs) {
    if (opts.isClosed())
      throw new LoginError('The browser window was closed before the login completed', 'closed')
    if (await opts.hasSession()) {
      await opts.sleep(1500)
      await page
        .goto('https://vk.ru/feed', { waitUntil: 'domcontentloaded', timeout: 60_000 })
        .catch(() => {})
      const userId = await readUserId(page).catch(() => undefined)
      return { loggedIn: true, userId, createdAt: opts.now().toISOString(), profileDir: opts.profileDir }
    }
    const rejected = await readRejection(page, opts.onDebug)
    if (rejected) throw new LoginError(rejected, 'rejected')
    await opts.sleep(1000)
  }
  throw new LoginError(`Login was not completed within ${Math.round(opts.timeoutMs / 1000)}s`, 'timeout')
}

async function findFrame(page: PageLike, probe: string): Promise<FrameLike | undefined> {
  for (const frame of page.frames()) {
    const found = await frame
      .evaluate(`(() => { try { return Boolean((${probe})()) } catch { return false } })()`)
      .catch(() => false)
    if (found === true) return frame
  }
  return undefined
}

export async function readRejection(
  page: PageLike,
  onDebug?: (message: string) => void,
): Promise<string | undefined> {
  for (const frame of page.frames()) {
    const text = await frame.evaluate('document.body ? document.body.innerText : ""').catch(() => '')
    if (typeof text !== 'string') continue
    const flat = text.replace(/\s+/g, ' ')
    onDebug?.(`${frame.url().slice(0, 60)} :: ${flat.slice(0, 160)}`)
    const message = parseRejection(flat)
    if (message) return message
  }
  return undefined
}

export async function hasSessionCookie(cookies: ReadonlyArray<{ name: string }>): Promise<boolean> {
  return cookies.some((cookie) => cookie.name === 'remixsid')
}

export function parseRejection(text: string): string | undefined {
  const flat = text.replace(/\s+/g, ' ')
  const match = REJECTED.exec(flat)
  if (!match) return undefined
  return FLOOD.test(flat)
    ? `${match[0].trim()} — VK is rate-limiting sign-ins from this network. Wait a few hours before trying again.`
    : match[0].trim()
}
