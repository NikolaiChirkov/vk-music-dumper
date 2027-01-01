/**
 * Focused recon of the audio section (Path B): capture every request/response to
 * al_audio.php, /audio?act=…, web.api.vk.ru/method/(audio|catalog|execute)… with bodies,
 * then scroll (pagination) and start the first track (muted) to catch stream URLs.
 * Requires the logged-in Chrome profile (npm run spike:auth -- --qr).
 *   npm run spike:recon-audio -- --owner <id>
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import pc from 'picocolors'
import type { HTTPResponse, Page } from 'puppeteer-core'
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
  writeText,
} from './lib.ts'

interface Rec {
  t: number
  type: string
  method: string
  url: string
  status?: number
  postData?: string
  contentType?: string
  contentLength?: string
  body?: string
  rawUrl?: string
}

const VK = 'https://vk.ru'
const KEEP =
  /al_audio\.php|\/audio\?act=|\/audio\.php|web\.api\.vk\.ru\/method\/(audio|catalog|execute|likes|audio_catalog)|m3u8|vkuseraudio|\/mp3\/|\.mp3\?|catalog/i
const all: Rec[] = []
const kept: Rec[] = []

function attach(page: Page): void {
  page.on('response', async (res: HTTPResponse) => {
    try {
      const req = res.request()
      const url = res.url()
      const headers = res.headers()
      const rec: Rec = {
        t: Date.now(),
        type: req.resourceType(),
        method: req.method(),
        url: redact(url),
        status: res.status(),
        postData: redact(req.postData() ?? '').slice(0, 6000) || undefined,
        contentType: headers['content-type'],
        contentLength: headers['content-length'],
      }
      all.push(rec)
      if (!KEEP.test(url) && !(rec.type === 'media')) return
      const copy = { ...rec, rawUrl: url }
      if (rec.type !== 'media') {
        try {
          copy.body = (await res.text()).slice(0, 600_000)
        } catch {
          // body unavailable
        }
      }
      kept.push(copy)
      console.log(
        pc.dim(
          `  [${rec.type}] ${res.status()} ${req.method()} ${url.slice(0, 140)}${rec.postData ? `  POST ${rec.postData.slice(0, 160)}` : ''}${rec.contentLength ? `  (${rec.contentLength}B)` : ''}`,
        ),
      )
    } catch {
      // ignore
    }
  })
}

async function shot(page: Page, name: string): Promise<void> {
  await page
    .screenshot({ path: join('spike', 'out', name) })
    .catch((e: Error) => console.log(pc.dim(`  screenshot ${name}: ${e.message}`)))
}

async function audioStats(page: Page): Promise<string> {
  return String(
    await page
      .evaluate(`(() => {
      const q = (s) => document.querySelectorAll(s).length;
      return JSON.stringify({
        url: location.href, title: document.title,
        dataAudio: q('[data-audio]'), audioRow: q('.audio_row'), playlistBlocks: q('.AudioPlaylistBlock, .audio_playlist'),
        playButtons: q('.audio_row__play_new, [aria-label*="оспроизвести"], [aria-label*="Play"]'),
        buttons: Array.from(document.querySelectorAll('button, a, [role="button"]')).map(b => (b.innerText || b.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ')).filter(Boolean).slice(0, 80),
        globals: Object.keys(window).filter(k => /audio|catalog|music|player/i.test(k)),
        curKeys: window.cur ? Object.keys(window.cur).filter(k => /audio|catalog|playlist|section|oid|owner/i.test(k)) : null,
      });
    })()`)
      .catch(() => '{}'),
  )
}

async function main(): Promise<void> {
  const owner = Number(argValue('--owner') ?? loadWebSession()?.userId ?? 0)
  if (!owner) die('Нет user_id — передай --owner <id> или выполни npm run spike:auth -- --qr')
  const browser = await launchChrome(CHROME_PROFILE_DIR)
  const page = await browser.newPage()
  attach(page)
  const t0 = Date.now()
  const el = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`

  hr(`Открываю ${VK}/audios${owner}`)
  await page
    .goto(`${VK}/audios${owner}`, { waitUntil: 'networkidle2', timeout: 60_000 })
    .catch((e: Error) => console.log('goto:', e.message))
  await sleep(8000)
  console.log(`[${el()}]`, await audioStats(page))
  await shot(page, 'recon2-1.png')

  let stats = JSON.parse(await audioStats(page)) as {
    dataAudio?: number
    audioRow?: number
    playlistBlocks?: number
  }
  if (!stats.dataAudio && !stats.audioRow && !stats.playlistBlocks) {
    hr('Аудио-строк нет — кликаю «Музыка» в меню')
    const clicked = await page.evaluate(`(() => {
      const a = Array.from(document.querySelectorAll('a, [role="link"], li')).find(n => /^\\s*Музыка\\s*$/.test((n.innerText || '').trim()));
      if (!a) return null; a.click(); return (a.getAttribute('href') || a.innerText || '').trim();
    })()`)
    console.log('  клик:', clicked)
    await page.waitForNetworkIdle({ idleTime: 2500, timeout: 30_000 }).catch(() => {})
    await sleep(6000)
    console.log(`[${el()}]`, await audioStats(page))
    await shot(page, 'recon2-2.png')
    stats = JSON.parse(await audioStats(page)) as typeof stats
  }

  hr('Прокрутка (пагинация)')
  for (let i = 0; i < 6; i++) {
    await page.mouse.wheel({ deltaY: 3000 }).catch(() => {})
    await sleep(2000)
  }
  console.log(`[${el()}]`, await audioStats(page))
  await shot(page, 'recon2-3.png')

  hr('Запуск первого трека (звук выключен)')
  const played = await page.evaluate(`(() => {
    const sels = ['.audio_row__play_new', '.AudioPlaylistBlock__playButton', '[aria-label*="оспроизвести"]', '.audio_row [role="button"]', '[data-loc*="play"]'];
    for (const s of sels) { const el = document.querySelector(s); if (el) { el.click(); return s; } }
    return null;
  })()`)
  console.log('  play:', played)
  await sleep(8000)
  await shot(page, 'recon2-4.png')

  const html = await page.content().catch(() => '')
  writeText('recon2-page.html', html.slice(0, 8_000_000))
  writeJson('recon2', { owner, all: all.length, kept: kept.length, records: kept })
  writeJson('recon2-all', { records: all })
  writeFileSync(join('spike', 'out', 'recon2-stats.txt'), await audioStats(page))
  console.log(
    `\nВсего ответов: ${all.length}, важных: ${kept.length} → spike/out/recon2.json, recon2-all.json, recon2-page.html, recon2-*.png`,
  )
  await browser.close()
}

main().catch((error: unknown) => die(`Ошибка: ${error instanceof Error ? error.message : String(error)}`))
