import type {
  MainArtist,
  Playlist,
  PlaylistGenre,
  PlaylistOrigin,
  RawAudio,
  RawPlaylist,
  Track,
  TrackAlbum,
  TrackStream,
} from './types.ts'

const str = (value: unknown): string =>
  typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''
const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined
const bool = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined)
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
const stringRecord = (value: unknown): Record<string, string> | undefined => {
  const item = record(value)
  if (!item) return undefined
  const entries = Object.entries(item).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0,
  )
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}
const list = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : []

export function trackId(ownerId: number, audioId: number): string {
  return `${ownerId}_${audioId}`
}

export function parseTrackId(id: string): { ownerId: number; audioId: number } | undefined {
  const match = /^(-?\d+)_(\d+)$/.exec(id)
  if (!match) return undefined
  return { ownerId: Number(match[1]), audioId: Number(match[2]) }
}

export function toArtists(raw: unknown): MainArtist[] {
  return list(raw)
    .map((item) => ({ id: str(item.id), name: str(item.name) }))
    .filter((artist) => artist.name.length > 0)
}

export function toStreams(raw: unknown): TrackStream[] {
  return list(raw)
    .map((item) => ({
      type: str(item.type),
      url: str(item.url),
      fallbackUrl: str(item.fallback_url) || undefined,
    }))
    .filter((stream) => stream.type && stream.url)
}

export function toAlbum(raw: unknown): TrackAlbum | undefined {
  const item = record(raw)
  if (!item || !str(item.title)) return undefined
  const id = Number(item.id)
  const ownerId = Number(item.owner_id)
  const thumb = stringRecord(item.thumb)
  return {
    id: Number.isFinite(id) ? id : 0,
    title: str(item.title),
    ownerId: Number.isFinite(ownerId) ? ownerId : 0,
    accessKey: str(item.access_key) || undefined,
    thumb,
  }
}

export function toTrack(raw: RawAudio): Track | undefined {
  const ownerId = num(raw.owner_id)
  const audioId = num(raw.id)
  if (ownerId === undefined || audioId === undefined) return undefined
  const track: Track = {
    id: trackId(ownerId, audioId),
    ownerId,
    audioId,
    artist: str(raw.artist) || 'Unknown Artist',
    title: str(raw.title) || 'Untitled',
    duration: num(raw.duration) ?? 0,
    streams: toStreams(raw.audio_streams),
    mainArtists: toArtists(raw.main_artists),
  }
  const url = str(raw.url)
  if (url) track.url = url
  const album = toAlbum(raw.album)
  if (album) track.album = album
  const genreId = num(raw.genre_id)
  if (genreId !== undefined) track.genreId = genreId
  const hasLyrics = bool(raw.has_lyrics)
  if (hasLyrics !== undefined) track.hasLyrics = hasLyrics
  const subtitle = str(raw.subtitle)
  if (subtitle) track.subtitle = subtitle
  const isLicensed = bool(raw.is_licensed)
  if (isLicensed !== undefined) track.isLicensed = isLicensed
  const isExplicit = bool(raw.is_explicit)
  if (isExplicit !== undefined) track.isExplicit = isExplicit
  const restricted = bool(raw.content_restricted)
  if (restricted !== undefined) track.contentRestricted = restricted
  const dateAdded = num(raw.date)
  if (dateAdded !== undefined) track.dateAdded = dateAdded
  return track
}

export function toPlaylist(raw: RawPlaylist): Playlist | undefined {
  const ownerId = num(raw.owner_id)
  const playlistId = num(raw.id)
  if (ownerId === undefined || playlistId === undefined) return undefined
  const origin = record(raw.original)
  const original: PlaylistOrigin | undefined = origin
    ? {
        playlistId: Number(origin.playlist_id),
        ownerId: Number(origin.owner_id),
        accessKey: str(origin.access_key) || undefined,
      }
    : undefined
  const genres: PlaylistGenre[] = list(raw.genres)
    .map((genre) => ({ id: Number(genre.id), name: str(genre.name) }))
    .filter((genre) => genre.name.length > 0)
  const playlist: Playlist = {
    id: trackId(ownerId, playlistId),
    ownerId,
    playlistId,
    accessKey: str(raw.access_key),
    type: raw.type === 1 ? 1 : 0,
    title: str(raw.title) || 'Untitled',
    count: num(raw.count) ?? 0,
    genres,
    mainArtists: toArtists(raw.main_artists),
  }
  const description = str(raw.description)
  if (description) playlist.description = description
  const year = num(raw.year)
  if (year !== undefined) playlist.year = year
  const photo = stringRecord(raw.photo)
  if (photo) playlist.photo = photo
  if (original && Number.isFinite(original.playlistId) && Number.isFinite(original.ownerId))
    playlist.original = original
  const isFollowing = bool(raw.is_following)
  if (isFollowing !== undefined) playlist.isFollowing = isFollowing
  return playlist
}

export function pickCoverUrl(
  sizes: Record<string, string> | undefined,
  preferred = 'photo_600',
): string | undefined {
  if (!sizes) return undefined
  const keys = Object.keys(sizes)
  if (keys.length === 0) return undefined
  if (sizes[preferred]) return sizes[preferred]
  const rank = (key: string): number => Number(/photo_(\d+)/.exec(key)?.[1] ?? 0)
  const sorted = keys
    .filter((key) => rank(key) > 0 && rank(key) <= Number(/photo_(\d+)/.exec(preferred)?.[1] ?? 600))
    .sort((a, b) => rank(b) - rank(a))
  return sorted[0] ? sizes[sorted[0]] : sizes[keys[0] ?? '']
}

export function primaryArtist(track: Track): string {
  return track.mainArtists[0]?.name ?? track.artist
}
