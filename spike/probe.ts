/**
 * Phase 0.3 — raw dumps of the API surface the dumper depends on:
 * account.getProfileInfo, audio.getCount, audio.get (with/without extended=1),
 * audio.getPlaylists, audio.getById. With --full: paginate the whole library
 * and check the total against audio.getCount.
 */
import pc from 'picocolors'
import {
  argValue,
  createClient,
  die,
  hasFlag,
  hr,
  redact,
  requireAuth,
  sleep,
  VkApiError,
  vkGet,
  writeJson,
} from './lib.ts'

interface Item {
  id?: number
  owner_id?: number
  artist?: string
  title?: string
  duration?: number
  url?: string
  [key: string]: unknown
}

interface PlaylistItem {
  id?: number
  owner_id?: number
  title?: string
  count?: number
  access_key?: string
  album_type?: unknown
  [key: string]: unknown
}

function urlKind(url: unknown): string {
  if (url === undefined || url === null || url === '') return 'none'
  if (typeof url !== 'string') return typeof url
  if (url.includes('index.m3u8') || url.endsWith('.m3u8')) return 'hls'
  return url.startsWith('http') ? 'direct' : 'other'
}

async function dump(
  name: string,
  fn: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown> | null> {
  try {
    const data = await fn()
    writeJson(name, JSON.parse(redact(JSON.stringify(data))))
    return data
  } catch (error) {
    if (error instanceof VkApiError) {
      writeJson(`${name}-error`, {
        code: error.code,
        message: error.message,
        details: JSON.parse(redact(JSON.stringify(error.details))),
      })
      console.log(pc.red(`✗ ${name}: [${error.code}] ${error.message}`))
      return null
    }
    throw error
  }
}

const items = (response: unknown): Item[] => {
  const list = (response as { items?: Item[] } | null)?.items
  return Array.isArray(list) ? list : []
}

function summarize(list: Item[]): void {
  const keyCounts = new Map<string, number>()
  const kinds = new Map<string, number>()
  for (const item of list) {
    for (const key of Object.keys(item)) keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1)
    const kind = urlKind(item.url)
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
  }
  console.log(
    `  поля: ${[...keyCounts]
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `${k}(${n})`)
      .join(', ')}`,
  )
  console.log(`  url:  ${[...kinds].map(([k, n]) => `${k}=${n}`).join(', ')}`)
}

function printTracks(list: Item[]): void {
  for (const [i, item] of list.entries()) {
    const url = typeof item.url === 'string' ? item.url : ''
    console.log(
      `  [${i}] ${item.owner_id}_${item.id}  ${item.artist} — ${item.title}  ${item.duration}s  ${pc.dim(urlKind(item.url))}` +
        (url ? pc.dim(`  ${redact(url).slice(0, 90)}…`) : ''),
    )
  }
}

