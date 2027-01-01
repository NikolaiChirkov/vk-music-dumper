import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Catalog } from '../src/catalog.ts'
import { type Paths, resolvePaths } from '../src/config.ts'
import type { DownloadOutcome, downloadTrack } from '../src/downloader.ts'
import type { ListResult } from '../src/list.ts'
import { StateStore } from '../src/state.ts'
import { orderedTracks, type SyncOptions, sync } from '../src/sync.ts'
import { createLogger } from '../src/util/log.ts'
import type { Track } from '../src/vk/types.ts'
import type { VkWebClient } from '../src/vk/web-client.ts'
import { MockHttp } from './helpers/http-mock.ts'

const track = (audioId: number, title: string, extra: Partial<Track> = {}): Track => ({
  id: `1_${audioId}`,
  ownerId: 1,
  audioId,
  artist: 'Artist',
  title,
  duration: 100,
  streams: [],
  mainArtists: [],
  url: `https://cdn/${audioId}.mp3`,
  ...extra,
})

function fixtureCatalog(): Catalog {
  const a = track(1, 'Alpha')
  const b = track(2, 'Beta', { album: { id: 9, title: 'Album', ownerId: 1 } })
  const c = track(3, 'Gamma')
  const d = track(4, 'Delta', { url: undefined, contentRestricted: true })
  const e = track(5, 'Epsilon')
  return {
    version: 1,
    generatedAt: 'now',
    owner: { id: 1 },
    sources: [
      {
        kind: 'my-music',
        id: 'audios1',
        title: 'Моя музыка',
        reportedCount: 6,
        trackIds: ['1_1', '1_2', '1_3', '1_4', '1_5'],
      },
      {
        kind: 'playlist',
        id: '1_77',
        title: 'Mix/Tape',
        reportedCount: 2,
        trackIds: ['1_2', '1_5'],
        playlist: { type: 1, year: 1994, genres: ['Rock'], mainArtists: [] },
      },
    ],
    tracks: Object.fromEntries([a, b, c, d, e].map((t) => [t.id, t])),
  }
}

