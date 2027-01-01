import pLimit from 'p-limit'
import { concatBytes } from '../util/fs.ts'
import { fetchBytes, fetchText, type HttpFetcher, type HttpInit } from '../util/http.ts'
import { type RetryOptions, withRetry } from '../util/retry.ts'
import { decryptAes128Cbc } from './aes.ts'
import { HlsError, type HlsPlaylist, isHlsUrl, ivForSequence, parseM3u8 } from './m3u8.ts'

export interface HlsDownloadOptions {
  concurrency?: number
  retries?: number
  signal?: AbortSignal
  onProgress?: (done: number, total: number) => void
}

export interface HlsDownloadResult {
  data: Uint8Array
  segments: number
  encryptedSegments: number
  levels: number
  hasInitSection: boolean
}

const MAX_LEVELS = 3

export type { HlsPlaylist }
export { HlsError, isHlsUrl, parseM3u8 }

export async function loadPlaylist(
  http: HttpFetcher,
  url: string,
  retries = 3,
): Promise<{ playlist: HlsPlaylist; levels: number }> {
  const fetchPlaylist = (playlistUrl: string): Promise<string> =>
    withRetry(() => fetchText(http, playlistUrl), { attempts: retries })
  const first = await fetchPlaylist(url)
  if (!first.startsWith('#EXTM3U')) throw new HlsError(`Not an HLS playlist: ${url}`)
  let playlist = parseM3u8(first, url)
  let levels = 0
  while (playlist.isMaster) {
    if (levels >= MAX_LEVELS) throw new HlsError(`Too many nested master playlists: ${url}`)
    const best = playlist.variants.reduce<HlsPlaylist['variants'][number] | undefined>(
      (top, variant) => (!top || variant.bandwidth > top.bandwidth ? variant : top),
      undefined,
    )
    if (!best) throw new HlsError(`Master playlist without variants: ${url}`)
    const next = await fetchPlaylist(best.url)
    if (!next.startsWith('#EXTM3U')) throw new HlsError(`Not an HLS playlist: ${best.url}`)
    playlist = parseM3u8(next, best.url)
    levels++
  }
  return { playlist, levels }
}

export async function downloadHls(
  http: HttpFetcher,
  url: string,
  opts: HlsDownloadOptions = {},
): Promise<HlsDownloadResult> {
  const { playlist, levels } = await loadPlaylist(http, url, opts.retries)
  const limit = pLimit(Math.max(1, opts.concurrency ?? 8))
  const retryOptions = (extra: Partial<RetryOptions> = {}): RetryOptions => ({
    attempts: opts.retries ?? 3,
    signal: opts.signal,
    ...extra,
  })
  const keys = new Map<string, Promise<Uint8Array>>()
  const getKey = (key: NonNullable<HlsPlaylist['segments'][number]['key']>): Promise<Uint8Array> => {
    let pending = keys.get(key.url)
    if (!pending) {
      pending = withRetry(() => fetchBytes(http, key.url), retryOptions())
      keys.set(key.url, pending)
    }
    return pending
  }

  const parts = new Array<Uint8Array>(playlist.segments.length)
  let encryptedSegments = 0
  let done = 0
  await Promise.all(
    playlist.segments.map((segment, index) =>
      limit(async () => {
        const init: HttpInit = {}
        if (segment.byteRange) {
          const end = segment.byteRange.offset + segment.byteRange.length - 1
          init.headers = { Range: `bytes=${segment.byteRange.offset}-${end}` }
        }
        let bytes = await withRetry(() => fetchBytes(http, segment.url, init), retryOptions())
        if (segment.key) {
          const keyBytes = await getKey(segment.key)
          const iv = segment.key.iv ?? ivForSequence(segment.sequence)
          bytes = decryptAes128Cbc(bytes, keyBytes, iv)
          encryptedSegments++
        }
        parts[index] = bytes
        done++
        opts.onProgress?.(done, playlist.segments.length)
      }),
    ),
  )

  let initSection: Uint8Array = new Uint8Array(0)
  if (playlist.initSection) {
    const section = playlist.initSection
    initSection = await withRetry(() => fetchBytes(http, section.url), retryOptions())
    if (section.key) {
      if (!section.key.iv) throw new HlsError('Encrypted EXT-X-MAP requires an explicit IV')
      initSection = decryptAes128Cbc(initSection, await getKey(section.key), section.key.iv)
    }
  }

  return {
    data: concatBytes([initSection, ...parts]),
    segments: parts.length,
    encryptedSegments,
    levels,
    hasInitSection: Boolean(playlist.initSection),
  }
}
