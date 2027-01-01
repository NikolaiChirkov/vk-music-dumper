/**
 * Path B core check:
 *   1. export session cookies from the persistent Chrome profile (headless) → ~/.config/…/session.json (0600)
 *   2. web token: impit attempt (expected to fail, kept for the record) → Puppeteer headless → headed fallback
 *   3. impit → web.api.vk.ru audio.get (with / without cookies)
 *   4. download every stream variant of track #0 via impit, probe each with ffprobe / music-metadata
 *   5. native fetch vs impit on the media URLs (TLS filter, PROJECT.md 9.5)
 *   npm run spike:web-session
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Impit } from 'impit'
import { parseFile } from 'music-metadata'
import pLimit from 'p-limit'
import pc from 'picocolors'
import {
  argValue,
  CONFIG_DIR,
  createClient,
  die,
  exportCookies,
  hr,
  issueWebToken,
  loadWebSession,
  redact,
  SPIKE_OUT,
  sleep,
  writeJson,
  writeText,
} from './lib.ts'
import { decryptAes128Cbc, detectCodec, type HlsPlaylist, ivForSequence, parseM3u8, sha256 } from './m3u8.ts'

const APP_ID = '6287487'
const FFMPEG = process.env.FFMPEG ?? 'ffmpeg'
const FFPROBE = process.env.FFPROBE ?? 'ffprobe'
const SESSION_FILE = join(CONFIG_DIR, 'session.json')
const CHROME_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36'

interface Session {
  cookies: Record<string, string>
  exportedAt: string
}

const cookieHeader = (map: Record<string, string>): string =>
  Object.entries(map)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')

async function impitWebToken(
  client: Impit,
  cookie: string,
): Promise<{ status: number; text: string; ms: number }> {
  const started = Date.now()
  const res = await client.fetch('https://login.vk.ru/?act=web_token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: 'https://vk.ru',
      Referer: 'https://vk.ru/',
      'User-Agent': CHROME_UA,
      Cookie: cookie,
    },
    body: `version=1&app_id=${APP_ID}`,
  })
  return { status: res.status, text: redact(await res.text()).slice(0, 120), ms: Date.now() - started }
}

interface Stream {
  type: string
  url: string
  fallback_url?: string
}
interface Track {
  id: number
  owner_id: number
  artist: string
  title: string
  duration: number
  url: string
  audio_streams?: Stream[]
  [key: string]: unknown
}

async function api<T = Record<string, unknown>>(
  client: Impit,
  token: string,
  method: string,
  params: Record<string, string | number>,
  cookie?: string,
): Promise<{ status: number; ms: number; json: T }> {
  const started = Date.now()
  const body = new URLSearchParams({
    access_token: token,
    ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
  }).toString()
  const res = await client.fetch(
    `https://web.api.vk.ru/method/${method}?v=5.163&client_id=${APP_ID}&vk_platform=web2`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://vk.ru',
        Referer: 'https://vk.ru/',
        'User-Agent': CHROME_UA,
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body,
    },
  )
  // Raw JSON on purpose: redacting here would destroy `sig=` in signed stream URLs (bit me once).
  const json = JSON.parse(await res.text()) as T
  return { status: res.status, ms: Date.now() - started, json }
}

async function downloadHls(
  client: Impit,
  url: string,
  label: string,
): Promise<{ data: Buffer; playlist: HlsPlaylist; stats: string }> {
  const first = await client.fetch(url)
  const text = await first.text()
  if (!first.ok) throw new Error(`playlist HTTP ${first.status}: ${text.slice(0, 120)}`)
  writeText(`web-${label}-level0.m3u8`, text.replace(/URI="[^"]+"/g, 'URI="<…>"'))
  let playlist = parseM3u8(text, url)
  let level = 0
  if (playlist.isMaster) {
    const best = [...playlist.variants].sort((a, b) => b.bandwidth - a.bandwidth)[0]
    if (!best) throw new Error('master without variants')
    const second = await client.fetch(best.url)
    const t2 = await second.text()
    writeText(`web-${label}-level1.m3u8`, t2.replace(/URI="[^"]+"/g, 'URI="<…>"'))
    playlist = parseM3u8(t2, best.url)
    level = 1
  }
  const keys = new Map<string, Buffer>()
  const limit = pLimit(8)
  const parts: Buffer[] = new Array(playlist.segments.length)
  let encrypted = 0
  await Promise.all(
    playlist.segments.map((seg, i) =>
      limit(async () => {
        const headers: Record<string, string> = {}
        if (seg.byterange)
          headers.Range = `bytes=${seg.byterange.offset}-${seg.byterange.offset + seg.byterange.length - 1}`
        const res = await client.fetch(seg.url, { headers })
        if (!res.ok) throw new Error(`segment ${i} HTTP ${res.status}`)
        let data: Buffer = Buffer.from(await res.bytes())
        if (seg.key) {
          encrypted++
          let key = keys.get(seg.key.url)
          if (!key) {
            const kr = await client.fetch(seg.key.url)
            if (!kr.ok) throw new Error(`key HTTP ${kr.status}`)
            key = Buffer.from(await kr.bytes())
            keys.set(seg.key.url, key)
          }
          data = decryptAes128Cbc(data, key, seg.key.iv ?? ivForSequence(seg.seq))
        }
        parts[i] = data
      }),
    ),
  )
  let init: Buffer = Buffer.alloc(0)
  if (playlist.map) {
    const mr = await client.fetch(playlist.map.url)
    init = Buffer.from(await mr.bytes())
  }
  const data = Buffer.concat([init, ...parts])
  const stats = `level=${level} segments=${playlist.segments.length} encrypted=${encrypted} keys=${keys.size} map=${playlist.map ? 'yes' : 'no'} byterange=${playlist.segments.filter((s) => s.byterange).length} tags=[${playlist.tagNames.join(' ')}]`
  return { data, playlist, stats }
}

function probe(path: string): string {
  const r = spawnSync(FFPROBE, [
    '-v',
    'error',
    '-show_entries',
    'stream=codec_name,profile,sample_rate,channels,bit_rate:format=format_name,duration,bit_rate,size',
    '-of',
    'json',
    path,
  ])
  if (r.status !== 0) return pc.red(`ffprobe exit ${r.status}: ${r.stderr.toString().trim().slice(0, 160)}`)
  const j = JSON.parse(r.stdout.toString() || '{}') as {
    streams?: Array<Record<string, string>>
    format?: Record<string, string>
  }
  const s = j.streams?.[0]
  return `codec=${s?.codec_name ?? '?'} profile=${s?.profile ?? '-'} sr=${s?.sample_rate ?? '-'} ch=${s?.channels ?? '-'} br=${s?.bit_rate ?? '-'} | format=${j.format?.format_name} dur=${j.format?.duration} size=${j.format?.size}`
}

async function mm(path: string): Promise<string> {
  try {
    const m = await parseFile(path)
    return `music-metadata: container=${m.format.container} codec=${m.format.codec} bitrate=${m.format.bitrate} duration=${m.format.duration?.toFixed(1)} lossless=${m.format.lossless}`
  } catch (e) {
    return `music-metadata: ERR ${e instanceof Error ? e.message : String(e)}`
  }
}

async function main(): Promise<void> {
  hr('1. Экспорт cookies из профиля Chrome (headless)')
  const cookies = await exportCookies()
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 })
  const tmp = `${SESSION_FILE}.tmp`
  writeFileSync(
    tmp,
    JSON.stringify({ cookies, exportedAt: new Date().toISOString() } satisfies Session, null, 2),
    { mode: 0o600 },
  )
  renameSync(tmp, SESSION_FILE)
  chmodSync(SESSION_FILE, 0o600)
  console.log(
    `  cookies (${Object.keys(cookies).length}): ${Object.keys(cookies).join(', ')} → ${SESSION_FILE}`,
  )
  const client = createClient('chrome110', { 'User-Agent': CHROME_UA })

  hr('2. Веб-токен')
  const impitAttempt = await impitWebToken(client, cookieHeader(cookies))
  console.log(
    `  impit chrome110 + cookies     → HTTP ${impitAttempt.status} ${impitAttempt.ms}ms ${pc.red(impitAttempt.text)}`,
  )
  let issued: Awaited<ReturnType<typeof issueWebToken>>
  try {
    issued = await issueWebToken({ headless: true })
    console.log(
      `  puppeteer headless             → ${pc.green('token OK')} len=${issued.token.length} expires=${new Date(issued.expires * 1000).toISOString()} user_id=${issued.userId}`,
    )
  } catch (e) {
    console.log(
      `  puppeteer headless             → ${pc.red(e instanceof Error ? e.message : String(e))}; пробую headed`,
    )
    issued = await issueWebToken({ headless: false })
    console.log(
      `  puppeteer headed               → ${pc.green('token OK')} expires=${new Date(issued.expires * 1000).toISOString()}`,
    )
  }

  hr('3. audio.get через impit')
  const ownerId = Number(argValue('--owner') ?? loadWebSession()?.userId ?? issued.userId ?? 0)
  if (!ownerId) die('Нет user_id — передай --owner <id>')
  const withCookie = await api(
    client,
    issued.token,
    'audio.get',
    { owner_id: ownerId, count: 2, offset: 0 },
    cookieHeader(cookies),
  )
  console.log(
    `  с cookies:    HTTP ${withCookie.status} ${withCookie.ms}ms count=${String((withCookie.json as { response?: { count?: number } }).response?.count)}`,
  )
  await sleep(300)
  const noCookie = await api(client, issued.token, 'audio.get', { owner_id: ownerId, count: 2, offset: 0 })
  console.log(
    `  без cookies:  HTTP ${noCookie.status} ${noCookie.ms}ms count=${String((noCookie.json as { response?: { count?: number } }).response?.count)}`,
  )
  const items =
    (noCookie.json as { response?: { items?: Track[] } }).response?.items ??
    (withCookie.json as { response?: { items?: Track[] } }).response?.items ??
    []
  if (!items[0]) die('audio.get без items')
  const track = items[0]
  console.log(
    `  track: ${track.artist} — ${track.title} (${track.duration}s) id=${track.owner_id}_${track.id}`,
  )
  writeJson('web-session-track', JSON.parse(redact(JSON.stringify(track))))

  hr('4. Скачивание вариантов потоков (impit chrome110, Chrome UA)')
  mkdirSync(SPIKE_OUT, { recursive: true })
  const results: Array<Record<string, unknown>> = []
  const variants: Array<{ label: string; url: string }> = [
    { label: 'url_mp3_siren', url: track.url },
    ...(track.audio_streams ?? []).map((s) => ({ label: `stream_${s.type}`, url: s.url })),
  ]
  for (const v of variants) {
    const t0 = Date.now()
    const safe = v.label.replace(/[^a-z0-9]+/gi, '_')
    try {
      const isHls = v.url.includes('m3u8') || /hls/.test(v.label)
      if (isHls) {
        const { data, stats } = await downloadHls(client, v.url, safe)
        const codec = detectCodec(data.subarray(0, 400))
        const rawPath = join(SPIKE_OUT, `web-${safe}.raw`)
        writeFileSync(rawPath, data)
        const out = join(
          SPIKE_OUT,
          `web-${safe}.${codec === 'aac' || codec === 'ts' || codec === 'mp4' ? 'm4a' : codec === 'mp3' ? 'mp3' : 'bin'}`,
        )
        // Stream copy into .m4a: ADTS AAC and MPEG-TS (AAC inside) both remux without re-encoding.
        if (codec === 'aac' || codec === 'ts')
          execFileSync(FFMPEG, [
            '-y',
            '-loglevel',
            'error',
            '-f',
            codec === 'ts' ? 'mpegts' : 'aac',
            '-i',
            rawPath,
            '-c',
            'copy',
            '-movflags',
            '+faststart',
            out,
          ])
        else writeFileSync(out, data)
        console.log(`  ${v.label.padEnd(18)} ${stats}; codec=${codec}; ${data.length}B; ${Date.now() - t0}ms`)
        console.log(`  ${''.padEnd(18)} ${probe(out)}`)
        console.log(`  ${''.padEnd(18)} ${await mm(out)}`)
        results.push({ label: v.label, ok: true, stats, probe: probe(out) })
      } else {
        const res = await client.fetch(v.url)
        const data = Buffer.from(await res.bytes())
        const ext =
          v.label === 'stream_dash'
            ? 'mpd'
            : v.label === 'stream_aac' || v.label === 'stream_aac_low'
              ? 'aac'
              : 'mp3'
        const path = join(SPIKE_OUT, `web-${safe}.${ext}`)
        writeFileSync(path, data)
        const codec = detectCodec(data.subarray(0, 400))
        const info = `HTTP ${res.status} ${res.headers.get('content-type')} ${data.length}B head=${data.subarray(0, 4).toString('hex')} codec=${codec} ${Date.now() - t0}ms`
        console.log(`  ${v.label.padEnd(18)} ${info}`)
        if (!res.ok)
          console.log(
            `  ${''.padEnd(18)} ${pc.red(`body: ${JSON.stringify(data.toString('utf8').slice(0, 200))}`)}`,
          )
        if (ext !== 'mpd') {
          console.log(`  ${''.padEnd(18)} ${probe(path)}`)
          console.log(`  ${''.padEnd(18)} ${await mm(path)}`)
          results.push({ label: v.label, ok: res.ok, info, probe: probe(path) })
        } else {
          console.log(
            `  ${''.padEnd(18)} ${pc.dim(data.toString('utf8').slice(0, 300).replace(/\s+/g, ' '))}`,
          )
          results.push({ label: v.label, ok: res.ok, info, probe: 'manifest' })
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.log(`  ${v.label.padEnd(18)} ${pc.red(`ERR ${msg}`)}`)
      results.push({ label: v.label, ok: false, error: msg })
    }
  }
  console.log(`  VK duration: ${track.duration}s`)

  hr('5. Native fetch vs impit (TLS-фильтр CDN)')
  const mp3Stream = track.audio_streams?.find((s) => s.type === 'mp3')
  for (const v of [variants[0]!, ...(mp3Stream ? [{ label: 'stream_mp3', url: mp3Stream.url }] : [])]) {
    try {
      const n = await fetch(v.url, { headers: { 'User-Agent': CHROME_UA } })
      const nb = Buffer.from(await n.arrayBuffer())
      const i = await client.fetch(v.url)
      const ib = Buffer.from(await i.bytes())
      const verdict = nb.equals(ib) ? pc.green('SAME') : pc.red('DIFF')
      console.log(
        `  ${v.label.padEnd(18)} native ${n.status} ${nb.length}B ${sha256(nb).slice(0, 10)} | impit ${i.status} ${ib.length}B ${sha256(ib).slice(0, 10)} → ${verdict}`,
      )
      if (!nb.equals(ib) && nb.length < 4096)
        console.log(pc.dim(`     native head: ${JSON.stringify(nb.subarray(0, 100).toString('latin1'))}`))
    } catch (e) {
      console.log(`  ${v.label.padEnd(18)} native fetch ERR ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  writeJson('web-session', {
    impit: impitAttempt,
    token: { headless: issued.headless, expires: issued.expires, len: issued.token.length },
    cookies: Object.keys(cookies),
    api: { withCookie: withCookie.status, noCookie: noCookie.status },
    track: { id: `${track.owner_id}_${track.id}`, duration: track.duration },
    results,
  })
  console.log(pc.green('\n✓ spike/out/web-session.json, web-*.{mp3,aac,m4a,mpd,raw}'))
}

main().catch((error: unknown) => die(`Ошибка: ${error instanceof Error ? error.message : String(error)}`))
