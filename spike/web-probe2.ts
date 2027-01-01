/**
 * Path B data probe (headless token + impit API, no browser windows):
 *   1. full pagination of audio.get for the owner (9.6), stream/flag statistics
 *   2. audio.getPlaylists pagination (next_from / offset), audio.getPlaylistById, audio.get?album_id
 *   3. cover/album metadata sources: extended=1, catalog.getSection(need_blocks), playlist photo
 *   4. ID3 tags VK embeds into its mp3 (music-metadata on spike/out/web-url_mp3_siren.mp3)
 *   npm run spike:web-probe2
 */
import { join } from 'node:path'
import { parseFile } from 'music-metadata'
import pc from 'picocolors'
import {
  argValue,
  createClient,
  die,
  hasFlag,
  hr,
  issueWebToken,
  loadWebSession,
  readJson,
  redact,
  SPIKE_OUT,
  sleep,
  writeJson,
} from './lib.ts'

const APP_ID = '6287487'
const CHROME_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36'
const MY_MUSIC_SECTION = 'PUldVA8FR0RzSVNUWE1JSmRSS0wEGEleZFFYRQAFW15zXlgL'

interface Resp<T = unknown> {
  status: number
  ms: number
  json: { response?: T; error?: { error_code?: number; error_msg?: string } }
}

async function api<T = Record<string, unknown>>(
  client: ReturnType<typeof createClient>,
  token: string,
  method: string,
  params: Record<string, unknown>,
): Promise<Resp<T>> {
  const started = Date.now()
  const entries: [string, string][] = [['access_token', token]]
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) entries.push([k, String(v)])
  const body = new URLSearchParams(entries).toString()
  const res = await client.fetch(
    `https://web.api.vk.ru/method/${method}?v=5.163&client_id=${APP_ID}&vk_platform=web2`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://vk.ru',
        Referer: 'https://vk.ru/',
        'User-Agent': CHROME_UA,
      },
      body,
    },
  )
  const text = await res.text()
  let json: Resp['json']
  try {
    json = JSON.parse(text)
  } catch {
    json = { error: { error_code: 0, error_msg: `non-JSON: ${text.slice(0, 200)}` } }
  }
  return { status: res.status, ms: Date.now() - started, json: json as Resp<T>['json'] }
}

interface Track {
  id: number
  owner_id: number
  artist: string
  title: string
  duration: number
  url?: string
  audio_streams?: Array<{ type: string }>
  is_licensed?: boolean
  is_explicit?: boolean
  access_key?: string
  genre_id?: number
  date?: number
  album?: unknown
  photo?: unknown
  [key: string]: unknown
}

const show = (label: string, r: Resp, describe: (resp: unknown) => string): unknown => {
  if (r.json.error)
    console.log(
      `  ${label.padEnd(34)} HTTP ${r.status} ${r.ms}ms ${pc.red(`error ${r.json.error.error_code}: ${r.json.error.error_msg?.slice(0, 100)}`)}`,
    )
  else console.log(`  ${label.padEnd(34)} HTTP ${r.status} ${r.ms}ms ${describe(r.json.response)}`)
  return r.json.response
}

