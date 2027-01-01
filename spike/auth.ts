/**
 * Phase 0.2 — VK authentication for the dumper.
 *
 *   npm run spike:auth -- --qr              passwordless: "Войти по QR-коду" in Chrome, confirmed in the VK
 *                                           mobile app → logged-in web session (Path B). No password needed.
 *   npm run spike:auth                      password grant (login/password in the terminal) → API token
 *                                           (Path A); the new-type captcha is solved in a real Chrome window,
 *                                           sound captcha is the fallback.
 *
 * OAuth in the browser is NOT an option for app 2274003: oauth.vk.ru/authorize answers
 * {"error":"invalid_request","error_description":"incorrect app. Unavailable for apps with direct auth."}
 *
 * Nothing secret is printed or dumped: spike/out/auth-log.json is redacted.
 *
 * Captcha protocol (2025+, python273/vk_api#536, negezor/vk-io#581):
 *   1. request without remixstlid cookie → need_captcha (unsolvable, discard)
 *   2. re-request with Cookie: remixstlid=… → a fresh captcha with redirect_uri (id.vk.ru/not_robot_captcha)
 *   3. a human solves it in Chrome → success_token
 *   4. re-request with success_token=… (no captcha_sid/captcha_key) → access_token
 */
import { spawn } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Impit, Browser as ImpitBrowser } from 'impit'
import pc from 'picocolors'
import type { Page } from 'puppeteer-core'
import { solveInBrowser } from './captcha.ts'
import {
  API_BASE,
  argValue,
  buildUrl,
  CHROME_PROFILE_DIR,
  createClient,
  die,
  hasFlag,
  launchChrome,
  OAUTH_TOKEN_URL,
  prompt,
  promptHidden,
  redact,
  SPIKE_OUT,
  saveAuth,
  saveWebSession,
  sleep,
  VK_CLIENT,
  vkHeaders,
  writeJson,
} from './lib.ts'

interface OAuthResponse {
  access_token?: unknown
  user_id?: unknown
  expires_in?: unknown
  error?: unknown
  error_type?: unknown
  error_description?: unknown
  validation_type?: unknown
  validation_sid?: unknown
  phone_mask?: unknown
  redirect_uri?: unknown
  captcha_sid?: unknown
  captcha_img?: unknown
  captcha_track?: unknown
  is_sound_captcha_available?: unknown
  uiux_changes?: unknown
  remixstlid?: unknown
  [key: string]: unknown
}