function harness(extra: Partial<SyncOptions> = {}): {
  paths: Paths
  calls: string[]
  run: (o?: Partial<SyncOptions>) => ReturnType<typeof sync>
} {
  const outDir = mkdtempSync(join(tmpdir(), 'vkmd-sync-'))
  const paths = resolvePaths({ outDir, configDir: join(outDir, 'cfg') })
  const calls: string[] = []
  const downloadTrackStub = async (t: Track): Promise<DownloadOutcome> => {
    calls.push(t.id)
    if (t.id === '1_3') return { status: 'failed', error: 'boom' }
    if (t.id === '1_4') return { status: 'unavailable', reason: 'content restricted by VK' }
    const file = `${t.title} [${t.id}].m4a`
    writeFileSync(join(outDir, file), `audio:${t.id}`)
    return {
      status: 'done',
      file,
      bytes: 1000,
      checksum: 'abc',
      container: 'mp4',
      streamType: 'hls_range',
      overwritten: false,
    }
  }
  const buildCatalogStub = async (
    _client: unknown,
    opts: { onProgress?: (message: string) => void },
  ): Promise<ListResult> => {
    opts.onProgress?.('Listing «Моя музыка»…')
    return {
      catalog: fixtureCatalog(),
      playlists: [],
      stats: {
        myMusic: { listed: 5, reported: 6 },
        playlists: { listed: 1, reported: 1, tracksListed: 2, tracksReported: 2 },
      },
    }
  }
  const base: SyncOptions = {
    paths,
    client: { call: async () => [] } as unknown as VkWebClient,
    userId: 1,
    logger: createLogger({ stream: { write: () => {} } }),
    http: new MockHttp([]),
    ffmpeg: { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
    refreshLinks: false,
    deps: { downloadTrack: downloadTrackStub as typeof downloadTrack, buildCatalog: buildCatalogStub },
    ...extra,
  }
  return { paths, calls, run: (o = {}) => sync({ ...base, ...o, deps: { ...base.deps, ...(o.deps ?? {}) } }) }
}

describe('orderedTracks', () => {
  it('yields each track once, in source order', () => {
    expect(orderedTracks(fixtureCatalog()).map((t) => t.id)).toEqual(['1_1', '1_2', '1_3', '1_4', '1_5'])
  })
})

describe('sync', () => {
  it('downloads pending tracks, records state, lays out playlists and writes the report', async () => {
    const { paths, calls, run } = harness()
    const events: Array<{ completed: number; total: number }> = []
    const statuses: string[] = []
    const report = await run({
      onProgress: (p) => events.push({ completed: p.completed, total: p.total }),
      onStatus: (m) => statuses.push(m),
    })
    expect(events).toHaveLength(6)
    expect(events[0]).toEqual({ completed: 0, total: 5 })
    expect(events.at(-1)).toEqual({ completed: 5, total: 5 })
    expect(statuses.join(' | ')).toContain('Listing')
    expect(calls).toEqual(['1_1', '1_2', '1_3', '1_4', '1_5'])
    expect(report).toMatchObject({ downloaded: 3, failed: 1, unavailable: 1, skipped: 0, playlistFolders: 1 })
    expect(report.errors.map((e) => e.id)).toEqual(['1_3', '1_4'])
    const state = new StateStore(paths.stateFile)
    expect(state.get('1_1')).toMatchObject({
      status: 'done',
      file: 'Alpha [1_1].m4a',
      bytes: 1000,
      streamType: 'hls_range',
    })
    expect(state.get('1_3')).toMatchObject({ status: 'failed', lastError: 'boom', attempts: 1 })
    expect(state.get('1_4')).toMatchObject({ status: 'unavailable', lastError: 'content restricted by VK' })
    expect(existsSync(paths.catalogFile)).toBe(true)
    const reportText = readFileSync(paths.reportFile, 'utf8')
    expect(reportText).toContain('| Downloaded | 3 (0 MB) |')
    expect(reportText).toContain('## Failed (1)')
    expect(reportText).toContain('Artist — Gamma (1_3)')
    expect(reportText).toContain('| boom |')
    expect(reportText).toContain('## Unavailable (no stream from VK) (1)')
    expect(reportText).toContain('album · Mix/Tape')
    expect(reportText).toContain('| 2 / 2 | 2 | 0 | 0 | 0 |')

    const folder = join(paths.outDir, 'playlists', '01 Mix Tape')
    expect(existsSync(join(folder, '01 - Artist - Beta.m4a'))).toBe(true)
    expect(existsSync(join(folder, '02 - Artist - Epsilon.m4a'))).toBe(true)
    expect(existsSync(join(folder, 'playlist.m3u8'))).toBe(true)
    expect(statSync(join(folder, '01 - Artist - Beta.m4a')).ino).toBe(
      statSync(join(paths.outDir, 'Beta [1_2].m4a')).ino,
    )
    expect(readFileSync(join(folder, 'playlist.m3u8'), 'utf8')).toBe(
      '#EXTM3U\n#EXTINF:100,Artist — Beta\n01 - Artist - Beta.m4a\n#EXTINF:100,Artist — Epsilon\n02 - Artist - Epsilon.m4a\n',
    )
  })

  it('skips tracks already done, retries failures only when asked, and honours max', async () => {
    const { paths, calls, run } = harness()
    await run()
    calls.length = 0
    const second = await run()
    expect(calls).toEqual(['1_3'])
    expect(second).toMatchObject({ downloaded: 0, failed: 1, skipped: 4 })
    const failedOnly = await run({ onlyFailed: true })
    expect(failedOnly.errors.map((e) => e.id)).toEqual(['1_3'])
    const alsoUnavailable = await run({ onlyFailed: true, includeUnavailable: true })
    expect(alsoUnavailable.errors.map((e) => e.id).sort()).toEqual(['1_3', '1_4'])
    expect(new StateStore(paths.stateFile).get('1_3')?.attempts).toBe(4)
    calls.length = 0
    const limited = await harness({ max: 1 })
    await limited.run()
    expect(limited.calls).toEqual(['1_1'])
    expect(existsSync(join(paths.outDir, 'Epsilon [1_5].m4a'))).toBe(true)
  })

  it('refreshes stream links through audio.getById before downloading', async () => {
    const seen: string[] = []
    const client = {
      call: async (method: string, params: Record<string, string>) => {
        seen.push(`${method} ${params.audios}`)
        return [
          {
            id: 1,
            owner_id: 1,
            artist: 'Artist',
            title: 'Alpha',
            duration: 100,
            url: 'https://cdn/fresh.mp3',
            audio_streams: [{ type: 'flac', url: 'https://cdn/f.flac' }],
          },
        ]
      },
    } as unknown as VkWebClient
    const { run } = harness({ refreshLinks: undefined, max: 1 })
    await run({
      client,
      refreshLinks: true,
      deps: {
        downloadTrack: (async (t: Track) => {
          expect(t.url).toBe('https://cdn/fresh.mp3')
          expect(t.streams[0]?.type).toBe('flac')
          return { status: 'unavailable', reason: 'stub' }
        }) as typeof downloadTrack,
      },
    })
    expect(seen).toEqual(['audio.getById 1_1'])
  })
})
