import { readJsonOrThrow, writeJsonAtomic } from './util/json.ts'
import { pickCoverUrl } from './vk/mapper.ts'
import type { Playlist, SourceKind, Track } from './vk/types.ts'

export interface PlaylistMeta {
  type: 0 | 1
  year?: number
  genres: string[]
  mainArtists: string[]
  cover?: string
  original?: string
}

export interface CatalogSource {
  kind: SourceKind
  id: string
  title: string
  reportedCount: number
  trackIds: string[]
  playlist?: PlaylistMeta
}

export interface Catalog {
  version: 1
  generatedAt: string
  owner: { id: number; title?: string }
  sources: CatalogSource[]
  tracks: Record<string, Track>
}

export function createCatalog(ownerId: number, title?: string): Catalog {
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    owner: { id: ownerId, title },
    sources: [],
    tracks: {},
  }
}

export function playlistMeta(playlist: Playlist): PlaylistMeta {
  return {
    type: playlist.type,
    year: playlist.year,
    genres: playlist.genres.map((genre) => genre.name),
    mainArtists: playlist.mainArtists.map((artist) => artist.name),
    cover: pickCoverUrl(playlist.photo, 'photo_1200'),
    original: playlist.original ? `${playlist.original.ownerId}_${playlist.original.playlistId}` : undefined,
  }
}

export function upsertSource(
  catalog: Catalog,
  source: CatalogSource,
  tracks: readonly Track[],
  playlist?: Playlist,
): Catalog {
  const next: Catalog = {
    ...catalog,
    sources: catalog.sources.filter((item) => item.id !== source.id),
    tracks: { ...catalog.tracks },
  }
  for (const track of tracks) next.tracks[track.id] = track
  next.sources.push({
    ...source,
    trackIds: [...new Set(tracks.map((track) => track.id))],
    playlist: playlist ? playlistMeta(playlist) : source.playlist,
  })
  next.generatedAt = new Date().toISOString()
  return next
}

export function sourceOfTrack(catalog: Catalog, trackId: string): CatalogSource | undefined {
  return catalog.sources.find((source) => source.trackIds.includes(trackId))
}

export function sourcesOfTrack(catalog: Catalog, trackId: string): CatalogSource[] {
  return catalog.sources.filter((source) => source.trackIds.includes(trackId))
}

export function allTrackIds(catalog: Catalog): string[] {
  return Object.keys(catalog.tracks)
}

export class CatalogStore {
  private readonly path: string

  constructor(path: string) {
    this.path = path
  }

  load(): Catalog | undefined {
    try {
      const catalog = readJsonOrThrow<Catalog>(this.path)
      return catalog.version === 1 && Array.isArray(catalog.sources) && catalog.tracks ? catalog : undefined
    } catch {
      return undefined
    }
  }

  save(catalog: Catalog): void {
    writeJsonAtomic(this.path, catalog)
  }
}
