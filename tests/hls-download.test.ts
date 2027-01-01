import { createCipheriv, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { downloadHls, HlsError, loadPlaylist } from '../src/download/hls.ts'
import { RetryError } from '../src/util/retry.ts'
import { byFragment, MockHttp } from './helpers/http-mock.ts'

const HOST = 'https://cdn.example'

function encrypt(plain: Uint8Array, key: Buffer, iv: Buffer): Uint8Array {
  const cipher = createCipheriv('aes-128-cbc', key, iv)
  return new Uint8Array(Buffer.concat([cipher.update(plain), cipher.final()]))
}

function fmp4Fixture(): { http: MockHttp; init: Uint8Array; plains: Uint8Array[]; playlistUrl: string } {
  const keyA = randomBytes(16)
  const keyB = randomBytes(16)
  const init = randomBytes(4)
  const plains = [randomBytes(188 * 3), randomBytes(188 * 2), randomBytes(188 * 4 + 7)]
  const enc1 = encrypt(plains[0]!, keyA, Buffer.from(Array(15).fill(0).concat([7])))
  const explicitIv = randomBytes(16)
  const enc3 = encrypt(plains[2]!, keyB, explicitIv)
  const file = Buffer.concat([Buffer.from(enc1), Buffer.from(plains[1]!), Buffer.from(enc3)])
  const media = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-MEDIA-SEQUENCE:7',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:4.0,',
    `#EXT-X-KEY:METHOD=AES-128,URI="${HOST}/key?id=a"`,
    `#EXT-X-BYTERANGE:${enc1.length}@0`,
    `${HOST}/media.mp4`,
    '#EXTINF:4.0,',
    '#EXT-X-KEY:METHOD=NONE',
    `#EXT-X-BYTERANGE:${plains[1]!.length}`,
    `${HOST}/media.mp4`,
    '#EXTINF:4.0,',
    `#EXT-X-KEY:METHOD=AES-128,URI="${HOST}/key?id=b",IV=0x${Buffer.from(explicitIv).toString('hex')}`,
    `#EXT-X-BYTERANGE:${enc3.length}`,
    `${HOST}/media.mp4`,
    '#EXT-X-ENDLIST',
    '',
  ].join('\n')
  const master = `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=128000\n${HOST}/lo/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=384000,CODECS="mp4a.40.2"\n${HOST}/hi/index.m3u8\n`
  const slice = (start: number, end: number): Uint8Array => new Uint8Array(file.subarray(start, end + 1))
  const http = new MockHttp([
    byFragment('/master.m3u8', master),
    byFragment('/hi/index.m3u8', media),
    byFragment('/lo/index.m3u8', '#EXTM3U\n#EXT-X-ENDLIST\n'),
    { match: (url) => url.includes('/init.mp4'), body: init },
    { match: (url) => url.includes('/key?id=a'), body: new Uint8Array(keyA) },
    { match: (url) => url.includes('/key?id=b'), body: new Uint8Array(keyB) },
    {
      match: (url, init) =>
        url.includes('/media.mp4') && init?.headers?.Range === `bytes=0-${enc1.length - 1}`,
      body: slice(0, enc1.length - 1),
    },
    {
      match: (url, init) =>
        url.includes('/media.mp4') &&
        init?.headers?.Range === `bytes=${enc1.length}-${enc1.length + plains[1]!.length - 1}`,
      body: slice(enc1.length, enc1.length + plains[1]!.length - 1),
    },
    {
      match: (url, init) =>
        url.includes('/media.mp4') &&
        init?.headers?.Range === `bytes=${enc1.length + plains[1]!.length}-${file.length - 1}`,
      body: slice(enc1.length + plains[1]!.length, file.length - 1),
    },
  ])
  return { http, init, plains, playlistUrl: `${HOST}/master.m3u8` }
}

describe('downloadHls', () => {
  it('follows the best variant, sends byte ranges, fetches each key once and assembles init + decrypted segments in order', async () => {
    const { http, init, plains, playlistUrl } = fmp4Fixture()
    const progress: Array<[number, number]> = []
    const result = await downloadHls(http, playlistUrl, {
      concurrency: 4,
      onProgress: (done, total) => progress.push([done, total]),
    })
    expect(result.levels).toBe(1)
    expect(result.segments).toBe(3)
    expect(result.encryptedSegments).toBe(2)
    expect(result.hasInitSection).toBe(true)
    const expected = new Uint8Array(init.byteLength + plains.reduce((sum, p) => sum + p.byteLength, 0))
    expected.set(init, 0)
    let offset = init.byteLength
    for (const plain of plains) {
      expected.set(plain, offset)
      offset += plain.byteLength
    }
    expect([...result.data]).toEqual([...expected])
    expect(http.callsTo('/key?id=a')).toBe(1)
    expect(http.callsTo('/key?id=b')).toBe(1)
    expect(http.callsTo('/lo/index.m3u8')).toBe(0)
    expect(http.callsTo('/media.mp4')).toBe(3)
    expect(progress.at(-1)).toEqual([3, 3])
  })

  it('resolves a single-level playlist without a master', async () => {
    const http = new MockHttp([
      byFragment('/plain.m3u8', '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nseg.ts\n#EXT-X-ENDLIST\n'),
      byFragment('/seg.ts', Uint8Array.of(1, 2, 3)),
    ])
    const { levels } = await loadPlaylist(http, `${HOST}/plain.m3u8`)
    expect(levels).toBe(0)
    const result = await downloadHls(http, `${HOST}/plain.m3u8`)
    expect([...result.data]).toEqual([1, 2, 3])
    expect(result.encryptedSegments).toBe(0)
  })

  it('rejects non-playlist responses', async () => {
    const http = new MockHttp([byFragment('/x.m3u8', '<html>blocked</html>')])
    await expect(downloadHls(http, `${HOST}/x.m3u8`)).rejects.toBeInstanceOf(HlsError)
  })

  it('retries failing segments and surfaces a RetryError when they keep failing', async () => {
    const http = new MockHttp([
      byFragment('/p.m3u8', '#EXTM3U\n#EXTINF:6,\nok.ts\n#EXTINF:6,\nbad.ts\n#EXT-X-ENDLIST\n'),
      byFragment('/ok.ts', Uint8Array.of(9)),
      byFragment('/bad.ts', 'nope', { status: 404 }),
    ])
    await expect(downloadHls(http, `${HOST}/p.m3u8`, { retries: 2 })).rejects.toBeInstanceOf(RetryError)
    expect(http.callsTo('/bad.ts')).toBe(2)
  })

  it('recovers when a segment fails once and then succeeds', async () => {
    const http = new MockHttp([
      byFragment('/q.m3u8', '#EXTM3U\n#EXTINF:6,\nflaky.ts\n#EXT-X-ENDLIST\n'),
      { match: (url) => url.includes('/flaky.ts'), body: Uint8Array.of(7), failTimes: 1 },
    ])
    const result = await downloadHls(http, `${HOST}/q.m3u8`, { retries: 3 })
    expect([...result.data]).toEqual([7])
    expect(http.callsTo('/flaky.ts')).toBe(2)
  })
})
