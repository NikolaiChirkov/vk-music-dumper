/**
 * Shared helpers for Phase 0 spikes. Throwaway-ish code: Phase 2 replaces
 * this with properly tested modules under src/.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import type { Browser } from 'impit'
import { Impit } from 'impit'
import pc from 'picocolors'
import type { Browser as ChromeBrowser } from 'puppeteer-core'
import puppeteer from 'puppeteer-core'

/** Constants of the official VK Android client, as used by the OSS vkpymusic library. */
export const VK_CLIENT = {
  clientId: '2274003',
  clientSecret: process.env.VK_CLIENT_SECRET ?? '',
  userAgent: 'VKAndroidApp/4.13.1-1206 (Android 4.4.3; SDK 19; armeabi; ; ru)',
  apiVersion: '5.131',
  scope: 'audio,offline',
} as const

export const API_BASE = 'https://api.vk.com/method/'
export const OAUTH_TOKEN_URL = 'https://oauth.vk.com/token'

const SPIKE_DIR = fileURLToPath(new URL('.', import.meta.url))
export const SPIKE_OUT = join(SPIKE_DIR, 'out')
export const CONFIG_DIR = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'vk-music-dumper')
export const AUTH_FILE = join(CONFIG_DIR, 'auth.json')

export interface AuthFile {
  token: string
  userAgent: string
  clientId: string
  browser: Browser
  userId?: number
  obtainedAt: string
  expiresIn?: number
  source: 'password-grant' | 'browser-oauth'
}

export function loadAuth(): AuthFile | null {
  if (!existsSync(AUTH_FILE)) return null
  try {
    const parsed = JSON.parse(readFileSync(AUTH_FILE, 'utf8')) as AuthFile
    return typeof parsed.token === 'string' && parsed.token.length > 0 ? parsed : null
  } catch {
    return null
  }
}

export function requireAuth(): AuthFile {
  const auth = loadAuth()
  if (!auth) die(`Нет токена. Сначала выполни: npm run spike:auth (файл ${AUTH_FILE})`)
  return auth
}

export function saveAuth(auth: AuthFile): void {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 })
  const tmp = `${AUTH_FILE}.tmp`
  writeFileSync(tmp, JSON.stringify(auth, null, 2), { mode: 0o600 })
  renameSync(tmp, AUTH_FILE)
  chmodSync(AUTH_FILE, 0o600)
}

export function createClient(browser: Browser = 'chrome110', headers: Record<string, string> = {}): Impit {
  return new Impit({ browser, headers, timeout: 30_000 })
}

export function vkHeaders(auth: Pick<AuthFile, 'userAgent'>): Record<string, string> {
  return { 'User-Agent': auth.userAgent }
}

export function buildUrl(base: string, params: Record<string, string | number | undefined>): string {
  const url = new URL(base)
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, String(value))
  }
  return url.toString()
}

const SECRET_PARAMS =
  /(access_token|password|client_secret|access_key|captcha_key|captcha_sid|sig|hash|token)=([^&\s"']+)/g
const SECRET_JSON =
  /"(access_token|password|client_secret|access_key|captcha_key|captcha_sid|token)"\s*:\s*"([^"]*)"/g

/** Mask secrets in URLs / JSON before they reach a log or a dump. */
export function redact(input: string): string {
  return input.replace(SECRET_JSON, '"$1": "<redacted>"').replace(SECRET_PARAMS, '$1=<redacted>')
}

export class VkApiError extends Error {
  code: number
  details: unknown
  constructor(code: number, message: string, details: unknown) {
    super(message)
    this.name = 'VkApiError'
    this.code = code
    this.details = details
  }
}

