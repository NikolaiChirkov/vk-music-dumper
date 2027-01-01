import { launchChrome, readUserId } from './chrome.ts'
import type { SessionStore, WebSession } from './session.ts'

export interface PageLike {
  goto(url: string, options?: { waitUntil?: string; timeout?: number }): Promise<unknown>
  evaluate(pageFunction: string, ...args: unknown[]): Promise<unknown>
}

export interface BrowserLike {
  newPage(): Promise<PageLike>
  cookies(): Promise<Array<{ name: string }>>
  close(): Promise<void>
}

export type BrowserLauncher = (opts: { headless: boolean; profileDir: string }) => Promise<BrowserLike>

export interface QrLoginOptions {
  profileDir: string
  store: SessionStore
  timeoutMs?: number
  loginUrl?: string
  onStatus?: (message: string) => void
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
  launch?: BrowserLauncher
}

export class QrLoginTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Login was not completed within ${Math.round(timeoutMs / 1000)}s`)
    this.name = 'QrLoginTimeoutError'
  }
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export async function hasSessionCookie(cookies: ReadonlyArray<{ name: string }>): Promise<boolean> {
  return cookies.some((cookie) => cookie.name === 'remixsid')
}

export async function loginByQr(opts: QrLoginOptions): Promise<WebSession> {
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000
  const loginUrl = opts.loginUrl ?? 'https://vk.ru/login'
  const sleep = opts.sleep ?? defaultSleep
  const now = opts.now ?? (() => new Date())
  const launch = opts.launch ?? launchChrome
  const onStatus = opts.onStatus ?? (() => {})
  const browser = await launch({ headless: false, profileDir: opts.profileDir })
  try {
    const page = await browser.newPage()
    await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {})
    onStatus('Scan the QR code in the Chrome window with the VK app and confirm the login.')
    const started = now().getTime()
    let loggedIn = false
    while (now().getTime() - started < timeoutMs) {
      if (await hasSessionCookie(await browser.cookies().catch(() => []))) {
        loggedIn = true
        break
      }
      await sleep(1000)
    }
    if (!loggedIn) throw new QrLoginTimeoutError(timeoutMs)

    await sleep(1500)
    await page.goto('https://vk.ru/feed', { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {})
    const userId = Number(await page.evaluate('window.vk && window.vk.id').catch(() => undefined))
    const session: WebSession = {
      loggedIn: true,
      userId: Number.isFinite(userId) && userId > 0 ? userId : undefined,
      createdAt: now().toISOString(),
      profileDir: opts.profileDir,
    }
    opts.store.save(session)
    onStatus(`Logged in${userId ? ` as id ${userId}` : ''}.`)
    return session
  } finally {
    await browser.close().catch(() => {})
  }
}

export async function refreshSessionUserId(
  profileDir: string,
  store: SessionStore,
  launch: typeof launchChrome = launchChrome,
): Promise<WebSession | undefined> {
  const session = store.load()
  if (!session) return undefined
  const browser = await launch({ headless: true, profileDir })
  try {
    const page = await browser.newPage()
    await page.goto('https://vk.ru/feed', { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {})
    const userId = await readUserId(page)
    if (userId && userId !== session.userId) {
      const next = { ...session, userId }
      store.save(next)
      return next
    }
    return session
  } finally {
    await browser.close().catch(() => {})
  }
}
