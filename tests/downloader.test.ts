import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { chooseSource, isHlsSource } from '../src/download/streams.ts'
import {
  buildTags,
  type DownloadContext,
  downloadTrack,
  renderName,
  validateMedia,
} from '../src/downloader.ts'
import { extensionForCodec } from '../src/media/codec.ts'
import { type FfmpegPaths, type ProbeResult, probeAudio } from '../src/media/ffmpeg.ts'
import type { Track } from '../src/vk/types.ts'
import { MockHttp } from './helpers/http-mock.ts'

const ffmpegPath = process.env.FFMPEG ?? 'ffmpeg'
const hasFfmpeg = (() => {
  try {
    execFileSync(ffmpegPath, ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()
const ff: FfmpegPaths = { ffmpeg: ffmpegPath, ffprobe: process.env.FFPROBE ?? 'ffprobe' }

const track = (overrides: Partial<Track> = {}): Track => ({
  id: '1_10',
  ownerId: 1,
  audioId: 10,
  artist: 'Artist',
  title: 'Title',
  duration: 1,
  streams: [],
  mainArtists: [],
  ...overrides,
})

describe('chooseSource', () => {
  const full = track({
    url: 'https://x/main.mp3?siren=1',
    streams: [
      { type: 'aac', url: 'https://x/aac' },
      { type: 'aac_low', url: 'https://x/low' },
      { type: 'hls_range', url: 'https://x/range.m3u8' },
      { type: 'mp3', url: 'https://x/mp3', fallbackUrl: 'https://x/mp3b' },
      { type: 'flac', url: 'https://x/flac' },
    ],
  })

  it('follows the quality priority and falls back to the direct url', () => {
    expect(chooseSource(full, 'best')?.streamType).toBe('flac')
    expect(chooseSource(full, 'high')?.streamType).toBe('hls_range')
    expect(chooseSource(full, 'balanced')?.streamType).toBe('aac')
    expect(chooseSource(track({ url: 'https://x/u.mp3' }), 'best')).toEqual({
      kind: 'url',
      streamType: 'mp3',
      url: 'https://x/u.mp3',
    })
    expect(chooseSource(track(), 'best')).toBeUndefined()
    expect(chooseSource(full, 'best')?.fallbackUrl).toBeUndefined()
  })

  it('keeps fallback urls and detects HLS sources', () => {
    const only = track({ streams: [{ type: 'mp3', url: 'https://x/mp3', fallbackUrl: 'https://x/mp3b' }] })
    expect(chooseSource(only, 'best')).toEqual({
      kind: 'stream',
      streamType: 'mp3',
      url: 'https://x/mp3',
      fallbackUrl: 'https://x/mp3b',
    })
    expect(isHlsSource(chooseSource(full, 'high') ?? { kind: 'stream', streamType: 'mp3', url: '' })).toBe(
      true,
    )
    expect(isHlsSource({ kind: 'url', streamType: 'mp3', url: 'https://x/a.m3u8' })).toBe(true)
    expect(isHlsSource({ kind: 'url', streamType: 'mp3', url: 'https://x/a.mp3' })).toBe(false)
  })
})

describe('names, tags and validation', () => {
  it('renders templates and builds tags from VK data', () => {
    expect(renderName('{index} - {artist} - {title}', { artist: 'A', title: 'T', index: 3 })).toBe(
      '03 - A - T',
    )
    expect(renderName('{artist} - {title} ({year})', { artist: 'A', title: 'T' })).toBe('A - T')
    const tags = buildTags(
      track({
        genreId: 1,
        album: { id: 5, title: 'Al', ownerId: 2 },
        mainArtists: [{ id: '7', name: 'Main' }],
      }),
      { date: '2001', track: '3/10' },
    )
    expect(tags).toEqual({
      title: 'Title',
      artist: 'Main',
      album: 'Al',
      genre: 'Rock',
      date: '2001',
      track: '3/10',
      comment: 'vk-music-dumper',
    })
    expect(extensionForCodec('flac', 'mp4')).toBe('.flac')
    expect(extensionForCodec('aac', 'ts')).toBe('.m4a')
    expect(extensionForCodec(undefined, 'mp3')).toBe('.mp3')
  })

  it('flags truncated files, warns on approximate VK durations and passes close ones', () => {
    const probe = (duration: number): ProbeResult => ({ codec: 'aac', duration, tags: {} })
    expect(
      validateMedia({ probe: probe(10), size: 1000, expectedDuration: 100, minBytes: 16, tolerance: 3 }),
    ).toEqual({
      error: 'looks truncated: 10.0s while VK says 100s',
    })
    expect(
      validateMedia({ probe: probe(410.4), size: 1000, expectedDuration: 225, minBytes: 16, tolerance: 3 })
        .error,
    ).toBeUndefined()
    expect(
      validateMedia({ probe: probe(410.4), size: 1000, expectedDuration: 225, minBytes: 16, tolerance: 3 })
        .warning,
    ).toMatch(/differs/)
    expect(
      validateMedia({ probe: probe(3523), size: 1000, expectedDuration: 3519, minBytes: 16, tolerance: 3 }),
    ).toEqual({})
    expect(
      validateMedia({ probe: probe(1), size: 8, expectedDuration: 1, minBytes: 16, tolerance: 3 }).error,
    ).toMatch(/only 8 bytes/)
    expect(
      validateMedia({ probe: undefined, size: 100, expectedDuration: 1, minBytes: 16, tolerance: 3 }).error,
    ).toMatch(/ffprobe/)
  })
})

describe.skipIf(!hasFfmpeg)('downloadTrack with real ffmpeg', () => {
  let dir: string
  let mp3: Uint8Array
  let longMp3: Uint8Array
  let aac: Uint8Array
  let flacInMp4: Uint8Array
  let cover: Uint8Array

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vkmd-dl-'))
    execFileSync(ffmpegPath, [
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '128k',
      join(dir, 'a.mp3'),
    ])
    execFileSync(ffmpegPath, [
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-f',
      'adts',
      join(dir, 'a.aac'),
    ])
    execFileSync(ffmpegPath, [
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1',
      '-c:a',
      'flac',
      '-strict',
      'experimental',
      join(dir, 'a.mp4'),
    ])
    execFileSync(ffmpegPath, [
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=32x32',
      '-frames:v',
      '1',
      join(dir, 'c.jpg'),
    ])
    execFileSync(ffmpegPath, [
      '-y',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=10',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '64k',
      join(dir, 'long.mp3'),
    ])
    mp3 = new Uint8Array(readFileSync(join(dir, 'a.mp3')))
    aac = new Uint8Array(readFileSync(join(dir, 'a.aac')))
    flacInMp4 = new Uint8Array(readFileSync(join(dir, 'a.mp4')))
    longMp3 = new Uint8Array(readFileSync(join(dir, 'long.mp3')))
    cover = new Uint8Array(readFileSync(join(dir, 'c.jpg')))
  })

  const context = (
    http: MockHttp,
    outDir: string,
    overrides: Partial<DownloadContext> = {},
  ): DownloadContext => ({
    http,
    ffmpeg: ff,
    tmpDir: join(dir, 'tmp'),
    outDir,
    quality: 'best',
    segments: 4,
    retries: 1,
    coverSize: 'photo_600',
    template: '{artist} - {title}',
    minBytes: 1024,
    durationToleranceSec: 3,
    ...overrides,
  })

  it('downloads a direct mp3, tags it and embeds the cover', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'vkmd-out-'))
    const http = new MockHttp([
      { match: (url) => url.includes('main.mp3'), body: mp3 },
      { match: (url) => url.includes('cover.jpg'), body: cover, headers: { 'content-type': 'image/jpeg' } },
    ])
    const t = track({
      duration: 1,
      url: 'https://cdn/main.mp3?siren=1',
      genreId: 2,
      album: {
        id: 3,
        title: 'Album',
        ownerId: 1,
        thumb: { photo_34: 'https://img/small.jpg', photo_600: 'https://img/cover.jpg' },
      },
    })
    const outcome = await downloadTrack(t, context(http, outDir))
    expect(outcome).toMatchObject({
      status: 'done',
      file: 'Artist - Title.mp3',
      container: 'mp3',
      streamType: 'mp3',
    })
    if (outcome.status !== 'done') return
    const probe = await probeAudio(ff, join(outDir, outcome.file))
    expect(probe?.tags.title).toBe('Title')
    expect(probe?.tags.artist).toBe('Artist')
    expect(probe?.tags.genre).toBe('Pop')
    expect(probe?.tags.album).toBe('Album')
    expect(existsSync(join(outDir, outcome.file))).toBe(true)
  })

  it('remuxes an ADTS stream into .m4a without re-encoding', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'vkmd-out-'))
    const http = new MockHttp([{ match: (url) => url.includes('/aac'), body: aac }])
    const outcome = await downloadTrack(
      track({ duration: 1, streams: [{ type: 'aac', url: 'https://cdn/aac' }] }),
      context(http, outDir),
    )
    expect(outcome).toMatchObject({
      status: 'done',
      file: 'Artist - Title.m4a',
      container: 'aac',
      streamType: 'aac',
    })
  })

  it('writes FLAC delivered inside MP4 as a native .flac file', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'vkmd-out-'))
    const http = new MockHttp([{ match: (url) => url.includes('/flac'), body: flacInMp4 }])
    const outcome = await downloadTrack(
      track({ duration: 1, streams: [{ type: 'flac', url: 'https://cdn/flac' }] }),
      context(http, outDir),
    )
    expect(outcome).toMatchObject({ status: 'done', file: 'Artist - Title.flac', streamType: 'flac' })
    if (outcome.status !== 'done') return
    expect((await probeAudio(ff, join(outDir, outcome.file)))?.codec).toBe('flac')
  })

  it('tries the fallback url, then reports failures and unavailable tracks', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'vkmd-out-'))
    const http = new MockHttp([
      { match: (url) => url.includes('/bad.mp3'), body: 'nope', status: 404 },
      { match: (url) => url.includes('/good.mp3'), body: mp3 },
      { match: (url) => url.includes('/garbage'), body: 'this is not audio at all' },
    ])
    const fallback = await downloadTrack(
      track({
        duration: 1,
        streams: [{ type: 'mp3', url: 'https://cdn/bad.mp3', fallbackUrl: 'https://cdn/good.mp3' }],
      }),
      context(http, outDir),
    )
    expect(fallback).toMatchObject({ status: 'done', file: 'Artist - Title.mp3' })
    expect(http.callsTo('/bad.mp3')).toBe(1)
    const garbage = await downloadTrack(
      track({ duration: 1, url: 'https://cdn/garbage' }),
      context(http, outDir),
    )
    expect(garbage.status).toBe('failed')
    expect(await downloadTrack(track(), context(http, outDir))).toEqual({
      status: 'unavailable',
      reason: 'no stream url',
    })
    expect(await downloadTrack(track({ contentRestricted: true }), context(http, outDir))).toEqual({
      status: 'unavailable',
      reason: 'content restricted by VK',
    })
  })

  it('rejects truncated output and keeps warnings for approximate VK durations', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'vkmd-out-'))
    const http = new MockHttp([
      { match: (url) => url.includes('/short.mp3'), body: mp3 },
      { match: (url) => url.includes('/long.mp3'), body: longMp3 },
    ])
    const truncated = await downloadTrack(
      track({ duration: 100, url: 'https://cdn/short.mp3' }),
      context(http, outDir),
    )
    expect(truncated).toMatchObject({ status: 'failed', error: expect.stringMatching(/truncated/) })
    const warned = await downloadTrack(
      track({ duration: 15, url: 'https://cdn/long.mp3' }),
      context(http, outDir),
    )
    expect(warned).toMatchObject({ status: 'done', warning: expect.stringMatching(/differs/) })
    const fine = await downloadTrack(
      track({ duration: 10.2, url: 'https://cdn/long.mp3' }),
      context(http, outDir),
    )
    expect(fine).toMatchObject({ status: 'done', warning: undefined })
  })
})
