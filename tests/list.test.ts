import { describe, expect, it } from 'vitest'
import type { TokenProvider } from '../src/auth/web-token.ts'
import { buildCatalog, catalogStats, formatDuration, listPlaylists } from '../src/list.ts'
import { MyMusicSource, PlaylistSource } from '../src/vk/sources.ts'
import type { Playlist } from '../src/vk/types.ts'
import { VkWebClient } from '../src/vk/web-client.ts'
import { MockHttp, type MockRoute } from './helpers/http-mock.ts'

const raw = (id: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  owner_id: 1,
  artist: `a${id}`,
  title: `t${id}`,
  duration: 100,
  ...extra,
})
const envelope = (body: unknown): string => JSON.stringify({ response: body })

const param = (init: { body?: string | URLSearchParams } | undefined, name: string): string | null =>
  new URLSearchParams(String(init?.body)).get(name)

const routes: MockRoute[] = [
  {
    match: (url, init) =>
      url.includes('/method/audio.get?') && param(init, 'album_id') === null && param(init, 'offset') === '0',
    body: envelope({
      count: 3,
      items: [raw(1), raw(2, { album: { id: 9, title: 'AL', thumb: { photo_600: 'c' } } })],
    }),
  },
  {
    match: (url, init) =>
      url.includes('/method/audio.get?') &&
      param(init, 'album_id') === null &&
      param(init, 'offset') === '100',
    body: envelope({ count: 3, items: [] }),
  },
  {
    match: (url, init) => url.includes('/audio.getPlaylists') && param(init, 'offset') === '0',
    body: envelope({
      count: 1,
      next_from: '',
      items: [
        { id: 10, owner_id: 1, type: 0, title: 'Mix', count: 1, access_key: 'k', photo: { photo_270: 'p' } },
      ],
    }),
  },
  {
    match: (url, init) => url.includes('/audio.getPlaylists') && param(init, 'offset') !== '0',
    body: envelope({ count: 1, items: [] }),
  },
  {
    match: (url, init) =>
      url.includes('/method/audio.get?') && param(init, 'album_id') === '10' && param(init, 'offset') === '0',
    body: envelope({ count: 1, items: [raw(1)] }),
  },
  {
    match: (url, init) =>
      url.includes('/method/audio.get?') &&
      param(init, 'album_id') === '10' &&
      param(init, 'offset') === '100',
    body: envelope({ count: 1, items: [] }),
  },
]

const tokens: TokenProvider = { get: async () => 't', invalidate: () => {} }

describe('sources', () => {
  it('MyMusicSource walks pages, maps tracks and records the reported count', async () => {
    const client = new VkWebClient({ http: new MockHttp(routes), tokens, minIntervalMs: 0 })
    const source = new MyMusicSource(client, 1)
    const tracks = []
    for await (const track of source.tracks()) tracks.push(track)
    expect(tracks.map((t) => t.id)).toEqual(['1_1', '1_2'])
    expect(source.reportedCount).toBe(3)
    expect(tracks[1]?.album?.thumb).toEqual({ photo_600: 'c' })
    expect(source.id).toBe('audios1')
  })

  it('PlaylistSource requests tracks by album_id with the access key', async () => {
    const http = new MockHttp(routes)
    const client = new VkWebClient({ http, tokens, minIntervalMs: 0 })
    const source = new PlaylistSource(client, 10, 1, 'k', 'Mix')
    const tracks = []
    for await (const track of source.tracks()) tracks.push(track)
    expect(tracks.map((t) => t.id)).toEqual(['1_1'])
    const body = new URLSearchParams(String(http.calls[0]?.init?.body))
    expect(Object.fromEntries(body)).toEqual({
      access_token: 't',
      owner_id: '1',
      album_id: '10',
      access_key: 'k',
      count: '100',
      offset: '0',
    })
  })
})

describe('buildCatalog', () => {
  it('lists my music and playlists into one catalog with shared tracks', async () => {
    const client = new VkWebClient({ http: new MockHttp(routes), tokens, minIntervalMs: 0 })
    const progress: string[] = []
    const result = await buildCatalog(client, { ownerId: 1, onProgress: (m) => progress.push(m) })
    expect(result.stats).toEqual({
      myMusic: { listed: 2, reported: 3 },
      playlists: { listed: 1, reported: 1, tracksListed: 1, tracksReported: 1 },
    })
    expect(result.catalog.sources.map((s) => [s.kind, s.id, s.title, s.reportedCount])).toEqual([
      ['my-music', 'audios1', 'Моя музыка', 3],
      ['playlist', '1_10', 'Mix', 1],
    ])
    expect(Object.keys(result.catalog.tracks)).toEqual(['1_1', '1_2'])
    expect(result.playlists.map((p: Playlist) => p.id)).toEqual(['1_10'])
    expect(progress.join('\n')).toContain('Mix: 1/1')
    const stats = catalogStats(result.catalog)
    expect(stats).toMatchObject({ sources: 2, tracks: 2, withUrl: 0, withCover: 1, durationSec: 200 })
    expect(formatDuration(3720)).toBe('1h 2m')
    expect(formatDuration(59)).toBe('1m')
  })

  it('keeps sources that were not re-listed and honours limits', async () => {
    const client = new VkWebClient({ http: new MockHttp(routes), tokens, minIntervalMs: 0 })
    const first = await buildCatalog(client, { ownerId: 1 })
    const second = await buildCatalog(client, {
      ownerId: 1,
      existing: first.catalog,
      sources: ['my-music'],
      limit: 1,
    })
    expect(second.catalog.sources.map((s) => s.id)).toEqual(['1_10', 'audios1'])
    expect(second.catalog.sources.find((s) => s.id === 'audios1')?.trackIds).toEqual(['1_1'])
    expect(Object.keys(second.catalog.tracks)).toEqual(['1_1', '1_2'])
    const playlists = await listPlaylists(client, 1)
    expect(playlists.reportedCount).toBe(1)
  })
})
