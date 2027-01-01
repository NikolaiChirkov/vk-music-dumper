/**
 * Path B probe: from inside the logged-in vk.ru page context, (1) capture Service-Worker
 * network traffic while the audio section loads, (2) obtain the web token
 * (login.vk.ru/?act=web_token, app 6287487), (3) try the audio.* API on web.api.vk.ru with it,
 * (4) scrape a DOM sample of track rows.
 *   npm run spike:web-probe -- --owner <id>
 */
import { join } from 'node:path'
import pc from 'picocolors'
import type { Browser, Target } from 'puppeteer-core'
import {
  argValue,
  CHROME_PROFILE_DIR,
  die,
  hr,
  launchChrome,
  loadWebSession,
  redact,
  sleep,
  writeJson,
} from './lib.ts'

const VK = 'https://vk.ru'
const APP_ID = '6287487'
const owner = () => Number(argValue('--owner') ?? loadWebSession()?.userId ?? 0)

interface SwLog {
  targetUrl: string
  method: string
  url: string
  postData?: string
  status?: number
  mime?: string
}

function attachServiceWorkers(browser: Browser, log: SwLog[]): number {
  const targets = browser.targets().filter((t) => t.type() === 'service_worker')
  for (const target of targets) watchServiceWorker(target, log)
  browser.on('targetcreated', (t: Target) => {
    if (t.type() === 'service_worker') watchServiceWorker(t, log)
  })
  return targets.length
}

async function watchServiceWorker(target: Target, log: SwLog[]): Promise<void> {
  try {
    const cdp = await target.createCDPSession()
    await cdp.send('Network.enable')
    const pending = new Map<string, SwLog>()
    cdp.on(
      'Network.requestWillBeSent',
      (e: { requestId: string; request: { method: string; url: string; postData?: string } }) => {
        const req = e.request
        if (/\.(js|css|png|jpg|svg|woff2?|wasm)(\?|$)/.test(req.url)) return
        const entry = {
          targetUrl: target.url(),
          method: req.method,
          url: redact(req.url),
          postData: req.postData ? redact(req.postData).slice(0, 2000) : undefined,
        }
        pending.set(e.requestId, entry)
        log.push(entry)
        console.log(
          pc.dim(
            `  [sw] ${req.method} ${req.url.slice(0, 140)}${req.postData ? `  POST ${redact(req.postData).slice(0, 120)}` : ''}`,
          ),
        )
      },
    )
    cdp.on(
      'Network.responseReceived',
      (e: { requestId: string; response: { status: number; url: string; mimeType: string } }) => {
        const entry = pending.get(e.requestId)
        if (entry) {
          entry.status = e.response.status
          entry.mime = e.response.mimeType
        }
      },
    )
  } catch (e) {
    console.log(pc.dim(`  [sw] attach failed: ${e instanceof Error ? e.message : String(e)}`))
  }
}

async function pageFetch(
  page: import('puppeteer-core').Page,
  url: string,
  body: string,
): Promise<{ status: number; text: string }> {
  const result = await page.evaluate(
    `fetch(${JSON.stringify(url)}, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: ${JSON.stringify(body)}, credentials: 'include' })
      .then(async (r) => ({ status: r.status, text: await r.text() }))
      .catch((e) => ({ status: 0, text: 'FETCH_ERROR: ' + String(e) }))`,
  )
  return result as { status: number; text: string }
}

