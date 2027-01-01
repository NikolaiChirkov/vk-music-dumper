import { createCipheriv, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { decryptAes128Cbc, detectCodec, type HlsPlaylist, ivForSequence, parseM3u8 } from '../spike/m3u8.ts'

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
#EXT-X-KEY:METHOD=AES-128,URI="key?id=1&sig=bbb"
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

describe('spike parseM3u8', () => {
  it('parses a media playlist with alternating AES-128 / NONE keys and sequence-based IVs', () => {
    const p: HlsPlaylist = parseM3u8(MEDIA, `${BASE}index.m3u8`)
    expect(p.isMaster).toBe(false)
    expect(p.targetDuration).toBe(10)
    expect(p.mediaSequence).toBe(5)
    expect(p.segments).toHaveLength(3)
    expect(p.segments.map((s) => s.seq)).toEqual([5, 6, 7])
    expect(p.segments.map((s) => Boolean(s.key))).toEqual([true, false, true])
    expect(p.segments[0]?.key?.url).toBe(`${BASE}key?id=1&sig=aaa`)
    expect(p.segments[0]?.key?.iv).toBeUndefined()
    expect(p.segments[0]?.url).toBe(`${BASE}seg/5.ts?a=b`)
    expect(p.segments[2]?.key?.url).toBe(`${BASE}key?id=1&sig=bbb`)
    expect(p.keyTags).toHaveLength(3)
    expect(p.tagNames).toContain('#EXT-X-PLAYLIST-TYPE')
  })

  it('parses a master playlist and keeps variants with bandwidth/codec', () => {
    const p = parseM3u8(MASTER, `${BASE}index.m3u8`)
    expect(p.isMaster).toBe(true)
    expect(p.variants).toHaveLength(2)
    expect(p.variants.map((v) => v.bandwidth)).toEqual([128000, 320000])
    expect(p.variants[0]?.url).toBe(`${BASE}low/index.m3u8?siren=1`)
    expect(p.variants[1]?.codecs).toBe('mp4a.40.2')
    expect(p.variants[0]?.resolution).toBe('1x1')
    expect(p.segments).toHaveLength(0)
  })

  it('handles EXT-X-MAP and byteranges with implicit offsets', () => {
    const p = parseM3u8(FMP4, `${BASE}index.m3u8`)
    expect(p.map?.url).toBe(`${BASE}init.mp4`)
    expect(p.segments).toHaveLength(2)
    expect(p.segments[0]?.byterange).toEqual({ offset: 0, length: 1000 })
    expect(p.segments[1]?.byterange).toEqual({ offset: 1000, length: 1000 })
  })

  it('rejects unsupported encryption methods', () => {
    expect(() => parseM3u8('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k"\na.ts\n', BASE)).toThrow(
      /Unsupported/,
    )
  })
})

describe('spike HLS AES-128', () => {
  it('derives the IV from the media sequence number as a 128-bit big-endian integer', () => {
    expect(ivForSequence(5).toString('hex')).toBe('00000000000000000000000000000005')
    expect(ivForSequence(0x100).toString('hex')).toBe('00000000000000000000000000000100')
  })

  it('round-trips an AES-128-CBC encrypted segment with PKCS7 padding', () => {
    const key = randomBytes(16)
    const iv = ivForSequence(42)
    const plain = randomBytes(188 * 7 + 13) // not block-aligned on purpose
    const cipher = createCipheriv('aes-128-cbc', key, iv)
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()])
    expect(encrypted.length % 16).toBe(0)
    expect(decryptAes128Cbc(encrypted, key, iv).equals(plain)).toBe(true)
  })
})

describe('spike detectCodec', () => {
  it('recognises ADTS AAC, MPEG audio frames, ID3 headers and fMP4', () => {
    expect(detectCodec(Buffer.from('fff1508000', 'hex'))).toBe('aac')
    expect(detectCodec(Buffer.from('fff9508000', 'hex'))).toBe('aac')
    expect(detectCodec(Buffer.from('fff0508000', 'hex'))).toBe('aac') // protection_absent=0 (CRC follows)
    expect(detectCodec(Buffer.from('fffb906400', 'hex'))).toBe('mp3')
    expect(detectCodec(Buffer.from('fff3946400', 'hex'))).toBe('mp3') // MPEG-2 Layer III
    expect(detectCodec(Buffer.from('494433040000000000', 'hex'))).toBe('mp3')
    expect(detectCodec(Buffer.from('00000018667479706d703431', 'hex'))).toBe('mp4')
    // MPEG-TS: 0x47 sync byte every 188 bytes
    const ts = Buffer.alloc(400)
    ts[0] = 0x47
    ts[188] = 0x47
    ts[376] = 0x47
    expect(detectCodec(ts)).toBe('ts')
    expect(detectCodec(Buffer.from('000000016670', 'hex'))).toBe('unknown')
    expect(detectCodec(Buffer.alloc(2))).toBe('unknown')
  })
})
