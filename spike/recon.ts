/**
 * Phase 0.6 — Puppeteer recon of the VK web client (Path B). Records every XHR/fetch/media
 * response while «Моя музыка» loads, paginates, and while the first track starts playing
 * (muted). Produces spike/out/recon.json, recon-page.html, recon-media.json (raw, short-lived
 * stream URLs for spike:hls --url) and a draft docs/web-protocol.md.
 *
 * Uses the persistent Chrome profile — run `npm run spike:auth -- --qr` first.
 *   npm run spike:recon              logged-in profile → record right away
 *   npm run spike:recon -- --login   no session yet: log in (QR) in the window, then press Enter
 *   npm run spike:recon -- --no-play do not start playback
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pc from 'picocolors'
import type { HTTPResponse, Page } from 'puppeteer-core'
import {
  argValue,
  CHROME_PROFILE_DIR,
  die,
  hasFlag,
  hr,
  launchChrome,
  loadAuth,
  loadWebSession,
  prompt,
  redact,
  sleep,
  writeJson,
  writeText,
} from './lib.ts'

interface Rec {
  t: string
  type: string
  method: string
  url: string
  status?: number
  postData?: string
  contentType?: string
  contentLength?: string
  body?: string
  pageUrl: string
}

const DOCS_DIR = fileURLToPath(new URL('../docs/', import.meta.url))
const VK = 'https://vk.ru'
const INTERESTING = /audio|catalog|al_[a-z]+\.php|\.m3u8|vkuseraudio|429\.html|login/i

const PLAY_SELECTORS = [
  '.audio_row__play_new',
  '.AudioPlaylistBlock__playButton',
  '.audio_playlist__play',
  '.MusicPlayButton',
  '[aria-label="Воспроизвести"]',
  '[aria-label*="Воспроизвести"]',
  '[data-loc*="play"]',
]

function attachRecorder(page: Page, records: Rec[], media: Rec[]): void {
  page.on('response', async (res: HTTPResponse) => {
    try {
      const req = res.request()
      const type = req.resourceType()
      const url = res.url()
      const interesting =
        type === 'xhr' ||
        type === 'fetch' ||
        type === 'media' ||
        (type === 'document' && INTERESTING.test(url))
      if (!interesting) return
      const headers = res.headers()
      const rec: Rec = {
        t: new Date().toISOString(),
        type,
        method: req.method(),
        url: redact(url),
        pageUrl: redact(page.url()),
        postData: redact(req.postData() ?? '').slice(0, 4000) || undefined,
        status: res.status(),
        contentType: headers['content-type'],
        contentLength: headers['content-length'],
      }
      if (type === 'media') {
        // Stream URLs are signed and short-lived: keep them raw locally for `spike:hls --url`.
        media.push({ ...rec, url })
      } else {
        try {
          rec.body = redact(await res.text()).slice(0, 30_000)
        } catch {
          // body no longer available (redirects, aborted navigations)
        }
      }
      records.push(rec)
      console.log(
        pc.dim(
          `  [${type}] ${res.status()} ${req.method()} ${url.split('?')[0]}${rec.postData ? ` +${rec.postData.length}B post` : ''}${headers['content-length'] ? ` ${headers['content-length']}B` : ''}`,
        ),
      )
    } catch {
      // never let recording break the page
    }
  })
}

function summarizeProtocol(records: Rec[]): string {
  const groups = new Map<
    string,
    {
      method: string
      types: Set<string>
      statuses: Set<number>
      postKeys: string[]
      postSample?: string
      bodySample?: string
      count: number
    }
  >()
  for (const r of records) {
    let key: string
    try {
      const u = new URL(r.url)
      key = `${r.method} ${u.origin}${u.pathname}`
    } catch {
      key = `${r.method} ${r.url}`
    }
    const g = groups.get(key) ?? {
      method: r.method,
      types: new Set(),
      statuses: new Set(),
      postKeys: [],
      count: 0,
    }
    g.count++
    g.types.add(r.type)
    if (r.status) g.statuses.add(r.status)
    if (r.postData && !g.postSample) {
      g.postSample = r.postData.slice(0, 500)
      try {
        g.postKeys = [...new URLSearchParams(r.postData).keys()]
      } catch {
        g.postKeys = []
      }
    }
    if (r.body && !g.bodySample && (r.type === 'xhr' || r.type === 'fetch'))
      g.bodySample = r.body.slice(0, 400).replace(/\s+/g, ' ')
    groups.set(key, g)
  }
  const cell = (s = '') => s.replace(/\|/g, '\\|').slice(0, 200)
  const lines = [
    '# VK web audio protocol (recon)',
    '',
    `Сгенерировано ${new Date().toISOString()} по записи сетевой активности страницы «Моя музыка» (spike/recon.ts).`,
    'Значения секретов заменены на `<redacted>`. Черновик для пути Б (Puppeteer-источник).',
    '',
    '| Endpoint | Тип | Статусы | n | POST-параметры | Пример POST | Пример ответа |',
    '|---|---|---|---|---|---|---|',
  ]
  for (const [key, g] of [...groups].sort((a, b) => b[1].count - a[1].count)) {
    lines.push(
      `| \`${cell(key)}\` | ${[...g.types].join(',')} | ${[...g.statuses].join(',')} | ${g.count} | ${cell(g.postKeys.join(', '))} | \`${cell(g.postSample ?? '')}\` | \`${cell(g.bodySample ?? '')}\` |`,
    )
  }
  lines.push('', '## Заметки', '', '- TODO: заполнить вручную после просмотра spike/out/recon.json', '')
  return lines.join('\n')
}

async function clickFirstPlay(page: Page): Promise<string | null> {
  for (const selector of PLAY_SELECTORS) {
    try {
      const ok = await page.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.click();
        return true;
      })()`)
      if (ok) {
        console.log(pc.dim(`  [chrome] play через ${selector}`))
        return selector
      }
    } catch {
      // selector not usable
    }
  }
  try {
    const clicked = await page.evaluate(`(() => {
      const nodes = Array.from(document.querySelectorAll('button, [role="button"]'));
      const hit = nodes.find((n) => /воспроизвести|play/i.test((n.getAttribute('aria-label') || n.innerText || '').trim()));
      if (!hit) return null;
      hit.click();
      return (hit.getAttribute('aria-label') || hit.innerText || '').trim().slice(0, 60);
    })()`)
    if (clicked) {
      console.log(pc.dim(`  [chrome] play по тексту: «${clicked}»`))
      return `text:${clicked}`
    }
  } catch {
    // ignore
  }
  return null
}

async function main(): Promise<void> {
  const web = loadWebSession()
  const auth = loadAuth()
  const userId = Number(argValue('--owner') ?? web?.userId ?? auth?.userId ?? 0)
  const browser = await launchChrome(CHROME_PROFILE_DIR)
  const page = await browser.newPage()
  const records: Rec[] = []
  const media: Rec[] = []
  attachRecorder(page, records, media)
  const target = userId ? `${VK}/audios${userId}` : `${VK}/audio`

  console.log(`Открываю ${target}`)
  await page
    .goto(target, { waitUntil: 'domcontentloaded' })
    .catch((e: Error) => console.log('goto:', e.message))
  const cookies = await page.cookies(`${VK}/`).catch(() => [])
  const loggedIn = cookies.some((c) => c.name === 'remixsid')
  if (!loggedIn || hasFlag('--login')) {
    console.log(
      pc.cyan('\nСессии нет: войди в открывшемся окне Chrome («Войти по QR-коду») и открой «Моя музыку».'),
    )
    await prompt('Enter — страница «Моя музыка» открыта, начать запись сетевой активности... ')
    await page
      .goto(target, { waitUntil: 'domcontentloaded' })
      .catch((e: Error) => console.log('goto:', e.message))
  }

  records.length = 0
  await sleep(4000)
  hr('Запись: прокрутка (пагинация)')
  for (let i = 0; i < 8; i++) {
    await page.mouse.wheel({ deltaY: 3000 }).catch(() => {})
    await sleep(1500)
  }
  let played: string | null = null
  if (!hasFlag('--no-play')) {
    hr('Запись: запуск первого трека (звук выключен)')
    played = await clickFirstPlay(page)
    if (!played) console.log(pc.yellow('  кнопку воспроизведения не нашёл — media-записи не будет'))
    await sleep(6000)
  }

  const finalUrl = redact(page.url())
  const html = await page.content().catch(() => '')
  const dataAudioCount = (html.match(/data-audio="/g) ?? []).length
  const title = await page.title().catch(() => '')
  console.log(
    `\nФинальный URL: ${finalUrl}\nЗаголовок: ${title}\ndata-audio атрибутов в HTML: ${dataAudioCount}\nЗаписано ${records.length} ответов (media: ${media.length})`,
  )
  writeText('recon-page.html', redact(html).slice(0, 5_000_000))
  writeText('recon-page.raw.html', html.slice(0, 5_000_000))
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1] ?? '')
    .filter((s) => s.length > 2000 && /audio/i.test(s))
  writeText(
    'recon-scripts.js',
    scripts
      .map((s, i) => `// ---- script ${i} (${s.length} chars) ----\n${s}`)
      .join('\n\n')
      .slice(0, 20_000_000),
  )
  writeJson('recon-scripts', { count: scripts.length, sizes: scripts.map((s) => s.length) })
  writeJson('recon', { target, finalUrl, title, dataAudioCount, played, records })
  writeJson('recon-media', {
    note: 'raw signed stream URLs, short-lived; feed to: npm run spike:hls -- --url <m3u8>',
    media,
  })
  mkdirSync(DOCS_DIR, { recursive: true })
  writeFileSync(join(DOCS_DIR, 'web-protocol.md'), summarizeProtocol(records))
  console.log(`→ spike/out/recon.json, recon-media.json, recon-page.html, docs/web-protocol.md`)
  await browser.close()
}

main().catch((error: unknown) => die(`Ошибка: ${error instanceof Error ? error.message : String(error)}`))