async function main(): Promise<void> {
  const auth = requireAuth()
  const client = createClient(auth.browser)
  const asRecord = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}

  hr('account.getProfileInfo')
  const profile = await dump('profile', () => vkGet(client, auth, 'account.getProfileInfo'))
  const profileData = asRecord(profile?.response)
  const userId = Number(argValue('--owner') ?? auth.userId ?? profileData.user_id)
  if (!Number.isFinite(userId) || userId === 0) die('Не удалось определить user_id — передай --owner <id>')
  console.log(
    `  user_id=${userId}  name=${String(profileData.first_name ?? '')} ${String(profileData.last_name ?? '')}  поля: ${Object.keys(profileData).join(', ')}`,
  )

  hr('audio.getCount')
  const count = await dump('count', () => vkGet(client, auth, 'audio.getCount', { owner_id: userId }))
  const total = Number(count?.response ?? 0)
  console.log(`  → ${String(count?.response)}`)

  await sleep(400)
  hr('audio.get (count=3, extended=1)')
  const pageExt = await dump('audio-get-ext', () =>
    vkGet(client, auth, 'audio.get', { owner_id: userId, count: 3, offset: 0 }),
  )
  const extItems = items(pageExt?.response)
  console.log(`  response keys: ${Object.keys(asRecord(pageExt?.response)).join(', ')}`)
  summarize(extItems)
  printTracks(extItems)

  await sleep(400)
  hr('audio.get (count=3, без extended)')
  const pagePlain = await dump('audio-get-plain', () =>
    vkGet(client, auth, 'audio.get', { owner_id: userId, count: 3, offset: 0 }, { extended: false }),
  )
  const plainItems = items(pagePlain?.response)
  summarize(plainItems)
  const extKeys = new Set(extItems.flatMap((item) => Object.keys(item)))
  const plainKeys = new Set(plainItems.flatMap((item) => Object.keys(item)))
  const onlyExt = [...extKeys].filter((k) => !plainKeys.has(k))
  const onlyPlain = [...plainKeys].filter((k) => !extKeys.has(k))
  console.log(
    `  только с extended: ${onlyExt.join(', ') || '—'}   только без: ${onlyPlain.join(', ') || '—'}`,
  )

  if (extItems[0]) {
    hr('Первый трек: подозрительные на теги/обложку поля')
    const first = extItems[0]
    for (const key of [
      'album',
      'photo',
      'date',
      'genre_id',
      'is_hq',
      'is_licensed',
      'is_explicit',
      'has_lyrics',
      'main_artists',
      'short_videos_allowed',
      'stories_allowed',
      'stories_cover_allowed',
      'url',
      'mp3',
      'mp3_320',
      'duration_ms',
      'is_focus',
      'is_recommended',
    ]) {
      if (key in first) console.log(`  ${key}: ${redact(JSON.stringify(first[key])).slice(0, 300)}`)
    }
  }

  await sleep(400)
  hr('audio.getPlaylists (count=5)')
  const playlists = await dump('playlists', () =>
    vkGet(client, auth, 'audio.getPlaylists', { owner_id: userId, count: 5 }),
  )
  const playlistData = asRecord(playlists?.response)
  const playlistItems = Array.isArray(playlistData.items) ? (playlistData.items as PlaylistItem[]) : []
  console.log(`  response keys: ${Object.keys(playlistData).join(', ')}  count=${String(playlistData.count)}`)
  for (const p of playlistItems) {
    const photo = p.photo && typeof p.photo === 'object' ? Object.keys(p.photo as object).join('|') : '-'
    console.log(
      `  ${p.owner_id}_${p.id} key=${p.access_key ? 'yes' : 'no'} type=${String(p.album_type ?? '-')} n=${String(p.count)} «${p.title}» photo=${photo}`,
    )
  }

  await sleep(400)
  hr('audio.getById')
  const ids = extItems.map((item) => `${item.owner_id}_${item.id}`)
  if (ids.length > 0) {
    const byId = await dump('audio-getById', () =>
      vkGet(client, auth, 'audio.getById', { audios: ids.join(',') }),
    )
    const byIdList = Array.isArray(byId?.response) ? (byId.response as Item[]) : []
    console.log(`  response — массив из ${byIdList.length}`)
    for (const [i, item] of byIdList.entries()) {
      const listed = extItems[i]
      const same = listed?.url === item.url
      console.log(`  [${i}] ${item.owner_id}_${item.id} ${urlKind(item.url)} url_same_as_listing=${same}`)
      if (listed && !same && listed.url && item.url) {
        const a = new URL(listed.url)
        const b = new URL(item.url)
        const paramsA = [...a.searchParams.keys()].sort().join(',')
        const paramsB = [...b.searchParams.keys()].sort().join(',')
        console.log(
          `      host/path same: ${a.host === b.host && a.pathname === b.pathname}; param keys: [${paramsA}] vs [${paramsB}]`,
        )
      }
    }
  }

  if (hasFlag('--full')) {
    hr('Пагинация audio.get (count=100) до конца')
    const seen = new Set<string>()
    const sizes: number[] = []
    const urlKinds = new Map<string, number>()
    const started = Date.now()
    for (let offset = 0; offset <= total + 100; offset += 100) {
      const page = await vkGet(client, auth, 'audio.get', { owner_id: userId, count: 100, offset })
      const list = items(page.response)
      sizes.push(list.length)
      for (const item of list) {
        seen.add(`${item.owner_id}_${item.id}`)
        const kind = urlKind(item.url)
        urlKinds.set(kind, (urlKinds.get(kind) ?? 0) + 1)
      }
      const elapsed = ((Date.now() - started) / 1000).toFixed(1)
      console.log(`  offset=${offset} got=${list.length} unique=${seen.size} t=${elapsed}s`)
      if (list.length < 100) break
      await sleep(400)
    }
    writeJson('pagination', {
      total,
      pages: sizes.length,
      unique: seen.size,
      urlKinds: Object.fromEntries(urlKinds),
      ids: [...seen],
    })
    console.log(
      `  итого: pages=${sizes.length} unique=${seen.size} audio.getCount=${total} время=${((Date.now() - started) / 1000).toFixed(1)}s  url: ${[...urlKinds].map(([k, n]) => `${k}=${n}`).join(', ')}`,
    )
    if (seen.size !== total)
      console.log(
        pc.yellow(
          `  ⚠ unique (${seen.size}) ≠ audio.getCount (${total}) — VK, возможно, режет глубину пагинации`,
        ),
      )
  }

  console.log(
    pc.green(
      `\n✓ Дампы сохранены в spike/out/ (profile, count, audio-get-ext, audio-get-plain, playlists, audio-getById)`,
    ),
  )
}

main().catch((error: unknown) => die(`Ошибка: ${error instanceof Error ? error.message : String(error)}`))