const str = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : ''
const num = (value: unknown): number | undefined => {
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

function openInDefaultApp(path: string): void {
  const child = spawn('xdg-open', [path], { detached: true, stdio: 'ignore' })
  child.on('error', () => {})
  child.unref()
}

/** remixstlid exceeds 2^53, so JSON.parse silently loses trailing digits — pull it from the raw text. */
function remixstlidFromRaw(text: string): string | undefined {
  return text.match(/"remixstlid"\s*:\s*"?(\d{10,})"?/)?.[1]
}

async function fetchRemixstlid(client: Impit): Promise<string | undefined> {
  for (const origin of ['https://vk.ru/', 'https://vk.com/']) {
    const res = await client.fetch(origin, { headers: vkHeaders({ userAgent: VK_CLIENT.userAgent }) })
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
    const hit = setCookies.map((cookie) => cookie.match(/^remixstlid=([^;]+)/)?.[1]).find(Boolean)
    if (hit) return hit
  }
  return undefined
}

async function soundCaptcha(client: Impit, trackUrl: string, cookie: string | undefined): Promise<string> {
  const res = await client.fetch(trackUrl, {
    headers: { ...vkHeaders({ userAgent: VK_CLIENT.userAgent }), ...(cookie ? { Cookie: cookie } : {}) },
  })
  const bytes = Buffer.from(await res.bytes())
  const contentType = res.headers.get('content-type') ?? ''
  const ext = /ogg/.test(contentType) ? 'ogg' : /wav/.test(contentType) ? 'wav' : 'mp3'
  const path = join(SPIKE_OUT, `captcha-sound-${Date.now()}.${ext}`)
  await writeFile(path, bytes)
  console.log(
    `  звуковая капча: HTTP ${res.status} ${contentType} ${bytes.length}B → ${path} (открываю в плеере)`,
  )
  if (bytes.length < 1000) console.log(pc.dim(`  содержимое: ${bytes.toString('utf8').slice(0, 200)}`))
  else openInDefaultApp(path)
  return prompt('  код, который назвали в аудио: ')
}

function saveToken(
  token: string,
  extra: {
    userId?: number
    expiresIn?: number
    browser: ImpitBrowser
    source: 'password-grant' | 'browser-oauth'
  },
): void {
  saveAuth({
    token,
    userAgent: VK_CLIENT.userAgent,
    clientId: VK_CLIENT.clientId,
    browser: extra.browser,
    userId: extra.userId,
    obtainedAt: new Date().toISOString(),
    expiresIn: extra.expiresIn,
    source: extra.source,
  })
  console.log(pc.green('\n✓ Токен сохранён в ~/.config/vk-music-dumper/auth.json'))
  console.log(
    `  user_id: ${extra.userId ?? '?'}  expires_in: ${extra.expiresIn ?? '—'}  профиль TLS: ${extra.browser}  источник: ${extra.source}`,
  )
}

async function passwordGrant(): Promise<void> {
  const browser = (argValue('--browser') ?? 'chrome110') as ImpitBrowser
  const username = argValue('--username') ?? (await prompt('Логин VK (телефон или email): '))
  if (!username) die('Логин не введён.')
  const password = await promptHidden('Пароль (ввод не отображается): ')
  if (!password) die('Пароль не введён.')

  const client = createClient(browser, { 'User-Agent': VK_CLIENT.userAgent })
  const log: Array<Record<string, unknown>> = []

  let code: string | undefined
  let legacySid: string | undefined
  let legacyKey: string | undefined
  let cookie: string | undefined
  let successToken: string | undefined
  let browserCookie: string | undefined
  let browserRounds = 0
  let soundRounds = 0
  let captchaRounds = 0

  for (let attempt = 1; attempt <= 16; attempt++) {
    const url = buildUrl(OAUTH_TOKEN_URL, {
      grant_type: 'password',
      client_id: VK_CLIENT.clientId,
      client_secret: VK_CLIENT.clientSecret,
      username,
      password,
      scope: VK_CLIENT.scope,
      '2fa_supported': 1,
      force_sms: 1,
      v: VK_CLIENT.apiVersion,
      code,
      success_token: successToken,
      captcha_sid: legacySid,
      captcha_key: legacyKey,
    })
    const headers: Record<string, string> = { ...vkHeaders({ userAgent: VK_CLIENT.userAgent }) }
    if (cookie) headers.Cookie = cookie
    const res = await client.fetch(url, { headers })
    const text = await res.text()
    let json: OAuthResponse
    try {
      json = JSON.parse(text) as OAuthResponse
    } catch {
      die(`HTTP ${res.status}, не JSON: ${redact(text.slice(0, 300))}`)
    }
    const stlid = remixstlidFromRaw(text) ?? str(json.remixstlid)
    const safeBody = JSON.parse(redact(text)) as OAuthResponse
    log.push({
      attempt,
      status: res.status,
      sent: {
        code: Boolean(code),
        cookie: Boolean(cookie),
        successToken: Boolean(successToken),
        legacyCaptcha: Boolean(legacyKey),
      },
      body: safeBody,
    })
    writeJson('auth-log', log)

    if (typeof json.access_token === 'string' && json.access_token) {
      saveToken(json.access_token, {
        userId: num(json.user_id),
        expiresIn: num(json.expires_in),
        browser,
        source: 'password-grant',
      })
      return
    }

    const error = str(json.error)
    const description = str(json.error_description)
    console.log(
      pc.yellow(`\n[попытка ${attempt}] HTTP ${res.status} error=${error || '(нет)'}`) +
        (json.error_type ? ` error_type=${str(json.error_type)}` : '') +
        (description ? pc.dim(` — ${description}`) : ''),
    )

    if (error === 'need_captcha') {
      captchaRounds++
      writeJson(`captcha-${captchaRounds}`, safeBody)
      const redirectUri = str(json.redirect_uri)
      const isNewType =
        redirectUri.includes('not_robot_captcha') ||
        json.uiux_changes === true ||
        redirectUri.includes('id.vk.')
      const sid = str(json.captcha_sid)

      if (!isNewType) {
        legacySid = sid || legacySid
        legacyKey = undefined
        const imgUrl = str(json.captcha_img)
        if (imgUrl) {
          const img = await client.fetch(imgUrl, { headers })
          const path = join(SPIKE_OUT, `captcha-${captchaRounds}.img`)
          await writeFile(path, Buffer.from(await img.bytes()))
          console.log(`  капча (старый тип): ${path} (открываю в просмотрщике)`)
          openInDefaultApp(path)
        }
        legacyKey = await prompt('  текст с картинки: ')
        continue
      }

      if (successToken) {
        console.log(pc.yellow('  success_token отклонён — капчу нужно решить заново'))
        successToken = undefined
      }
      if (!cookie) {
        const value = stlid || (await fetchRemixstlid(client))
        if (value) {
          cookie = `remixstlid=${value}`
          console.log(
            pc.cyan(
              '  капча нового типа (not_robot_captcha). Повторяю запрос с remixstlid, чтобы получить решаемую капчу…',
            ),
          )
          continue
        }
        console.log(pc.yellow('  капча нового типа, remixstlid получить не удалось — пробую решить текущую'))
      }
      if (browserCookie && cookie !== browserCookie && browserRounds > 0) {
        cookie = browserCookie
        console.log(pc.cyan('  повторяю запрос с cookies браузера (новая капча будет привязана к ним)…'))
        continue
      }
      if (browserRounds < 2 && !hasFlag('--sound') && redirectUri) {
        browserRounds++
        console.log(pc.cyan(`  решаю капчу в Chrome (раунд ${browserRounds})…`))
        const solve = await solveInBrowser(redirectUri, {
          manualPrompt: () => prompt('  Вставьте success_token вручную (Enter — перейти к звуковой капче): '),
        })
        browserCookie = solve.cookieHeader || undefined
        for (const note of solve.notes.slice(0, 12)) console.log(pc.dim(`  · ${note}`))
        if (solve.successToken) {
          successToken = solve.successToken
          console.log(pc.green('  ✓ success_token получен — повторяю запрос'))
          continue
        }
        console.log(pc.yellow('  success_token не получен'))
      }
      if (json.captcha_track && soundRounds < 2) {
        soundRounds++
        const heard = await soundCaptcha(client, str(json.captcha_track), cookie)
        legacySid = sid || legacySid
        if (soundRounds === 1) {
          successToken = heard
          console.log('  повторяю запрос с кодом из аудио как success_token…')
        } else {
          successToken = undefined
          legacyKey = heard
          console.log('  повторяю запрос с кодом из аудио как captcha_key…')
        }
        continue
      }
      die(
        `Капчу пройти не удалось (раундов: ${captchaRounds}). Попробуй: npm run spike:auth -- --browser-oauth`,
      )
    }

    if (error === 'need_validation') {
      const type = str(json.validation_type)
      console.log(
        pc.cyan(`  нужна проверка: ${type || '?'}${json.phone_mask ? ` (${str(json.phone_mask)})` : ''}`),
      )
      if (type === '2fa_callreset') {
        const r = await client.fetch(
          buildUrl(`${API_BASE}auth.validatePhone`, {
            sid: str(json.validation_sid),
            v: VK_CLIENT.apiVersion,
          }),
          { headers },
        )
        console.log(`  validatePhone → HTTP ${r.status}: ${redact((await r.text()).slice(0, 200))}`)
      }
      if (json.redirect_uri) console.log(pc.dim(`  запасной вариант в браузере: ${str(json.redirect_uri)}`))
      code = await prompt(
        type === '2fa_callreset' ? '  последние 4 цифры номера входящего звонка: ' : '  код подтверждения: ',
      )
      continue
    }

    if (error === 'invalid_request') {
      console.log('  неверный код, попробуйте ещё раз.')
      code = await prompt('  код: ')
      continue
    }
    if (error === 'invalid_client') die('Неверный логин или пароль.')
    if (error.includes('Flood control') || str(json.error_type) === 'password_bruteforce_attempt') {
      die('VK: слишком много попыток — подождите и повторите позже.')
    }
    die(`Неизвестный ответ VK: ${JSON.stringify(safeBody).slice(0, 500)}`)
  }
  die('Превышено число попыток (16).')
}

/** Best-effort click on the first button/link whose text matches (and not `exclude`), in every frame. */
async function clickByText(page: Page, re: RegExp, exclude?: RegExp): Promise<string | null> {
  for (const frame of page.frames()) {
    try {
      const clicked = await frame.evaluate(`(() => {
        const re = new RegExp(${JSON.stringify(re.source)}, ${JSON.stringify(re.flags)});
        const exclude = ${exclude ? `new RegExp(${JSON.stringify(exclude.source)}, ${JSON.stringify(exclude.flags)})` : 'null'};
        const nodes = Array.from(document.querySelectorAll('button, a, [role="button"], [role="link"]'));
        const hit = nodes.find((n) => {
          const text = (n.innerText || n.getAttribute('aria-label') || n.textContent || '').trim();
          return re.test(text) && !(exclude && exclude.test(text));
        });
        if (!hit) return null;
        hit.click();
        return (hit.innerText || hit.getAttribute('aria-label') || '').trim().slice(0, 60);
      })()`)
      if (clicked) {
        console.log(pc.dim(`  [chrome] нажато: «${clicked}» (${redact(frame.url()).slice(0, 60)})`))
        return String(clicked)
      }
    } catch {
      // frame not accessible / navigated away
    }
  }
  return null
}

/**
 * Passwordless browser login to the VK site itself. Not OAuth — that is closed for app 2274003
 * ("Unavailable for apps with direct auth", PROJECT.md 9.8). Opens vk.ru/login in Chrome, auto-clicks
 * "Войти по QR-коду" (confirmed in the VK mobile app), waits for the session cookie, resolves the
 * user id. Result: a logged-in web session in the persistent Chrome profile + web-session.json (Path B).
 */
async function browserLogin(): Promise<void> {
  const loginUrl = argValue('--url') ?? 'https://vk.ru/login'
  const timeoutMs = Number(argValue('--timeout') ?? 10 * 60) * 1000
  const chrome = await launchChrome(CHROME_PROFILE_DIR)
  const page = await chrome.newPage()
  const notes: string[] = []
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) console.log(pc.dim(`  [chrome] → ${redact(frame.url()).slice(0, 110)}`))
  })
  await page
    .goto(loginUrl, { waitUntil: 'domcontentloaded' })
    .catch((e: Error) => notes.push(`goto: ${e.message}`))
  console.log(
    pc.cyan('\nВ окне Chrome: «Войти по QR-коду» → отсканируй приложением VK на телефоне и подтверди вход.'),
  )
  console.log(pc.dim('  Пароль не нужен. Если QR не появился сам — нажми кнопку в окне.'))

  const vkCookies = async () =>
    (await chrome.cookies().catch(() => [])).filter((c) => /(^|\.)vk\.(ru|com)$/.test(c.domain))
  const hasSession = (list: Awaited<ReturnType<typeof vkCookies>>) => list.some((c) => c.name === 'remixsid')

  let clickedQr = false
  const started = Date.now()
  let lastClickAttempt = 0
  let cookies = await vkCookies()
  while (Date.now() - started < timeoutMs && !hasSession(cookies)) {
    await sleep(1000)
    if (Date.now() - started > 2500 && Date.now() - lastClickAttempt > 2000) {
      lastClickAttempt = Date.now()
      // The landing page already shows the QR code; the button only appears under "Other sign-in options".
      if (!clickedQr)
        clickedQr = Boolean(
          await clickByText(page, /войти по qr|sign in with a qr|qr[- ]?code/i, /how to|как /i),
        )
    }
    cookies = await vkCookies()
  }
  const loggedIn = hasSession(cookies)

  let userId: number | undefined
  let audioPage: { url: string; title: string; dataAudio: number } | undefined
  if (loggedIn) {
    await sleep(1500)
    await page
      .goto('https://vk.ru/feed', { waitUntil: 'domcontentloaded' })
      .catch((e: Error) => notes.push(`goto feed: ${e.message}`))
    const html = await page.content().catch(() => '')
    const fromGlobal = Number(await page.evaluate('window.vk && window.vk.id').catch(() => 0))
    userId =
      Number.isFinite(fromGlobal) && fromGlobal > 0
        ? fromGlobal
        : num(html.match(/\bvk\s*=\s*\{[^}]*?\bid\s*:\s*(\d{4,})/)?.[1])
    notes.push(`userId source: ${fromGlobal > 0 ? 'window.vk.id' : userId ? 'html regex' : 'not found'}`)
    await sleep(1000)
    await page
      .goto(userId ? `https://vk.ru/audios${userId}` : 'https://vk.ru/audio', {
        waitUntil: 'domcontentloaded',
      })
      .catch((e: Error) => notes.push(`goto audios: ${e.message}`))
    await sleep(3000)
    const audiosHtml = await page.content().catch(() => '')
    audioPage = {
      url: redact(page.url()),
      title: await page.title().catch(() => ''),
      dataAudio: (audiosHtml.match(/data-audio="/g) ?? []).length,
    }
  }

  const finalUrl = redact(page.url())
  const title = await page.title().catch(() => '')
  const frameTexts: Array<{ url: string; text: string }> = []
  for (const frame of page.frames()) {
    try {
      frameTexts.push({
        url: redact(frame.url()).slice(0, 100),
        text: redact(String(await frame.evaluate('document.body ? document.body.innerText : ""'))).slice(
          0,
          400,
        ),
      })
    } catch {
      // frame gone
    }
  }
  await page
    .screenshot({ path: join(SPIKE_OUT, 'login-browser.png') })
    .catch((e: Error) => notes.push(`screenshot: ${e.message}`))
  writeJson('login-browser', {
    loginUrl,
    finalUrl,
    title,
    frameTexts,
    loggedIn,
    userId,
    cookieNames: cookies.map((c) => c.name),
    audioPage,
    notes,
  })
  await chrome.close().catch(() => {})

  if (!loggedIn) {
    console.log(`\n  URL: ${finalUrl}\n  Заголовок: ${title}`)
    for (const f of frameTexts)
      if (f.text) console.log(`  ${pc.dim(f.url)}\n    ${f.text.replace(/\s+/g, ' ').slice(0, 300)}`)
    die(`\nВойти не удалось (кука remixsid не появилась). Скриншот: ${join(SPIKE_OUT, 'login-browser.png')}`)
  }
  saveWebSession({
    loggedIn: true,
    profileDir: CHROME_PROFILE_DIR,
    cookieNames: cookies.map((c) => c.name),
    checkedAt: new Date().toISOString(),
    userId,
  })
  console.log(pc.green('\n✓ Веб-сессия VK сохранена в профиле Chrome (web-session.json).'))
  console.log(
    `  user_id: ${userId ?? '?'}   страница аудио: ${audioPage ? `${audioPage.url} — «${audioPage.title}», data-audio: ${audioPage.dataAudio}` : '—'}`,
  )
  console.log(pc.dim('  Дальше: npm run spike:recon'))
}

async function main(): Promise<void> {
  if (hasFlag('--help') || hasFlag('-h')) {
    console.log(`Использование:
  npm run spike:auth -- --qr              вход по QR-коду (VK ID) в Chrome, без пароля → веб-сессия для пути Б
  npm run spike:auth                      логин/пароль в терминале (нужен пароль) → токен API, путь А
  npm run spike:auth -- --sound           не открывать Chrome для капчи, сразу звуковая капча
  Флаги: --username <login>  --url <login url>  --timeout <sec>  --browser <impit profile: chrome110|chrome|okhttp4|…>`)
    return
  }
  if (hasFlag('--qr') || hasFlag('--browser-oauth') || hasFlag('--login')) return browserLogin()
  return passwordGrant()
}

main().catch((error: unknown) => die(`Ошибка: ${error instanceof Error ? error.message : String(error)}`))
