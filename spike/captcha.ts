/**
 * New-type VK captcha (2025+). `captcha_img` is a stub picture ("Картинка не
 * поддерживается…"); the real challenge lives at `redirect_uri`
 * (https://id.vk.ru/not_robot_captcha?...). A human solves it in a real Chrome
 * window; the page yields a `success_token`, which is then sent with the
 * token request instead of captcha_sid/captcha_key (PROJECT.md 5.1).
 *
 * Sources: python273/vk_api#536, negezor/vk-io#581.
 */
import { mkdirSync } from 'node:fs'
import pc from 'picocolors'
import type { Page } from 'puppeteer-core'
import { CHROME_CAPTCHA_PROFILE_DIR, launchChrome, redact, sleep, writeJson } from './lib.ts'

export interface CaptchaSolve {
  successToken?: string
  remixstlid?: string
  cookieHeader: string
  notes: string[]
  timedOut: boolean
}

interface ScanState {
  token?: string
  notes: string[]
}

const TOKEN_RE = /success_token[="':\s]+([A-Za-z0-9._-]{6,})/

/** Looks for a success_token in arbitrary text (URL, body, message). Notes every occurrence, redacted. */
export function scanForSuccessToken(label: string, text: string, state: ScanState): void {
  const index = text.indexOf('success_token')
  if (index < 0) return
  const snippet = text.slice(Math.max(0, index - 60), index + 140)
  state.notes.push(`${label}: ${redact(snippet.replace(/\s+/g, ' '))}`)
  const match = text.match(TOKEN_RE)
  if (match?.[1] && !state.token) state.token = match[1]
}

function watch(page: Page, state: ScanState, tag: string): void {
  page.on('response', async (res) => {
    const url = res.url()
    scanForSuccessToken(`${tag} response-url`, url, state)
    const contentType = res.headers()['content-type'] ?? ''
    if (!/json|text|javascript/.test(contentType)) return
    try {
      const body = await res.text()
      if (body.length < 200_000) scanForSuccessToken(`${tag} body ${url.split('?')[0]}`, body, state)
    } catch {
      // body not available
    }
  })
  page.on('request', (req) => {
    const data = req.postData()
    if (data?.includes('success_token'))
      scanForSuccessToken(`${tag} post-data ${req.url().split('?')[0]}`, data, state)
  })
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return
    const url = frame.url()
    console.log(pc.dim(`  [chrome] → ${redact(url).slice(0, 110)}`))
    scanForSuccessToken(`${tag} navigation`, url, state)
  })
  page.on('console', (msg) => {
    const text = msg.text()
    if (/success_token|captcha/i.test(text)) scanForSuccessToken(`${tag} console`, text, state)
  })
}

/**
 * Opens the VK captcha in a headed Chrome, waits for a human, and captures the
 * resulting success_token + browser cookies. Keeps the window open until the
 * token shows up, the timeout elapses, or `manualPrompt` returns a token.
 */
export async function solveInBrowser(
  redirectUri: string,
  opts: { timeoutMs?: number; manualPrompt?: () => Promise<string> } = {},
): Promise<CaptchaSolve> {
  mkdirSync(CHROME_CAPTCHA_PROFILE_DIR, { recursive: true })
  const state: ScanState = { notes: [] }
  const browser = await launchChrome(CHROME_CAPTCHA_PROFILE_DIR)
  try {
    // The captcha is opened as a popup from a page on the auth origin, like VK's web SDK does,
    // so `window.opener.postMessage(...)` (variant=popup) has somewhere to land.
    const opener = await browser.newPage()
    await opener.evaluateOnNewDocument(`
      window.__vkmd = [];
      window.addEventListener('message', (e) => {
        try { window.__vkmd.push({ origin: e.origin, data: typeof e.data === 'string' ? e.data : JSON.stringify(e.data) }) }
        catch (err) { window.__vkmd.push({ origin: e.origin, data: String(e.data) }) }
      });
    `)
    watch(opener, state, 'opener')
    await opener
      .goto('https://id.vk.ru/', { waitUntil: 'domcontentloaded' })
      .catch((e: Error) => state.notes.push(`opener goto: ${e.message}`))

    let popup: Page | null = null
    try {
      const targetPromise = browser.waitForTarget(
        (t) => t.type() === 'page' && !t.subtype() && t.opener() === opener.target(),
        { timeout: 8000 },
      )
      await opener.evaluate(
        `(() => { window.open(${JSON.stringify(redirectUri)}, 'vkcaptcha', 'width=640,height=760'); return true })()`,
      )
      popup = await (await targetPromise).page()
    } catch (e) {
      state.notes.push(`popup blocked/absent: ${e instanceof Error ? e.message : String(e)}`)
    }

    let target: Page
    if (popup) {
      watch(popup, state, 'popup')
      target = popup
      console.log(pc.cyan('  Капча открыта в отдельном окне Chrome — решите её там.'))
    } else {
      await opener
        .goto(redirectUri, { waitUntil: 'domcontentloaded' })
        .catch((e: Error) => state.notes.push(`goto captcha: ${e.message}`))
      target = opener
      console.log(pc.cyan('  Капча открыта в окне Chrome — решите её там.'))
    }

    const started = Date.now()
    const timeoutMs = opts.timeoutMs ?? 3 * 60_000
    let movedAwayAt: number | undefined
    while (!state.token && Date.now() - started < timeoutMs) {
      await sleep(500)
      try {
        const current = target.url()
        scanForSuccessToken('page url', current, state)
        scanForSuccessToken('opener url', opener.url(), state)
        const messages = await opener.evaluate('JSON.stringify(window.__vkmd || [])').catch(() => '[]')
        scanForSuccessToken('postMessage', String(messages), state)
        // After a successful solve the captcha page (blank=1) navigates away or closes — give postMessage
        // a moment to arrive, then stop waiting instead of burning the whole timeout.
        if (
          !current.includes('not_robot_captcha') &&
          Date.now() - started > 3000 &&
          movedAwayAt === undefined
        ) {
          movedAwayAt = Date.now()
          state.notes.push(`captcha page navigated away → ${redact(current).slice(0, 120)}`)
        }
      } catch {
        state.notes.push('page closed (captcha window may have closed itself)')
        break
      }
      if (movedAwayAt !== undefined && Date.now() - movedAwayAt > 2500) break
    }
    const timedOut = !state.token
    if (timedOut && opts.manualPrompt) {
      console.log(pc.yellow('  success_token автоматически не найден.'))
      const manual = await opts.manualPrompt()
      if (manual) state.token = manual
    }

    const cookies = await browser.cookies().catch(() => [])
    const vkCookies = cookies.filter((c) => /(^|\.)vk\.(ru|com)$/.test(c.domain))
    const remixstlid = vkCookies.find((c) => c.name === 'remixstlid')?.value
    return {
      successToken: state.token,
      remixstlid,
      cookieHeader: vkCookies.map((c) => `${c.name}=${c.value}`).join('; '),
      notes: state.notes,
      timedOut,
    }
  } finally {
    writeJson('captcha-browser', { notes: state.notes, gotToken: Boolean(state.token) })
    await browser.close().catch(() => {})
  }
}
