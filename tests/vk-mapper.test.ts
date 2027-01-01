import { describe, expect, it } from 'vitest'
import { parseTrackId, pickCoverUrl, primaryArtist, toPlaylist, toTrack, trackId } from '../src/vk/mapper.ts'
import type { RawAudio } from '../src/vk/types.ts'

const RAW_TRACK: RawAudio = {
  artist: 'Example Artist',
  id: 7001,
  owner_id: 1000000,
  title: 'Example Track',
  duration: 203,
  access_key: 'key',
  is_explicit: false,
  is_licensed: true,
  track_code: 'code',
  url: 'https://cs9-7v4.vkuseraudio.ru/s/v1/acmp/abc.mp3?siren=1',
  audio_streams: [
    {
      type: 'aac',
      url: 'https://vd648.okcdn.ru/?type=1&sig=x',
      fallback_url: 'https://vd527.okcdn.ru/?type=1',
    },
    { type: 'flac', url: 'https://ok8-8.vkuser.net/?type=3', extra: 1 },
    { type: 'broken' },
  ],
  date: 1697663704,
  like: true,
  genre_id: 1,
  album: {
    id: 5000,
    title: 'Example Album',
    owner_id: -2000001,
    access_key: 'ak',
    thumb: { width: 300, photo_34: 'u34', photo_68: 'u68', photo_600: 'u600', photo_1200: 'u1200' },
  },
  main_artists: [{ name: 'Main Artist', domain: 'd', id: '611', is_followed: false }],
}

describe('toTrack', () => {
  it('maps a real VK audio object to the domain model', () => {
    const track = toTrack(RAW_TRACK)
    expect(track).toEqual({
      id: '1000000_7001',
      ownerId: 1000000,
      audioId: 7001,
      artist: 'Example Artist',
      title: 'Example Track',
      duration: 203,
      url: 'https://cs9-7v4.vkuseraudio.ru/s/v1/acmp/abc.mp3?siren=1',
      streams: [
        {
          type: 'aac',
          url: 'https://vd648.okcdn.ru/?type=1&sig=x',
          fallbackUrl: 'https://vd527.okcdn.ru/?type=1',
        },
        { type: 'flac', url: 'https://ok8-8.vkuser.net/?type=3', fallbackUrl: undefined },
      ],
      album: {
        id: 5000,
        title: 'Example Album',
        ownerId: -2000001,
        accessKey: 'ak',
        thumb: { photo_34: 'u34', photo_68: 'u68', photo_600: 'u600', photo_1200: 'u1200' },
      },
      mainArtists: [{ id: '611', name: 'Main Artist' }],
      genreId: 1,
      isLicensed: true,
      isExplicit: false,
      dateAdded: 1697663704,
    })
  })

  it('tolerates missing optional fields and defaults the basics', () => {
    const track = toTrack({ id: 1, owner_id: -2 })
    expect(track).toEqual({
      id: '-2_1',
      ownerId: -2,
      audioId: 1,
      artist: 'Unknown Artist',
      title: 'Untitled',
      duration: 0,
      streams: [],
      mainArtists: [],
    })
  })

  it('returns undefined without identifying fields', () => {
    expect(toTrack({ id: 1 })).toBeUndefined()
    expect(toTrack({ owner_id: 1, id: 'abc' })).toBeUndefined()
  })
})

describe('toPlaylist', () => {
  it('maps albums and saved playlists', () => {
    const album = toPlaylist({
      id: 28,
      owner_id: 1000000,
      type: 1,
      title: 'Example Soundtrack',
      count: 9,
      year: 2014,
      genres: [{ id: 25, name: 'Soundtrack' }],
      access_key: 'k',
      photo: { photo_34: 'p34', photo_270: 'p270' },
      original: { playlist_id: 8001, owner_id: -2000002, access_key: 'o' },
    })
    expect(album).toEqual({
      id: '1000000_28',
      ownerId: 1000000,
      playlistId: 28,
      accessKey: 'k',
      type: 1,
      title: 'Example Soundtrack',
      count: 9,
      genres: [{ id: 25, name: 'Soundtrack' }],
      mainArtists: [],
      year: 2014,
      photo: { photo_34: 'p34', photo_270: 'p270' },
      original: { playlistId: 8001, ownerId: -2000002, accessKey: 'o' },
    })
    const saved = toPlaylist({ id: 30, owner_id: 1, type: 0, title: 'Mix', count: 6, original: 'garbage' })
    expect(saved?.type).toBe(0)
    expect(saved?.original).toBeUndefined()
    expect(toPlaylist({ id: 1 })).toBeUndefined()
  })
})

describe('helpers', () => {
  it('builds and parses track ids', () => {
    expect(trackId(-200, 5)).toBe('-200_5')
    expect(parseTrackId('-200_5')).toEqual({ ownerId: -200, audioId: 5 })
    expect(parseTrackId('abc')).toBeUndefined()
  })

  it('picks the preferred cover size and degrades gracefully', () => {
    expect(pickCoverUrl({ photo_34: 'a', photo_68: 'b', photo_1200: 'c' })).toBe('b')
    expect(pickCoverUrl({ photo_34: 'a', photo_1200: 'c' }, 'photo_1200')).toBe('c')
    expect(pickCoverUrl({ other: 'z' })).toBe('z')
    expect(pickCoverUrl(undefined)).toBeUndefined()
    expect(pickCoverUrl({})).toBeUndefined()
  })

  it('prefers the main artist when present', () => {
    const track = toTrack(RAW_TRACK)
    expect(track && primaryArtist(track)).toBe('Main Artist')
    const plain = toTrack({ id: 1, owner_id: 1, artist: 'A' })
    expect(plain && primaryArtist(plain)).toBe('A')
  })
})
