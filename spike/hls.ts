/**
 * Phase 0.4 — inspect the real HLS structure VK serves and take one track
 * end-to-end: playlist → segments (AES-128 where needed) → assembled stream
 * → ffmpeg stream copy → ffprobe / music-metadata validation.
 *
 *   npm run spike:hls                 first track of your library that has a url
 *   npm run spike:hls -- --index 2    n-th track with a url
 *   npm run spike:hls -- --url <m3u8> skip the API, use a known playlist url
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Impit } from 'impit'
import { parseFile } from 'music-metadata'
import pLimit from 'p-limit'
import pc from 'picocolors'
import {
  argValue,
  createClient,
  die,
  hasFlag,
  hr,
  loadAuth,
  redact,
  SPIKE_OUT,
  sleep,
  vkGet,
  writeJson,
  writeText,
} from './lib.ts'
import {
  decryptAes128Cbc,
  detectCodec,
  type HlsPlaylist,
  type HlsSegment,
  ivForSequence,
  parseM3u8,
  sha256,
} from './m3u8.ts'

const FFMPEG = process.env.FFMPEG ?? 'ffmpeg'
const FFPROBE = process.env.FFPROBE ?? 'ffprobe'
const NATIVE_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36'

interface TrackItem {
  id?: number
  owner_id?: number
  artist?: string
  title?: string
  duration?: number
  url?: string
  [key: string]: unknown
}

interface FetchError {
  index: number
  status?: number
  kind?: string
}

async function fetchText(
  client: Impit,
  url: string,
): Promise<{ text: string; status: number; contentType: string; ms: number }> {
  const started = Date.now()
  const res = await client.fetch(url)
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status} for playlist: ${redact(url)}`)
  return {
    text,
    status: res.status,
    contentType: res.headers.get('content-type') ?? '?',
    ms: Date.now() - started,
  }
}

function describePlaylist(p: HlsPlaylist): void {
  console.log(`  type=${p.isMaster ? 'MASTER' : 'MEDIA'}  tags=[${p.tagNames.join(' ')}]`)
  for (const v of p.variants) {
    console.log(
      `  variant: bw=${v.bandwidth} codecs=${v.codecs ?? '-'} res=${v.resolution ?? '-'}  ${pc.dim(redact(v.url))}`,
    )
  }
  console.log(
    `  media_sequence=${p.mediaSequence} target_duration=${p.targetDuration ?? '-'} segments=${p.segments.length} map=${p.map ? redact(p.map.url) : '-'}`,
  )
  for (const tag of p.keyTags) console.log(`  ${pc.yellow(tag.replace(/URI="[^"]+"/, 'URI="<…>"'))}`)
  if (p.segments[0]) console.log(`  first seg: ${pc.dim(redact(p.segments[0].url))}`)
  const byteranges = p.segments.filter((s) => s.byterange).length
  if (byteranges > 0) console.log(`  byterange segments: ${byteranges}`)
}

async function downloadPlaylist(
  client: Impit,
  p: HlsPlaylist,
): Promise<{ data: Buffer; stats: Record<string, number>; errors: FetchError[] }> {
  const keys = new Map<string, Buffer>()
  const limit = pLimit(8)
  const results: Buffer[] = new Array(p.segments.length)
  const errors: FetchError[] = []
  const stats = { ok: 0, failed: 0, bytes: 0, keyFetches: 0, keyErrors: 0, encrypted: 0 }
  await Promise.all(
    p.segments.map((seg, i) =>
      limit(async () => {
        const headers: Record<string, string> = seg.byterange
          ? { Range: `bytes=${seg.byterange.offset}-${seg.byterange.offset + seg.byterange.length - 1}` }
          : {}
        const res = await client.fetch(seg.url, { headers })
        if (!res.ok) {
          stats.failed++
          errors.push({ index: i, status: res.status })
          return
        }
        let data: Buffer = Buffer.from(await res.bytes())
        if (seg.key) {
          stats.encrypted++
          let key = keys.get(seg.key.url)
          if (!key) {
            const keyRes = await client.fetch(seg.key.url)
            if (!keyRes.ok) {
              stats.keyErrors++
              errors.push({ index: i, status: keyRes.status, kind: 'key' })
              return
            }
            key = Buffer.from(await keyRes.bytes())
            keys.set(seg.key.url, key)
            stats.keyFetches++
            if (stats.keyFetches === 1)
              console.log(`  key #1: ${key.length} bytes ${pc.dim(key.toString('hex'))}`)
          }
          data = decryptAes128Cbc(data, key, seg.key.iv ?? ivForSequence(seg.seq))
        }
        results[i] = data
        stats.ok++
        stats.bytes += data.length
      }),
    ),
  )
  if (p.map)
    console.log(pc.yellow(`  EXT-X-MAP есть, но spike его не скачивает (fMP4) — ${redact(p.map.url)}`))
  return { data: Buffer.concat(results.map((b) => b ?? Buffer.alloc(0))), stats, errors }
}

async function compareNative(client: Impit, segments: HlsSegment[]): Promise<void> {
  const samples = [segments.find((s) => !s.key), segments.find((s) => s.key)].filter((s): s is HlsSegment =>
    Boolean(s),
  )
  for (const seg of samples) {
    const label = seg.key ? `enc#${seg.seq}` : `plain#${seg.seq}`
    try {
      const native = await fetch(seg.url, { headers: { 'User-Agent': NATIVE_UA } })
      const nativeBytes = Buffer.from(await native.arrayBuffer())
      const imp = await client.fetch(seg.url)
      const impBytes = Buffer.from(await imp.bytes())
      const verdict = nativeBytes.equals(impBytes) ? pc.green('SAME') : pc.red('DIFF')
      console.log(
        `  ${label.padEnd(9)} native: ${native.status} ${nativeBytes.length}B ${sha256(nativeBytes).slice(0, 10)} | impit: ${imp.status} ${impBytes.length}B ${sha256(impBytes).slice(0, 10)} → ${verdict}`,
      )
      if (!nativeBytes.equals(impBytes) && nativeBytes.length < 4096) {
        console.log(
          pc.dim(`     native body head: ${JSON.stringify(nativeBytes.subarray(0, 120).toString('latin1'))}`),
        )
      }
    } catch (error) {
      console.log(
        `  ${label.padEnd(9)} native fetch failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
}

function run(cmd: string, args: string[]): void {
  execFileSync(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'] })
}

async function finish(rawPath: string, data: Buffer, track: TrackItem): Promise<string> {
  const codec = detectCodec(data.subarray(0, 16))
  console.log(`assembled: ${data.length} bytes  codec=${codec}  head=${data.subarray(0, 8).toString('hex')}`)
  const ext = codec === 'aac' || codec === 'mp4' ? 'm4a' : codec === 'mp3' ? 'mp3' : 'bin'
  const out = join(SPIKE_OUT, `track.${ext}`)
  if (codec === 'aac') {
    run(FFMPEG, [
      '-y',
      '-loglevel',
      'error',
      '-f',
      'aac',
      '-i',
      rawPath,
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      out,
    ])
    console.log(`  ffmpeg remux (stream copy) → ${out}`)
  } else {
    await copyFile(rawPath, out)
    console.log(`  copied as-is → ${out}`)
  }

  hr('ffprobe')
  const probe = spawnSync(FFPROBE, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', out])
  const probeJson = JSON.parse(probe.stdout.toString() || '{}') as {
    streams?: Array<Record<string, unknown>>
    format?: Record<string, unknown>
  }
  for (const s of probeJson.streams ?? []) {
    console.log(
      `  stream: codec=${s.codec_name} profile=${s.profile ?? '-'} sr=${s.sample_rate} ch=${s.channels} br=${s.bit_rate ?? '-'} dur=${s.duration ?? '-'}`,
    )
  }
  const format = probeJson.format ?? {}
  console.log(
    `  format: ${format.format_name}  size=${format.size}  bit_rate=${format.bit_rate}  duration=${format.duration}`,
  )

  hr('music-metadata')
  const meta = await parseFile(out)
  console.log(
    `  container=${meta.format.container} codec=${meta.format.codec} lossless=${meta.format.lossless} sr=${meta.format.sampleRate} ch=${meta.format.numberOfChannels} bitrate=${meta.format.bitrate} duration=${meta.format.duration?.toFixed(2)}`,
  )
  const vkDuration = Number(track.duration ?? 0)
  if (meta.format.duration && vkDuration) {
    const diff = meta.format.duration - vkDuration
    console.log(
      `  VK duration=${vkDuration}s  diff=${diff.toFixed(2)}s  ${Math.abs(diff) <= 3 ? pc.green('OK') : pc.red('MISMATCH')}`,
    )
  }
  return out
}

async function main(): Promise<void> {
  // `--url` works without an API token (Path B): CDN links are signed on their own.
  const auth = loadAuth()
  const client = createClient(auth?.browser ?? 'chrome110')
  let track: TrackItem
  let resolveNote = ''

  const explicitUrl = argValue('--url')
  if (explicitUrl) {
    track = { url: explicitUrl, artist: 'unknown', title: 'explicit url', duration: 0 }
  } else {
    if (!auth)
      die(
        `Нет токена API (путь А). Для пути Б переди --url <m3u8>, например из spike/out/recon-media.json. Либо: npm run spike:auth`,
      )
    const index = Number(argValue('--index') ?? 0)
    const owner = Number(argValue('--owner') ?? auth.userId ?? 0)
    if (!owner) die('Нет user_id в auth.json — передай --owner <id>')
    const page = await vkGet(client, auth, 'audio.get', { owner_id: owner, count: 10, offset: 0 })
    const list = Array.isArray((page.response as { items?: TrackItem[] })?.items)
      ? (page.response as { items: TrackItem[] }).items
      : []
    console.log('Ближайшие треки:')
    for (const [i, item] of list.entries()) {
      const kind = !item.url ? 'none' : item.url.includes('index.m3u8') ? 'hls' : 'direct'
      console.log(`  [${i}] ${item.artist} — ${item.title} ${item.duration}s ${kind}`)
    }
    const withUrl = list.filter((item) => typeof item.url === 'string' && item.url.length > 0)
    const chosen = withUrl[index]
    if (!chosen) die(`Нет трека с url под индексом ${index}`)
    await sleep(400)
    const byId = await vkGet(client, auth, 'audio.getById', { audios: `${chosen.owner_id}_${chosen.id}` })
    const fresh = Array.isArray(byId.response) ? (byId.response as TrackItem[])[0] : undefined
    resolveNote =
      fresh?.url === chosen.url
        ? 'url одинаковый с listing'
        : 'url ОТЛИЧАЕТСЯ от listing (подпись/время жизни)'
    track = fresh?.url ? fresh : chosen
    console.log(
      `\nТрек: ${track.artist} — ${track.title} (${track.owner_id}_${track.id}, ${track.duration}s)`,
    )
    console.log(`  resolve через getById: ${resolveNote}`)
  }
  writeJson('hls-track', JSON.parse(redact(JSON.stringify(track))))
  const url = track.url
  if (!url) die('У трека нет url (лицензионное ограничение?)')

  const meta: Record<string, unknown> = {
    trackId: `${track.owner_id}_${track.id}`,
    artist: track.artist,
    title: track.title,
    vkDuration: track.duration,
    resolveNote,
  }

  if (url.includes('index.m3u8') || url.endsWith('.m3u8')) {
    hr('Playlist level 0')
    const level0 = await fetchText(client, url)
    console.log(`HTTP ${level0.status} ${level0.contentType} ${level0.ms}ms, ${level0.text.length} bytes`)
    console.log(
      pc.dim(
        level0.text
          .split(/\r?\n/)
          .slice(0, 8)
          .map((l) => `  | ${l.replace(/URI="[^"]+"/, 'URI="<…>"')}`)
          .join('\n'),
      ),
    )
    writeText('playlist-level0.m3u8', level0.text.replace(/URI="[^"]+"/g, 'URI="<redacted>"'))
    let playlist = parseM3u8(level0.text, url)
    describePlaylist(playlist)

    if (playlist.isMaster) {
      hr('Playlist level 1 (лучший вариант)')
      const best = [...playlist.variants].sort((a, b) => b.bandwidth - a.bandwidth)[0]
      if (!best) die('Master без вариантов')
      const level1 = await fetchText(client, best.url)
      console.log(`HTTP ${level1.status} ${level1.contentType} ${level1.ms}ms, ${level1.text.length} bytes`)
      writeText('playlist-level1.m3u8', level1.text.replace(/URI="[^"]+"/g, 'URI="<redacted>"'))
      playlist = parseM3u8(level1.text, best.url)
      describePlaylist(playlist)
      meta.variant = { bandwidth: best.bandwidth, codecs: best.codecs, resolution: best.resolution }
    }

    const pattern = playlist.segments
      .slice(0, 60)
      .map((s) => (s.key ? '1' : '0'))
      .join('')
    console.log(`  шифрование (первые ${pattern.length}): ${pattern}`)
    meta.mediaSequence = playlist.mediaSequence
    meta.keyTags = playlist.keyTags.map((t) => t.replace(/URI="[^"]+"/, 'URI="<…>"'))
    meta.segmentCount = playlist.segments.length
    meta.encryptedSegments = playlist.segments.filter((s) => s.key).length

    hr('Скачивание сегментов (8 параллельно)')
    const started = Date.now()
    const { data, stats, errors } = await downloadPlaylist(client, playlist)
    console.log(
      `  ok=${stats.ok} failed=${stats.failed} encrypted=${stats.encrypted} keyFetches=${stats.keyFetches} keyErrors=${stats.keyErrors} bytes=${stats.bytes} за ${Date.now() - started}ms`,
    )
    if (errors.length > 0) console.log(pc.red(`  errors: ${JSON.stringify(errors)}`))
    if (stats.ok === 0) die('Ни одного сегмента не скачалось')

    if (!hasFlag('--skip-native')) {
      hr('Native fetch vs impit (контроль TLS-фильтра)')
      await compareNative(client, playlist.segments)
    }

    const rawPath = join(SPIKE_OUT, 'track.raw')
    await writeFile(rawPath, data)
    hr('Сборка и проверка')
    const out = await finish(rawPath, data, track)

    meta.playlistUrl = playlist.url
    meta.segmentSamples = playlist.segments
      .slice(0, 4)
      .map((s) => ({ url: s.url, encrypted: Boolean(s.key) }))
    const keySegment = playlist.segments.find((s) => s.key)
    meta.keyUrlSample = keySegment?.key?.url
    meta.output = out
  } else {
    hr('Прямой url (не HLS)')
    const started = Date.now()
    const res = await client.fetch(url)
    const data = Buffer.from(await res.bytes())
    console.log(
      `  HTTP ${res.status} ${res.headers.get('content-type')} ${data.length} bytes за ${Date.now() - started}ms`,
    )
    if (!res.ok) die('Скачать не удалось')
    const rawPath = join(SPIKE_OUT, 'track.raw')
    await writeFile(rawPath, data)
    meta.output = await finish(rawPath, data, track)
    meta.playlistUrl = url
    meta.segmentSamples = [{ url, encrypted: false }]
  }

  writeJson('hls-meta', JSON.parse(redact(JSON.stringify(meta))))
  console.log(
    pc.green('\n✓ spike/out/hls-meta.json и spike/out/track.* готовы (дальше: npm run spike:tls-check)'),
  )
}

main().catch((error: unknown) => die(`Ошибка: ${error instanceof Error ? error.message : String(error)}`))