async function main(): Promise<void> {
  const ownerId = Number(argValue('--owner') ?? loadWebSession()?.userId ?? 0)
  if (!ownerId) die('Нет user_id')
  const { token } = await issueWebToken({ headless: true })
  const client = createClient('chrome110', { 'User-Agent': CHROME_UA })
  const out: Record<string, unknown> = {}

  hr(`1. audio.get: полная пагинация owner_id=${ownerId}`)
  const seen = new Map<string, Track>()
  const streamTypes = new Map<string, number>()
  let licensed = 0
  let explicit = 0
  let noUrl = 0
  const pages: number[] = []
  let total: number | undefined
  const started = Date.now()
  const cached = hasFlag('--skip-list') ? readJson<Track[]>('web-my-music') : null
  if (cached) {
    for (const t of cached) {
      seen.set(`${t.owner_id}_${t.id}`, t)
      if (!t.url) noUrl++
      if (t.is_licensed) licensed++
      if (t.is_explicit) explicit++
      for (const s of t.audio_streams ?? []) streamTypes.set(s.type, (streamTypes.get(s.type) ?? 0) + 1)
    }
    total = cached.length
    console.log(`  из кэша web-my-music.json: ${seen.size}`)
  }
  // VK drops unavailable tracks from a page while still counting them (a count=100 page may hold 98),
  // so walk by the requested offset until an empty page and watch for repeated ids.
  else
    for (let offset = 0; offset < 2000; offset += 100) {
      const r = await api<{ count: number; items: Track[] }>(client, token, 'audio.get', {
        owner_id: ownerId,
        count: 100,
        offset,
      })
      if (r.json.error) {
        console.log(
          `  offset=${offset} ${pc.red(`error ${r.json.error.error_code}: ${r.json.error.error_msg}`)}`,
        )
        break
      }
      const items = r.json.response?.items ?? []
      total = r.json.response?.count
      pages.push(items.length)
      const firstId = items[0] ? `${items[0].owner_id}_${items[0].id}` : ''
      if (firstId && seen.has(firstId)) {
        console.log(
          `  offset=${offset} ${pc.yellow('первый id уже виден — offset считает выданные элементы, а не запрошенные')}`,
        )
        break
      }
      for (const t of items) {
        seen.set(`${t.owner_id}_${t.id}`, t)
        if (!t.url) noUrl++
        if (t.is_licensed) licensed++
        if (t.is_explicit) explicit++
        for (const s of t.audio_streams ?? []) streamTypes.set(s.type, (streamTypes.get(s.type) ?? 0) + 1)
      }
      console.log(
        `  offset=${offset} got=${items.length} unique=${seen.size} ${r.ms}ms first=${firstId || '-'}`,
      )
      if (items.length === 0) break
      await sleep(350)
    }
  console.log(
    `  итого: count=${total} pages=${pages.length} unique=${seen.size} за ${((Date.now() - started) / 1000).toFixed(1)}s; url отсутствует у ${noUrl}; licensed=${licensed}; explicit=${explicit}`,
  )
  console.log(`  stream types: ${[...streamTypes].map(([k, n]) => `${k}=${n}`).join(', ')}`)
  const keyCounts = new Map<string, number>()
  for (const t of seen.values()) for (const k of Object.keys(t)) keyCounts.set(k, (keyCounts.get(k) ?? 0) + 1)
  console.log(
    `  поля треков: ${[...keyCounts]
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `${k}(${n})`)
      .join(', ')}`,
  )
  const withAlbum = [...seen.values()].find((t) => t.album)
  const withArtists = [...seen.values()].find((t) => t.main_artists)
  const withLyrics = [...seen.values()].find((t) => t.has_lyrics)
  const withSubtitle = [...seen.values()].find((t) => t.subtitle)
  const withFlac = [...seen.values()].find((t) => t.audio_streams?.some((s) => s.type === 'flac'))
  const noStreams = [...seen.values()].find((t) => !t.audio_streams)
  for (const [label, t] of [
    ['album', withAlbum],
    ['main_artists', withArtists],
    ['has_lyrics', withLyrics],
    ['subtitle', withSubtitle],
    ['flac', withFlac],
    ['без audio_streams', noStreams],
  ] as const) {
    if (!t) continue
    console.log(`  образец ${label}: ${redact(JSON.stringify(t)).slice(0, 700)}`)
    if (label === 'album') console.log(`    album: ${JSON.stringify(t.album).slice(0, 900)}`)
    if (label === 'main_artists')
      console.log(`    main_artists: ${JSON.stringify(t.main_artists).slice(0, 500)}`)
    if (label === 'flac' && t.audio_streams)
      console.log(
        `    flac stream: ${JSON.stringify(t.audio_streams.find((s) => s.type === 'flac')).slice(0, 300)}`,
      )
  }
  const totalDuration = [...seen.values()].reduce((s, t) => s + t.duration, 0)
  console.log(
    `  суммарная длительность: ${(totalDuration / 3600).toFixed(1)} ч; оценка места: 384k ≈ ${((totalDuration * 48) / 1024).toFixed(0)} МБ, 192k ≈ ${((totalDuration * 24) / 1024).toFixed(0)} МБ`,
  )
  out.pagination = {
    count: total,
    pages: pages.length,
    unique: seen.size,
    noUrl,
    licensed,
    explicit,
    streamTypes: Object.fromEntries(streamTypes),
    durationSec: totalDuration,
  }
  writeJson('web-my-music', JSON.parse(redact(JSON.stringify([...seen.values()]))))

  hr('2. Плейлисты')
  const first = await api<{ count: number; items: Array<Record<string, unknown>>; next_from?: string }>(
    client,
    token,
    'audio.getPlaylists',
    { owner_id: ownerId, count: 5, offset: 0 },
  )
  const firstResp = show('getPlaylists count=5 offset=0', first, (r) => {
    const x = r as { count?: number; items?: unknown[]; next_from?: string }
    return `count=${x.count} items=${x.items?.length} next_from=${x.next_from}`
  }) as { count?: number; items?: Array<Record<string, unknown>>; next_from?: string } | undefined
  const nextFrom = firstResp?.next_from
  if (nextFrom) {
    const r2 = await api(client, token, 'audio.getPlaylists', {
      owner_id: ownerId,
      count: 5,
      offset: 0,
      start_from: nextFrom,
    })
    show('getPlaylists start_from=next_from', r2, (r) => {
      const x = r as { items?: Array<{ id?: number }> }
      return `items=${x.items?.length} ids=${x.items?.map((i) => i.id).join(',')}`
    })
    const r3 = await api(client, token, 'audio.getPlaylists', { owner_id: ownerId, count: 50, offset: 5 })
    show('getPlaylists count=50 offset=5', r3, (r) => {
      const x = r as { items?: Array<{ id?: number }> }
      return `items=${x.items?.length} ids=${x.items
        ?.slice(0, 10)
        .map((i) => i.id)
        .join(',')}…`
    })
    const r4 = await api(client, token, 'audio.getPlaylists', { owner_id: ownerId, count: 100, offset: 0 })
    const all = show('getPlaylists count=100 offset=0', r4, (r) => {
      const x = r as { count?: number; items?: Array<Record<string, unknown>>; next_from?: string }
      const types: Record<string, number> = {}
      for (const i of x.items ?? []) types[String(i.type)] = (types[String(i.type)] ?? 0) + 1
      return `count=${x.count} items=${x.items?.length} next_from=${x.next_from ?? '-'} types=${JSON.stringify(types)}`
    }) as { items?: Array<Record<string, unknown>> } | undefined
    out.playlists = JSON.parse(redact(JSON.stringify(all?.items ?? [])))
    writeJson('web-playlists', out.playlists)
    const sample = all?.items?.[0]
    if (sample) {
      console.log(`  playlist item keys: ${Object.keys(sample).join(', ')}`)
      console.log(`  photo: ${JSON.stringify(sample.photo ?? null).slice(0, 400)}`)
      console.log(`  main_artists: ${JSON.stringify(sample.main_artists ?? null).slice(0, 300)}`)
    }
  }

  hr('3. Треки плейлиста / альбома (метаданные уровня трека)')
  const playlists = (out.playlists as Array<Record<string, unknown>>) ?? []
  const userPl = playlists.find((p) => p.type === 0)
  const albumPl = playlists.find((p) => p.type === 1)
  for (const [label, pl] of [
    ['user playlist', userPl],
    ['album', albumPl],
  ] as const) {
    if (!pl) continue
    const pid = `${pl.owner_id}_${pl.id}`
    const r = await api(client, token, 'audio.getPlaylistById', {
      owner_id: pl.owner_id,
      playlist_id: pl.id,
      access_key: pl.access_key,
    })
    const resp = show(`${label} getPlaylistById ${pid}`, r, (x) => {
      const p = x as { playlist?: Record<string, unknown> } & Record<string, unknown>
      const inner = p.playlist ?? p
      const audios = (inner.audios ?? inner.items ?? []) as Track[]
      const a0 = audios[0]
      return `keys=[${Object.keys(inner).slice(0, 16).join(',')}] audios=${audios.length}${a0 ? ` a0.keys=[${Object.keys(a0).slice(0, 20).join(',')}] album=${JSON.stringify(a0.album).slice(0, 160)}` : ''}`
    }) as Record<string, unknown> | undefined
    if (resp) {
      writeJson(`web-${label.replace(' ', '-')}-getPlaylistById`, JSON.parse(redact(JSON.stringify(resp))))
      const inner = (resp.playlist ?? resp) as Record<string, unknown>
      const audios = (inner.audios ?? inner.items ?? []) as Track[]
      if (audios[0]) {
        console.log(
          `    playlist-level: title=${JSON.stringify(inner.title)} year=${JSON.stringify(inner.year)} genres=${JSON.stringify(inner.genres)} main_artists=${JSON.stringify(inner.main_artists ?? null).slice(0, 200)}`,
        )
        console.log(`    a0.album=${JSON.stringify(audios[0].album ?? null).slice(0, 400)}`)
        console.log(`    a0.main_artists=${JSON.stringify(audios[0].main_artists ?? null).slice(0, 200)}`)
      } else {
        console.log(`    (audios пуст) полный объект: ${redact(JSON.stringify(inner)).slice(0, 900)}`)
      }
    }
    const r2 = await api(client, token, 'audio.get', {
      owner_id: pl.owner_id,
      album_id: pl.id,
      access_key: pl.access_key,
      count: 100,
    })
    show(`${label} audio.get album_id`, r2, (x) => {
      const p = x as { count?: number; items?: Track[] }
      const a0 = p.items?.[0]
      return `count=${p.count} items=${p.items?.length}${a0 ? ` a0.keys=[${Object.keys(a0).slice(0, 20).join(',')}] album=${JSON.stringify(a0.album ?? null).slice(0, 160)}` : ''}`
    })
    await sleep(300)
  }

  hr('4. Обложки / альбомы для треков')
  show(
    'audio.get extended=1',
    await api(client, token, 'audio.get', { owner_id: ownerId, count: 2, extended: 1 }),
    (x) => {
      const p = x as { items?: Track[] }
      return `keys=[${Object.keys(p.items?.[0] ?? {}).join(',')}]; album=${JSON.stringify(p.items?.[0]?.album ?? null).slice(0, 200)} photo=${JSON.stringify(p.items?.[0]?.photo ?? null).slice(0, 200)}`
    },
  )
  show(
    'audio.getById 1',
    await api(client, token, 'audio.getById', { audios: `${ownerId}_${[...seen.values()][0]?.id}` }),
    (x) => `keys=[${Object.keys((x as Track[])[0] ?? {}).join(',')}]`,
  )
  const sect = await api(client, token, 'catalog.getSection', {
    section_id: MY_MUSIC_SECTION,
    need_blocks: 1,
    url: `https://vk.ru/audios${ownerId}`,
  })
  const sectResp = show('catalog.getSection Моя музыка', sect, (x) => {
    const s = x as { section?: Record<string, unknown> } & Record<string, unknown>
    const inner = s.section ?? s
    const blocks = (inner.blocks ?? inner.audios ?? []) as unknown[]
    const b0 = blocks[0] as Record<string, unknown> | undefined
    const audios = ((b0?.audios ?? b0?.items ?? inner.audios) as Track[] | undefined) ?? []
    return `keys=[${Object.keys(inner).slice(0, 14).join(',')}] blocks=${blocks.length}${b0 ? ` b0.keys=[${Object.keys(b0).slice(0, 14).join(',')}]` : ''} audios=${audios.length}${audios[0] ? ` a0.keys=[${Object.keys(audios[0]).slice(0, 22).join(',')}] album=${JSON.stringify(audios[0].album ?? null).slice(0, 300)}` : ''}`
  })
  writeJson('web-catalog-my-music', JSON.parse(redact(JSON.stringify(sectResp))))
  const cat = await api(client, token, 'catalog.getAudio', { url: `https://vk.ru/audios${ownerId}` })
  show('catalog.getAudio url', cat, (x) => `keys=[${Object.keys(x as object).join(',')}]`)

  hr('5. Теги в mp3 от VK')
  const tags = await parseFile(join(SPIKE_OUT, 'web-url_mp3_siren.mp3')).catch(() => null)
  console.log(`  common: ${JSON.stringify(tags?.common).slice(0, 400)}`)
  console.log(
    `  format: container=${tags?.format.container} codec=${tags?.format.codec} bitrate=${tags?.format.bitrate} hasId3v2=${tags?.format.tagTypes}`,
  )
  out.tags = tags?.common ?? null

  writeJson('web-probe2', out)
  console.log(
    pc.green(
      '\n✓ spike/out/web-probe2.json, web-my-music.json, web-playlists.json, web-catalog-my-music.json',
    ),
  )
}

main().catch((error: unknown) => die(`Ошибка: ${error instanceof Error ? error.message : String(error)}`))