/** GET api.vk.com/method/<method> with vkpymusic's default params. Returns the raw JSON envelope. */
export async function vkGet(
  client: Impit,
  auth: AuthFile,
  method: string,
  params: Record<string, string | number | undefined> = {},
  opts: { extended?: boolean } = {},
): Promise<Record<string, unknown>> {
  const url = buildUrl(`${API_BASE}${method}`, {
    https: 1,
    lang: 'ru',
    extended: opts.extended === false ? undefined : 1,
    v: VK_CLIENT.apiVersion,
    access_token: auth.token,
    ...params,
  })
  const res = await client.fetch(url, { headers: vkHeaders(auth) })
  const text = await res.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new VkApiError(0, `HTTP ${res.status}: non-JSON response`, redact(text.slice(0, 500)))
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    throw new VkApiError(0, `HTTP ${res.status}: unexpected JSON shape`, json)
  }
  const envelope = json as Record<string, unknown>
  if ('response' in envelope) return envelope
  if ('error' in envelope) {
    const error = envelope.error
    if (typeof error === 'string') throw new VkApiError(0, error, envelope)
    if (error !== null && typeof error === 'object') {
      const e = error as Record<string, unknown>
      throw new VkApiError(Number(e.error_code ?? 0), String(e.error_msg ?? 'Unknown error'), envelope)
    }
    throw new VkApiError(0, `Unknown error shape: ${JSON.stringify(error).slice(0, 200)}`, envelope)
  }
  return envelope
}

export function writeJson(name: string, data: unknown): string {
  mkdirSync(SPIKE_OUT, { recursive: true })
  const path = join(SPIKE_OUT, name.endsWith('.json') ? name : `${name}.json`)
  writeFileSync(path, JSON.stringify(data, null, 2))
  return path
}

export const writeText = (name: string, text: string): string => {
  mkdirSync(SPIKE_OUT, { recursive: true })
  const path = join(SPIKE_OUT, name)
  writeFileSync(path, text)
  return path
}

export const CHROME_PATH = process.env.CHROME_PATH ?? '/usr/bin/google-chrome'
/** Persistent profile for interactive logins (browser-oauth, QR, recon): keeps the VK session between runs. */
export const CHROME_PROFILE_DIR = join(CONFIG_DIR, 'chrome-profile')
/** Separate profile for solving captchas: short-lived, nothing valuable inside. */
export const CHROME_CAPTCHA_PROFILE_DIR = join(CONFIG_DIR, 'chrome-captcha-profile')
/** Marker: the persistent Chrome profile holds a logged-in VK web session (cookie names only, no values). */
export const WEB_SESSION_FILE = join(CONFIG_DIR, 'web-session.json')

export interface WebSessionFile {
  loggedIn: boolean
  profileDir: string
  cookieNames: string[]
  checkedAt: string
  userId?: number
}

export function saveWebSession(session: WebSessionFile): void {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 })
  const tmp = `${WEB_SESSION_FILE}.tmp`
  writeFileSync(tmp, JSON.stringify(session, null, 2), { mode: 0o600 })
  renameSync(tmp, WEB_SESSION_FILE)
}

export function loadWebSession(): WebSessionFile | null {
  if (!existsSync(WEB_SESSION_FILE)) return null
  try {
    return JSON.parse(readFileSync(WEB_SESSION_FILE, 'utf8')) as WebSessionFile
  } catch {
    return null
  }
}

export type Chrome = ChromeBrowser

