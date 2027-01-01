import { createHash } from 'node:crypto'
import { rename, rm, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { downloadHls } from './download/hls.ts'
import {
  type ChosenSource,
  chooseSource,
  isHlsSource,
  type Quality,
  sourceCandidates,
} from './download/streams.ts'
import { type Container, detectContainer, extensionForCodec, ffmpegInputFormat } from './media/codec.ts'
import { type AudioTags, type FfmpegPaths, type ProbeResult, probeAudio, remuxAudio } from './media/ffmpeg.ts'
import { ensureDir, sanitizeFilename, toHex, uniqueFileName, writeFileAtomic } from './util/fs.ts'
import { fetchBytes, type HttpFetcher, withRetryFallback } from './util/http.ts'
import { withRetry } from './util/retry.ts'
import { pickCoverUrl, primaryArtist } from './vk/mapper.ts'
import type { Track } from './vk/types.ts'

const GENRES: Record<number, string> = {
  1: 'Rock',
  2: 'Pop',
  3: 'Rap & Hip-Hop',
  4: 'Easy Listening',
  5: 'Dance & House',
  6: 'Instrumental',
  7: 'Metal',
  8: 'Dubstep',
  13: 'Chanson',
  14: 'Ethnic',
  15: 'Acoustic & Vocal',
  16: 'Reggae',
  17: 'Classical',
  18: 'Indie Pop',
  19: 'Speech',
  21: 'Other',
  22: 'Hardcore',
  23: 'Punk',
  24: 'Techno & Hardstyle',
  25: 'Soundtrack',
  101: 'Blues',
  102: 'Pop Punk',
  103: 'Post Rock',
  104: 'Classic Rock',
  105: 'Psychedelic',
  106: 'Alternative',
}

export const DEFAULT_TEMPLATE = '{artist} - {title}'

export interface NameVars {
  artist: string
  title: string
  album?: string
  year?: string
  index?: number
}

export function renderName(template: string, vars: NameVars): string {
  return template
    .replaceAll('{artist}', vars.artist)
    .replaceAll('{title}', vars.title)
    .replaceAll('{album}', vars.album ?? '')
    .replaceAll('{year}', vars.year ?? '')
    .replaceAll('{index}', vars.index === undefined ? '' : String(vars.index).padStart(2, '0'))
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export function trackNameVars(track: Track): NameVars {
  return { artist: primaryArtist(track), title: track.title, album: track.album?.title }
}

export function buildTags(track: Track, extra: Partial<AudioTags> = {}): AudioTags {
  const artists = track.mainArtists.map((artist) => artist.name)
  const tags: AudioTags = {
    title: track.title,
    artist: primaryArtist(track),
    album: extra.album ?? track.album?.title,
    albumArtist: artists.length > 1 ? artists.join(', ') : undefined,
    genre: extra.genre ?? (track.genreId !== undefined ? GENRES[track.genreId] : undefined),
    date: extra.date,
    track: extra.track,
    comment: 'vk-music-dumper',
  }
  for (const key of Object.keys(tags) as Array<keyof AudioTags>) if (!tags[key]) delete tags[key]
  return tags
}

export interface DownloadContext {
  http: HttpFetcher
  ffmpeg: FfmpegPaths
  tmpDir: string
  outDir: string
  quality: Quality
  segments: number
  retries: number
  coverSize: string
  template: string
  minBytes: number
  durationToleranceSec: number
  signal?: AbortSignal
}

export interface DownloadOptions {
  existingFile?: string
  tags?: Partial<AudioTags>
  coverFallback?: string
}

export type DownloadOutcome =
  | {
      status: 'done'
      file: string
      bytes: number
      checksum: string
      container: Container
      bitrate?: number
      duration?: number
      warning?: string
      streamType: ChosenSource['streamType']
      overwritten: boolean
    }
  | { status: 'unavailable'; reason: string }
  | { status: 'failed'; error: string }

export async function downloadTrack(
  track: Track,
  ctx: DownloadContext,
  opts: DownloadOptions = {},
): Promise<DownloadOutcome> {
  const source = chooseSource(track, ctx.quality)
  if (!source)
    return {
      status: 'unavailable',
      reason: track.contentRestricted ? 'content restricted by VK' : 'no stream url',
    }
  ensureDir(ctx.tmpDir)
  ensureDir(ctx.outDir)
  const scratch: string[] = [join(ctx.tmpDir, `${track.id}.raw`)]
  try {
    const data = await fetchAudio(source, ctx)
    const container = detectContainer(data.subarray(0, 400))
    if (container === 'unknown')
      return { status: 'failed', error: `unrecognised audio container (head ${toHex(data.subarray(0, 8))})` }
    const rawPath = scratch[0] ?? join(ctx.tmpDir, `${track.id}.raw`)
    await writeFileAtomic(rawPath, data)
    const rawProbe = await probeAudio(ctx.ffmpeg, rawPath, { signal: ctx.signal })
    const extension = extensionForCodec(rawProbe?.codec, container)

    const coverPath = await fetchCover(track, ctx, scratch, opts.coverFallback)
    const fileName =
      opts.existingFile ??
      uniqueFileName(
        ctx.outDir,
        sanitizeFilename(renderName(ctx.template, trackNameVars(track))),
        extension,
        { tag: track.id },
      )
    const outputPath = join(ctx.outDir, fileName)
    const scratchOutput = join(ctx.tmpDir, `${track.id}.out${extension}`)
    scratch.push(scratchOutput)
    const remuxOptions = {
      inputFormat: ffmpegInputFormat(container),
      coverPath,
      tags: { ...buildTags(track), ...stripUndefined(opts.tags) },
    }
    try {
      await remuxAudio(ctx.ffmpeg, rawPath, scratchOutput, remuxOptions)
    } catch (error) {
      if (!coverPath) throw error
      await remuxAudio(ctx.ffmpeg, rawPath, scratchOutput, { ...remuxOptions, coverPath: undefined })
    }
    const probe = await probeAudio(ctx.ffmpeg, scratchOutput, { signal: ctx.signal })
    const size = (await stat(scratchOutput)).size
    const verdict = validateMedia({
      probe,
      size,
      expectedDuration: track.duration,
      minBytes: ctx.minBytes,
      tolerance: ctx.durationToleranceSec,
    })
    if (verdict.error) return { status: 'failed', error: verdict.error }
    const checksum = createHash('sha1').update(data).digest('hex')
    await rename(scratchOutput, outputPath)
    return {
      status: 'done',
      file: relative(ctx.outDir, outputPath) || outputPath,
      bytes: size,
      checksum,
      container,
      bitrate: probe?.bitrate,
      duration: probe?.duration,
      warning: verdict.warning,
      streamType: source.streamType,
      overwritten: Boolean(opts.existingFile),
    }
  } catch (error) {
    return { status: 'failed', error: error instanceof Error ? error.message : String(error) }
  } finally {
    await Promise.all(scratch.map((path) => rm(path, { force: true })))
  }
}

export function validateMedia(input: {
  probe: ProbeResult | undefined
  size: number
  expectedDuration: number
  minBytes: number
  tolerance: number
}): { error?: string; warning?: string } {
  if (input.size < input.minBytes) return { error: `file is only ${input.size} bytes` }
  if (!input.probe) return { error: 'ffprobe could not read the file' }
  if (!input.probe.codec) return { error: 'no audio stream found' }
  if (!input.probe.duration || !Number.isFinite(input.probe.duration)) return { error: 'unknown duration' }
  const actual = input.probe.duration
  if (input.expectedDuration > 0) {
    const diff = Math.abs(actual - input.expectedDuration)
    const allowed = Math.max(input.tolerance, input.expectedDuration * 0.02)
    if (actual < input.expectedDuration * 0.5)
      return { error: `looks truncated: ${actual.toFixed(1)}s while VK says ${input.expectedDuration}s` }
    if (diff > allowed)
      return {
        warning: `duration ${actual.toFixed(1)}s differs from VK's ${input.expectedDuration}s (VK metadata is often approximate)`,
      }
  }
  return {}
}

async function fetchAudio(source: ChosenSource, ctx: DownloadContext): Promise<Uint8Array> {
  if (isHlsSource(source)) {
    return withRetryFallback(sourceCandidates(source), (url) =>
      withRetry(
        () =>
          downloadHls(ctx.http, url, {
            concurrency: ctx.segments,
            retries: ctx.retries,
            signal: ctx.signal,
          }).then((r) => r.data),
        {
          attempts: ctx.retries,
          signal: ctx.signal,
        },
      ),
    )
  }
  return withRetryFallback(sourceCandidates(source), (url) =>
    withRetry(
      async () => {
        const res = await ctx.http.fetch(url)
        const bytes = await res.bytes()
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return bytes
      },
      { attempts: ctx.retries, signal: ctx.signal },
    ),
  )
}

async function fetchCover(
  track: Track,
  ctx: DownloadContext,
  scratch: string[],
  fallback: string | undefined,
): Promise<string | undefined> {
  const url = pickCoverUrl(track.album?.thumb, ctx.coverSize) ?? fallback
  if (!url) return undefined
  try {
    const bytes = await fetchBytes(ctx.http, url)
    const path = join(ctx.tmpDir, `${track.id}.cover`)
    await writeFileAtomic(path, bytes)
    scratch.push(path)
    return path
  } catch {
    return undefined
  }
}

function stripUndefined<T extends object>(value: T | undefined): Partial<T> {
  if (!value) return {}
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>
}
