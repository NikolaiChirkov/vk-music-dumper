export type StreamType = 'flac' | 'aac' | 'aac_low' | 'dash' | 'hls_range' | 'hls_ts' | 'mp3' | (string & {})

export interface TrackStream {
  type: StreamType
  url: string
  fallbackUrl?: string
}

export interface TrackAlbum {
  id: number
  title: string
  ownerId: number
  accessKey?: string
  thumb?: Record<string, string>
}

export interface MainArtist {
  id: string
  name: string
}

export interface Track {
  id: string
  ownerId: number
  audioId: number
  artist: string
  title: string
  duration: number
  url?: string
  streams: TrackStream[]
  album?: TrackAlbum
  mainArtists: MainArtist[]
  genreId?: number
  hasLyrics?: boolean
  subtitle?: string
  isLicensed?: boolean
  isExplicit?: boolean
  contentRestricted?: boolean
  dateAdded?: number
}

export interface PlaylistGenre {
  id: number
  name: string
}

export interface PlaylistOrigin {
  playlistId: number
  ownerId: number
  accessKey?: string
}

export interface Playlist {
  id: string
  ownerId: number
  playlistId: number
  accessKey: string
  type: 0 | 1
  title: string
  description?: string
  count: number
  year?: number
  genres: PlaylistGenre[]
  mainArtists: MainArtist[]
  photo?: Record<string, string>
  original?: PlaylistOrigin
  isFollowing?: boolean
}

export type SourceKind = 'my-music' | 'playlist'

export interface Source {
  kind: SourceKind
  id: string
  title: string
  reportedCount: number
  tracks(): AsyncIterable<Track>
}

export interface RawAudio {
  id?: unknown
  owner_id?: unknown
  artist?: unknown
  title?: unknown
  duration?: unknown
  url?: unknown
  audio_streams?: unknown
  album?: unknown
  main_artists?: unknown
  genre_id?: unknown
  has_lyrics?: unknown
  subtitle?: unknown
  is_licensed?: unknown
  is_explicit?: unknown
  content_restricted?: unknown
  date?: unknown
  [key: string]: unknown
}

export interface RawPlaylist {
  id?: unknown
  owner_id?: unknown
  type?: unknown
  title?: unknown
  description?: unknown
  count?: unknown
  year?: unknown
  genres?: unknown
  main_artists?: unknown
  photo?: unknown
  access_key?: unknown
  original?: unknown
  is_following?: unknown
  [key: string]: unknown
}
