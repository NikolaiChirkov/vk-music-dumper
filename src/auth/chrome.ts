import { mkdirSync } from 'node:fs'
import type { Browser, Page } from 'puppeteer-core'
import puppeteer from 'puppeteer-core'
import { findChrome } from '../config.ts'

export interface LaunchOptions {
  headless?: boolean
  profileDir: string
  timeoutMs?: number
}

export class ChromeUnavailableError extends Error {
  constructor() {
    super('Chrome executable not found. Set CHROME_PATH to a Chrome/Chromium binary.')
    this.name = 'ChromeUnavailableError'
  }
}

export async function launchChrome(opts: LaunchOptions): Promise<Browser> {
  const executablePath = findChrome()
  if (!executablePath) throw new ChromeUnavailableError()
  const headless = opts.headless ?? false
  mkdirSync(opts.profileDir, { recursive: true })
  return puppeteer.launch({
    executablePath,
    headless,
    userDataDir: opts.profileDir,
    timeout: opts.timeoutMs ?? 30_000,
    ignoreDefaultArgs: headless ? ['--enable-automation'] : [],
    args: [
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-popup-blocking',
      '--mute-audio',
      '--lang=ru-RU',
    ],
    defaultViewport: null,
  })
}

export async function hideWebdriverFlag(page: Page): Promise<void> {
  await page
    .evaluateOnNewDocument(`Object.defineProperty(navigator, 'webdriver', { get: () => undefined })`)
    .catch(() => {})
}

export async function readUserId(page: {
  evaluate(pageFunction: string): Promise<unknown>
}): Promise<number | undefined> {
  const fromGlobal = await page.evaluate('window.vk && window.vk.id').catch(() => undefined)
  const id = Number(fromGlobal)
  return Number.isFinite(id) && id > 0 ? id : undefined
}