async function main(): Promise<void> {
  const ownerId = owner()
  if (!ownerId) die('Нет user_id — передай --owner <id>')
  const browser = await launchChrome(CHROME_PROFILE_DIR)
  const page = await browser.newPage()
  const swLog: SwLog[] = []
  const pageLog: SwLog[] = []
  page.on('request', (req) => {
    const url = req.url()
    if (
      !/al_audio|\/audio\?act=|catalog|web\.api\.vk\.ru\/method\/(audio|catalog|execute)|m3u8|vkuseraudio/.test(
        url,
      )
    )
      return
    const data = req.postData()
    pageLog.push({
      targetUrl: 'page',
      method: req.method(),
      url: redact(url),
      postData: data ? redact(data).slice(0, 2000) : undefined,
    })
    console.log(
      pc.dim(
        `  [page] ${req.method()} ${url.slice(0, 140)}${data ? `  POST ${redact(data).slice(0, 120)}` : ''}`,
      ),
    )
  })

  hr(`Открываю ${VK}/ (готовлю контекст)`)
  await page
    .goto(`${VK}/`, { waitUntil: 'networkidle2', timeout: 45_000 })
    .catch((e: Error) => console.log('goto:', e.message))
  const swCount = attachServiceWorkers(browser, swLog)
  const regs = await page
    .evaluate(
      `navigator.serviceWorker ? navigator.serviceWorker.getRegistrations().then(rs => rs.map(r => ({ scope: r.scope, active: r.active && r.active.scriptURL }))) : []`,
    )
    .catch(() => [])
  console.log('  Service Workers:', swCount, 'targets; registrations:', JSON.stringify(regs))

  hr(`Открываю ${VK}/audios${ownerId} и слушаю SW + страницу`)
  await page
    .goto(`${VK}/audios${ownerId}`, { waitUntil: 'networkidle2', timeout: 60_000 })
    .catch((e: Error) => console.log('goto:', e.message))
  await sleep(8000)
  console.log('  SW-запросов:', swLog.length, '| page-запросов:', pageLog.length)
  await page.screenshot({ path: join('spike', 'out', 'web-probe-1.png') }).catch(() => {})

  hr('Веб-токен (login.vk.ru/?act=web_token)')
  const tokenRes = await pageFetch(page, 'https://login.vk.ru/?act=web_token', `version=1&app_id=${APP_ID}`)
  let token = ''
  let tokenInfo: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(tokenRes.text) as { type?: string; data?: Record<string, unknown> }
    token = String(parsed.data?.access_token ?? '')
    tokenInfo = {
      type: parsed.type,
      expires: parsed.data?.expires,
      user_id: parsed.data?.user_id,
      tokenLen: token.length,
    }
  } catch {
    tokenInfo = { raw: redact(tokenRes.text).slice(0, 300) }
  }
  console.log(`  HTTP ${tokenRes.status} → ${JSON.stringify(tokenInfo)}`)
  if (!token) die('Веб-токен не получен')

  const probe = async (method: string, params: Record<string, string | number>): Promise<void> => {
    const body = new URLSearchParams({
      access_token: token,
      ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
    }).toString()
    const res = await pageFetch(
      page,
      `https://web.api.vk.ru/method/${method}?v=5.163&client_id=${APP_ID}&vk_platform=web2`,
      body,
    )
    let parsed: unknown
    try {
      parsed = JSON.parse(res.text)
    } catch {
      parsed = { nonJson: res.text.slice(0, 300) }
    }
    const summary = describe(parsed)
    console.log(`  ${method.padEnd(28)} ${String(res.status)} ${summary}`)
    results.push({
      method,
      params: Object.fromEntries(Object.entries(params)),
      status: res.status,
      body: JSON.parse(redact(JSON.stringify(parsed))),
    })
  }
  const results: Array<Record<string, unknown>> = []
  function describe(parsed: unknown): string {
    if (parsed === null || typeof parsed !== 'object') return String(parsed).slice(0, 100)
    const p = parsed as Record<string, unknown>
    if (p.error) {
      const e = p.error as Record<string, unknown>
      return pc.red(`error ${String(e.error_code)}: ${String(e.error_msg).slice(0, 90)}`)
    }
    const r = p.response
    if (Array.isArray(r))
      return (
        `response[] len=${r.length}; keys(0)=${r[0] && typeof r[0] === 'object' ? Object.keys(r[0]).slice(0, 14).join(',') : typeof r[0]}` +
        urlKinds(r)
      )
    if (r !== null && typeof r === 'object') {
      const o = r as Record<string, unknown>
      const items = Array.isArray(o.items) ? o.items : null
      return `keys=[${Object.keys(o).slice(0, 12).join(',')}]; count=${String(o.count)}${items ? ` items=${items.length} keys(0)=${items[0] && typeof items[0] === 'object' ? Object.keys(items[0]).slice(0, 14).join(',') : typeof items[0]}` : ''}${items ? urlKinds(items) : ''}`
    }
    return `response=${String(r).slice(0, 80)}`
  }
  function urlKinds(items: unknown[]): string {
    const kinds = new Map<string, number>()
    for (const it of items) {
      const u = (it as { url?: unknown })?.url
      const k = typeof u === 'string' && u ? (u.includes('m3u8') ? 'hls' : 'direct') : 'none'
      kinds.set(k, (kinds.get(k) ?? 0) + 1)
    }
    return ` url:${[...kinds].map(([k, n]) => `${k}=${n}`).join(',')}`
  }

  hr('API через веб-токен (web.api.vk.ru)')
  await probe('audio.getById', { audios: `${ownerId}_456240474` })
  await probe('audio.get', { owner_id: ownerId, count: 3, offset: 0 })
  await probe('audio.getCount', { owner_id: ownerId })
  await probe('audio.getIdsBySource', { owner_id: ownerId })
  await probe('audio.getPlaylists', { owner_id: ownerId, count: 5, offset: 0 })
  await probe('catalog.getAudio', { url: `${VK}/audios${ownerId}` })
  await probe('catalog.getSection', { url: `${VK}/audios${ownerId}`, need_blocks: 1 })
  await probe('catalog.getCatalog', {})
  await probe('audio.search', { q: 'example', count: 2 })
  await probe('users.get', { user_ids: ownerId })
  writeJson('web-probe', { ownerId, token: tokenInfo, sw: swLog, page: pageLog, results })

  hr('Образец DOM (строки треков)')
  const rows = await page.evaluate(`(() => {
    const as = Array.from(document.querySelectorAll('a[href^="/audio${ownerId}_"]'));
    return as.slice(0, 40).map(a => {
      let row = a; for (let i = 0; i < 8 && row.parentElement; i++) { row = row.parentElement; if ((row.innerText || '').match(/\\d+:\\d{2}/)) break; }
      const artist = row.querySelector('a[href^="/audio?performer"]') || row.querySelector('a[href*="performer=1"]');
      const img = row.querySelector('img');
      const dur = (row.innerText || '').match(/(\\d{1,2}:\\d{2})/);
      return { href: a.getAttribute('href'), title: (a.innerText || '').trim(), artist: artist ? (artist.innerText || '').trim() : null, cover: img ? img.getAttribute('src') : null, durationText: dur ? dur[1] : null, rowText: (row.innerText || '').replace(/\\s+/g, ' ').slice(0, 160), rowClass: row.className.slice(0, 80) };
    });
  })()`)
  writeJson('web-dom-sample', rows)
  const first = (rows as Array<Record<string, unknown>>)[0]
  console.log('  строк:', (rows as unknown[]).length, first ? JSON.stringify(first).slice(0, 400) : '')
  console.log(`\n→ spike/out/web-probe.json, web-dom-sample.json, web-probe-1.png`)
  await browser.close()
}

main().catch((error: unknown) => die(`Ошибка: ${error instanceof Error ? error.message : String(error)}`))
