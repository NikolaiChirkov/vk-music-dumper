import { describe, expect, it } from 'vitest'
import {
  HlsError,
  isHlsPlaylistBytes,
  isHlsUrl,
  ivForSequence,
  parseAttributes,
  parseIv,
  parseM3u8,
} from '../src/download/m3u8.ts'

const BASE = 'https://cs9-7v4.vkuseraudio.ru/p1/audio/hls/abc/'

const MEDIA = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:10
#EXT-X-MEDIA-SEQUENCE:5
#EXT-X-PLAYLIST-TYPE:VOD
#EXTINF:10.0,
#EXT-X-KEY:METHOD=AES-128,URI="key?id=1&sig=aaa"
seg/5.ts?a=b
#EXTINF:10.0,
#EXT-X-KEY:METHOD=NONE
seg/6.ts?a=b
#EXTINF:10.0,
#EXT-X-KEY:METHOD=AES-128,URI="key?id=1&sig=bbb",IV=0x1234
seg/7.ts
#EXT-X-ENDLIST
`

const MASTER = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2",RESOLUTION=1x1
low/index.m3u8?siren=1
#EXT-X-STREAM-INF:BANDWIDTH=320000,CODECS="mp4a.40.2"
hi/index.m3u8?siren=1
`

const FMP4 = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4.0,
#EXT-X-BYTERANGE:1000@0
media.mp4
#EXTINF:4.0,
#EXT-X-BYTERANGE:1000
media.mp4
#EXT-X-ENDLIST
`

describe('parseM3u8', () => {
  it('parses a media playlist with alternating AES-128 / NONE keys and sequence-based IVs', () => {
    const playlist = parseM3u8(MEDIA, `${BASE}index.m3u8`)
    expect(playlist.isMaster).toBe(false)
    expect(playlist.targetDuration).toBe(10)
    expect(playlist.mediaSequence).toBe(5)
    expect(playlist.segments.map((s) => s.sequence)).toEqual([5, 6, 7])
    expect(playlist.segments.map((s) => Boolean(s.key))).toEqual([true, false, true])
    expect(playlist.segments[0]?.key?.url).toBe(`${BASE}key?id=1&sig=aaa`)
    expect(playlist.segments[0]?.key?.iv).toBeUndefined()
    expect(playlist.segments[0]?.url).toBe(`${BASE}seg/5.ts?a=b`)
    expect(playlist.segments[2]?.key).toEqual({ url: `${BASE}key?id=1&sig=bbb`, iv: parseIv('0x1234') })
    expect(playlist.keyTags).toHaveLength(3)
    expect(playlist.tagNames).toContain('#EXT-X-PLAYLIST-TYPE')
  })

  it('parses a master playlist and keeps variants with bandwidth and codecs', () => {
    const playlist = parseM3u8(MASTER, `${BASE}index.m3u8`)
    expect(playlist.isMaster).toBe(true)
    expect(playlist.variants.map((v) => v.bandwidth)).toEqual([128000, 320000])
    expect(playlist.variants[0]?.url).toBe(`${BASE}low/index.m3u8?siren=1`)
    expect(playlist.variants[1]?.codecs).toBe('mp4a.40.2')
    expect(playlist.variants[0]?.resolution).toBe('1x1')
    expect(playlist.segments).toHaveLength(0)
  })

  it('handles EXT-X-MAP and byte ranges with implicit offsets', () => {
    const playlist = parseM3u8(FMP4, `${BASE}index.m3u8`)
    expect(playlist.initSection?.url).toBe(`${BASE}init.mp4`)
    expect(playlist.segments.map((s) => s.byteRange)).toEqual([
      { offset: 0, length: 1000 },
      { offset: 1000, length: 1000 },
    ])
  })

  it('rejects unsupported encryption methods, key formats and malformed IVs', () => {
    expect(() => parseM3u8('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k"\na.ts\n', BASE)).toThrow(HlsError)
    expect(() =>
      parseM3u8(
        '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k",KEYFORMAT="com.apple.streamingkeydelivery"\na.ts\n',
        BASE,
      ),
    ).toThrow(/keyformat/)
    expect(() => parseIv('not-hex')).toThrow(HlsError)
    expect(() => parseM3u8('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128\na.ts\n', BASE)).toThrow(/without URI/)
  })

  it('exposes helpers for attributes, IVs and playlist detection', () => {
    expect(parseAttributes('#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="a,b"')).toEqual({
      BANDWIDTH: '1',
      CODECS: 'a,b',
    })
    expect([...ivForSequence(5)]).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5])
    expect(ivForSequence(0x100)[15]).toBe(0)
    expect(ivForSequence(0x100)[14]).toBe(1)
    expect(isHlsUrl('https://x/index.m3u8?siren=1')).toBe(true)
    expect(isHlsUrl('https://x/a.mp3?siren=1')).toBe(false)
    expect(isHlsPlaylistBytes(new TextEncoder().encode('#EXTM3U\n'))).toBe(true)
    expect(isHlsPlaylistBytes(Uint8Array.of(0xff, 0xf1))).toBe(false)
  })
})
