import { hideWebdriverFlag, launchChrome } from './chrome.ts'

export const VK_WEB_APP_ID = '6287487'
export const VK_WEB_API_VERSION = '5.163'
export const WEB_TOKEN_URL = 'https://login.vk.ru/?act=web_token'

export interface IssuedToken {
  token: string
  expiresAt: number
  userId?: number
  headless: boolean
}

export interface TokenProvider {
  get(): Promise<string>
  invalidate(): void
}

export interface TokenIssuer {
  issue(opts: { headless: boolean }): Promise<IssuedToken>
}

export class WebTokenError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WebTokenError'
  }
}

interface TokenResponse {
  type?: string
  data?: { access_token?: string; expires?: number; user_id?: number }
  error_info?: string
}

export interface PuppeteerTokenIssuerOptions {
  profileDir: string
  launch?: typeof launchChrome
  timeoutMs?: number
  now?: () => Date
}

export function createPuppeteerTokenIssuer(opts: PuppeteerTokenIssuerOptions): TokenIssuer {
  const launch = opts.launch ?? launchChrome
  const now = opts.now ?? (() => new Date())
  return {
    async issue({ headless }) {
      const browser = await launch({ headless, profileDir: opts.profileDir, timeoutMs: opts.timeoutMs })
      try {
        const page = await browser.newPage()
        if (headless) await hideWebdriverFlag(page)
        await page
          .goto('https://vk.ru/', { waitUntil: 'domcontentloaded', timeout: opts.timeoutMs ?? 20_000 })
          .catch(() => {})
        const text = await page.evaluate(
          `fetch(${JSON.stringify(WEB_TOKEN_URL)}, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'version=1&app_id=${VK_WEB_APP_ID}', credentials: 'include' }).then((r) => r.text())`,
        )
        let parsed: TokenResponse
        try {
          parsed = JSON.parse(String(text)) as TokenResponse
        } catch {
          throw new WebTokenError(`Non-JSON response from web_token: ${String(text).slice(0, 120)}`)
        }
        const data = parsed.data ?? {}
        const token = data.access_token
        if (!token)
          throw new WebTokenError(`web_token: ${parsed.type ?? '?'} ${parsed.error_info ?? ''}`.trim())
        const expiresAt = Number(data.expires ?? 0) * 1000
        return {
          token,
          expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : now().getTime() + 10 * 60_000,
          userId: data.user_id,
          headless,
        }
      } finally {
        await browser.close().catch(() => {})
      }
    },
  }
}

export interface WebTokenProviderOptions {
  issuer: TokenIssuer
  ttlMarginMs?: number
  headless?: boolean
  now?: () => Date
  onIssue?: (token: IssuedToken) => void
}

export class WebTokenProvider implements TokenProvider {
  private readonly issuer: TokenIssuer
  private readonly ttlMarginMs: number
  private readonly headless: boolean
  private readonly now: () => Date
  private readonly onIssue?: (token: IssuedToken) => void
  private current: IssuedToken | undefined
  private inFlight: Promise<IssuedToken> | undefined
  private headedFallback = false

  constructor(opts: WebTokenProviderOptions) {
    this.issuer = opts.issuer
    this.ttlMarginMs = opts.ttlMarginMs ?? 60_000
    this.headless = opts.headless ?? true
    this.now = opts.now ?? (() => new Date())
    this.onIssue = opts.onIssue
  }

  currentToken(): IssuedToken | undefined {
    return this.current
  }

  invalidate(): void {
    this.current = undefined
  }

  async get(): Promise<string> {
    if (this.current && this.now().getTime() + this.ttlMarginMs < this.current.expiresAt)
      return this.current.token
    if (!this.inFlight) {
      this.inFlight = this.issue()
    }
    try {
      const token = await this.inFlight
      return token.token
    } finally {
      this.inFlight = undefined
    }
  }

  private async issue(): Promise<IssuedToken> {
    try {
      this.current = await this.issuer.issue({ headless: this.headless && !this.headedFallback })
    } catch (error) {
      if (!this.headless || this.headedFallback) throw error
      this.headedFallback = true
      this.current = await this.issuer.issue({ headless: false })
    }
    this.onIssue?.(this.current)
    return this.current
  }
}

export class StaticTokenProvider implements TokenProvider {
  private readonly token: string

  constructor(token: string) {
    this.token = token
  }

  get(): Promise<string> {
    return Promise.resolve(this.token)
  }

  invalidate(): void {}
}