export async function launchChrome(profileDir: string, opts: { headless?: boolean } = {}): Promise<Chrome> {
  mkdirSync(profileDir, { recursive: true })
  return puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: opts.headless ?? false,
    userDataDir: profileDir,
    ignoreDefaultArgs: opts.headless ? ['--enable-automation'] : [],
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

/**
 * Issues the short-lived VK web token (app 6287487) from a real browser context.
 * login.vk.ru rejects non-browser clients with "too much tries" (checked with impit chrome110/151/155/okhttp4).
 */
export async function issueWebToken(
  opts: { headless?: boolean; timeoutMs?: number } = {},
): Promise<{ token: string; expires: number; userId?: number; headless: boolean }> {
  const headless = opts.headless ?? true
  const chrome = await launchChrome(CHROME_PROFILE_DIR, { headless })
  try {
    const page = await chrome.newPage()
    if (headless) {
      await page
        .evaluateOnNewDocument(`Object.defineProperty(navigator, 'webdriver', { get: () => undefined })`)
        .catch(() => {})
    }
    // The homepage never goes network-idle (long-polls), and the token call only needs the profile's
    // cookies: domcontentloaded is enough and keeps token issuance under a few seconds.
    await page
      .goto('https://vk.ru/', { waitUntil: 'domcontentloaded', timeout: opts.timeoutMs ?? 20_000 })
      .catch(() => {})
    const text = await page.evaluate(
      `fetch('https://login.vk.ru/?act=web_token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'version=1&app_id=6287487', credentials: 'include' }).then((r) => r.text())`,
    )
    const parsed = JSON.parse(String(text)) as {
      type?: string
      data?: { access_token?: string; expires?: number; user_id?: number }
      error_info?: string
    }
    const token = parsed.data?.access_token
    if (!token) throw new Error(`web_token: ${parsed.type} ${parsed.error_info ?? ''}`)
    const data = parsed.data ?? {}
    return { token, expires: Number(data.expires ?? 0), userId: data.user_id, headless }
  } finally {
    await chrome.close().catch(() => {})
  }
}

/** All cookies from the persistent profile (first load with network idle, so server-set cookies like httoken are there). */
export async function exportCookies(): Promise<Record<string, string>> {
  const chrome = await launchChrome(CHROME_PROFILE_DIR, { headless: true })
  try {
    const page = await chrome.newPage()
    await page.goto('https://vk.ru/', { waitUntil: 'networkidle2', timeout: 45_000 }).catch(() => {})
    const out: Record<string, string> = {}
    for (const c of await chrome.cookies()) {
      if (!/(^|\.)vk\.(ru|com)$|\.login\.vk\.ru$|\.api\.vk\.ru$/.test(c.domain)) continue
      if (ANALYTICS_COOKIE.test(c.name)) continue
      out[c.name] = c.value
    }
    return out
  } finally {
    await chrome.close().catch(() => {})
  }
}

const ANALYTICS_COOKIE =
  /^(tmr_|_ym|mdd$|p$|domain_sid|remixscreen_|remixgp|remixcav|remixuac|remixuas|remixsf|remixpuad|remixnsid|remixseenads|remixlang)/

export function readJson<T = unknown>(name: string): T | null {
  const path = join(SPIKE_OUT, name.endsWith('.json') ? name : `${name}.json`)
  if (!existsSync(path)) return null
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export function die(message: string, code = 1): never {
  console.error(pc.red(message))
  process.exit(code)
}

export function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag)
  return index >= 0 ? process.argv[index + 1] : undefined
}

export function hasFlag(flag: string): boolean {
  return process.argv.includes(flag)
}

export function prompt(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    rl.question(question, (answer) => {
      rl.close()
      resolve(answer.trim())
    })
  })
}

/** Reads a line without echoing it (raw mode). Falls back to a plain prompt when stdin is not a TTY. */
export function promptHidden(question: string): Promise<string> {
  const stdin = process.stdin
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') return prompt(question)
  return new Promise((resolve) => {
    process.stdout.write(question)
    stdin.setRawMode(true)
    stdin.resume()
    const decoder = new StringDecoder('utf8')
    let buffer = ''
    const finish = (value: string, exitCode = 0) => {
      stdin.setRawMode(false)
      stdin.pause()
      stdin.off('data', onData)
      process.stdout.write('\n')
      if (exitCode !== 0) process.exit(exitCode)
      resolve(value)
    }
    const onData = (chunk: Buffer): void => {
      for (const ch of decoder.write(chunk)) {
        if (ch === '\r' || ch === '\n') {
          finish(buffer)
          return
        }
        if (ch === '\u0003' || ch === '\u0004') {
          finish('', 130)
          return
        }
        if (ch === '\u007f' || ch === '\b') {
          buffer = buffer.slice(0, -1)
          continue
        }
        if (ch < ' ') continue
        buffer += ch
      }
    }
    stdin.on('data', onData)
  })
}

export function hr(title: string): void {
  console.log(
    `\n${pc.dim('─'.repeat(4))} ${pc.bold(title)} ${pc.dim('─'.repeat(Math.max(0, 60 - title.length)))}`,
  )
}
