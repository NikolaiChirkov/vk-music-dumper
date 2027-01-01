import type { Catalog, CatalogSource } from './catalog.ts'
import { upsertSource } from './catalog.ts'
import { toPlaylist } from './vk/mapper.ts'
import { MyMusicSource, PlaylistSource, type RawListPage } from './vk/sources.ts'
import type { Playlist, RawPlaylist, Track } from './vk/types.ts'
import type { VkWebClient } from './vk/web-client.ts'
import { collectAll } from './vk/web-client.ts'

export type SourceSelection = Array<'my-music' | 'playlists'>

export const ALL_SOURCES: SourceSelection = ['my-music', 'playlists']

export interface ListOptions {
  ownerId: number
  sources?: SourceSelection
  limit?: number
  existing?: Catalog
  onProgress?: (message: string) => void
}

export interface ListResult {
  catalog: Catalog
  playlists: Playlist[]
  stats: {
    myMusic: { listed: number; reported: number }
    playlists: { listed: number; reported: number; tracksListed: number; tracksReported: number }
  }
}

export async function listPlaylists(
  client: VkWebClient,
  ownerId: number,
): Promise<{ playlists: Playlist[]; reportedCount: number }> {
  let reportedCount = 0
  const chunks = client.paginate<RawListPage>(
    'audio.getPlaylists',
    { owner_id: ownerId, count: 100 },
    {
      extract: (page) => (Array.isArray(page.items) ? page.items : []),
      onPage: (page) => {
        if (typeof page.count === 'number') reportedCount = page.count
      },
    },
  )
  const playlists: Playlist[] = []
  for await (const chunk of chunks) {
    for (const raw of chunk) {
      const playlist = toPlaylist(raw as RawPlaylist)
      if (playlist) playlists.push(playlist)
    }
  }
  return { playlists, reportedCount }
}

async function collectSource(source: MyMusicSource | PlaylistSource, limit?: number): Promise<Track[]> {
  const tracks = await collectAll(source.tracks())
  return limit === undefined ? tracks : tracks.slice(0, limit)
}

export async function buildCatalog(client: VkWebClient, opts: ListOptions): Promise<ListResult> {
  const selected = opts.sources ?? ALL_SOURCES
  const onProgress = opts.onProgress ?? (() => {})
  let catalog: Catalog = opts.existing ?? {
    version: 1,
    generatedAt: new Date().toISOString(),
    owner: { id: opts.ownerId },
    sources: [],
    tracks: {},
  }
  const stats: ListResult['stats'] = {
    myMusic: { listed: 0, reported: 0 },
    playlists: { listed: 0, reported: 0, tracksListed: 0, tracksReported: 0 },
  }
  let playlists: Playlist[] = []

  if (selected.includes('my-music')) {
    onProgress('Listing «Моя музыка»…')
    const source = new MyMusicSource(client, opts.ownerId)
    const tracks = await collectSource(source, opts.limit)
    stats.myMusic = { listed: tracks.length, reported: source.reportedCount }
    catalog = upsertSource(catalog, toCatalogSource(source, tracks.length), tracks)
    onProgress(`  ${tracks.length} listed, VK reports ${source.reportedCount}`)
  }

  if (selected.includes('playlists')) {
    onProgress('Listing playlists…')
    const listed = await listPlaylists(client, opts.ownerId)
    playlists = listed.playlists
    stats.playlists.reported = listed.reportedCount
    for (const playlist of playlists) {
      const source = new PlaylistSource(
        client,
        playlist.playlistId,
        playlist.ownerId,
        playlist.accessKey,
        playlist.title,
      )
      const tracks = await collectSource(source, opts.limit)
      stats.playlists.listed++
      stats.playlists.tracksListed += tracks.length
      stats.playlists.tracksReported += playlist.count
      catalog = upsertSource(catalog, toCatalogSource(source, tracks.length), tracks)
      onProgress(
        `  ${playlist.type === 1 ? 'album' : 'playlist'} ${playlist.title}: ${tracks.length}/${playlist.count}`,
      )
    }
  }

  catalog.generatedAt = new Date().toISOString()
  return { catalog, playlists, stats }
}

function toCatalogSource(source: MyMusicSource | PlaylistSource, listed: number): CatalogSource {
  return {
    kind: source.kind,
    id: source.id,
    title: source.title,
    reportedCount: source.reportedCount || listed,
    trackIds: [],
  }
}

export function catalogStats(catalog: Catalog): {
  sources: number
  tracks: number
  withUrl: number
  withStreams: number
  lossless: number
  withCover: number
  durationSec: number
} {
  const tracks = Object.values(catalog.tracks)
  return {
    sources: catalog.sources.length,
    tracks: tracks.length,
    withUrl: tracks.filter((t) => t.url).length,
    withStreams: tracks.filter((t) => t.streams.length > 0).length,
    lossless: tracks.filter((t) => t.streams.some((s) => s.type === 'flac')).length,
    withCover: tracks.filter((t) => t.album?.thumb).length,
    durationSec: tracks.reduce((sum, t) => sum + t.duration, 0),
  }
}

export function formatDuration(seconds: number): string {
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.round((seconds % 3600) / 60)
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`
}
