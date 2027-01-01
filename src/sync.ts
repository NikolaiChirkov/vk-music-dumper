import { copyFile, link, rm, unlink, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import pLimit from 'p-limit'
import { type Catalog, CatalogStore } from './catalog.ts'
import type { Paths } from './config.ts'
import type { Quality } from './download/streams.ts'
import { type DownloadOutcome, downloadTrack, renderName, trackNameVars } from './downloader.ts'
import { buildCatalog, type ListResult, type SourceSelection } from './list.ts'
import { type FfmpegPaths, resolveFfmpeg } from './media/ffmpeg.ts'
import { renderReport } from './report.ts'
import { StateStore, type TrackState, type TrackStatus } from './state.ts'
import { ensureDir, sanitizeFilename, uniqueFileName } from './util/fs.ts'
import { createHttp, type HttpFetcher } from './util/http.ts'
import type { Logger } from './util/log.ts'
import { toTrack } from './vk/mapper.ts'
import type { RawAudio, Track } from './vk/types.ts'
import type { VkWebClient } from './vk/web-client.ts'

export interface SyncOptions {
  paths: Paths
  client: VkWebClient
  userId: number
  quality?: Quality
  concurrency?: number
  segments?: number
  limit?: number
  sources?: SourceSelection
  skipList?: boolean
  overwrite?: boolean
  onlyFailed?: boolean
  includeUnavailable?: boolean
  max?: number
  refreshLinks?: boolean
  http?: HttpFetcher
  ffmpeg?: FfmpegPaths
  logger: Logger
  onProgress?: (progress: SyncProgress) => void
  onStatus?: (message: string) => void
  signal?: AbortSignal
  deps?: { downloadTrack?: typeof downloadTrack; buildCatalog?: typeof buildCatalog }
}

export interface SyncProgress {
  completed: number
  total: number
  downloaded: number
  failed: number
  unavailable: number
  bytes: number
  lastTitle?: string
  lastStatus?: 'done' | 'failed' | 'unavailable'
  startedAt: number
}

export interface SyncReport {
  catalog: Catalog
  summary: Record<TrackStatus, number>
  downloaded: number
  skipped: number
  failed: number
  unavailable: number
  bytes: number
  errors: Array<{ id: string; title: string; error: string }>
  durationMs: number
  playlistFolders: number
  listed: ListResult['stats'] | undefined
}

const LINK_BATCH = 40

export function orderedTracks(catalog: Catalog): Track[] {
  const seen = new Set<string>()
  const out: Track[] = []
  for (const source of catalog.sources) {
    for (const id of source.trackIds) {
      const track = catalog.tracks[id]
      if (track && !seen.has(id)) {
        seen.add(id)
        out.push(track)
      }
    }
  }
  return out
}

export async function refreshLinks(
  client: VkWebClient,
  tracks: Track[],
  logger: Logger,
  signal?: AbortSignal,
): Promise<Map<string, Track>> {
  const fresh = new Map<string, Track>()
  for (let i = 0; i < tracks.length; i += LINK_BATCH) {
    if (signal?.aborted) break
    const batch = tracks.slice(i, i + LINK_BATCH)
    try {
      const raw = await client.call<RawAudio[]>('audio.getById', {
        audios: batch.map((track) => track.id).join(','),
      })
      for (const item of Array.isArray(raw) ? raw : []) {
        const track = toTrack(item)
        if (track) fresh.set(track.id, track)
      }
    } catch (error) {
      logger.warn(
        `link refresh failed for batch ${i / LINK_BATCH}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return fresh
}

export async function sync(opts: SyncOptions): Promise<SyncReport> {
  const started = Date.now()
  const logger = opts.logger
  const ffmpeg = opts.ffmpeg ?? (await resolveFfmpeg())
  const http = opts.http ?? createHttp()
  const catalogStore = new CatalogStore(opts.paths.catalogFile)
  const state = new StateStore(opts.paths.stateFile)
  const quality = opts.quality ?? 'best'

  let catalog: Catalog
  let listed: ListResult['stats'] | undefined
  if (opts.skipList) {
    const existing = catalogStore.load()
    if (!existing) throw new Error('No catalog yet: run without --skip-list first')
    catalog = existing
  } else {
    const result = await (opts.deps?.buildCatalog ?? buildCatalog)(opts.client, {
      ownerId: opts.userId,
      sources: opts.sources,
      limit: opts.limit,
      existing: catalogStore.load(),
      onProgress: (message) => {
        opts.onStatus?.(message)
        logger.info(message)
      },
    })
    catalog = result.catalog
    listed = result.stats
    catalogStore.save(catalog)
  }

  let tracks = orderedTracks(catalog).filter((track) => {
    const current = state.get(track.id)
    if (opts.onlyFailed) {
      if (current?.status === 'failed') return true
      return Boolean(opts.includeUnavailable && current?.status === 'unavailable')
    }
    if (current?.status === 'done' && !opts.overwrite) return false
    if (current?.status === 'unavailable' && !track.url && track.streams.length === 0) return false
    return true
  })
  if (opts.max !== undefined) tracks = tracks.slice(0, Math.max(0, opts.max))
  logger.info(
    `Catalog: ${Object.keys(catalog.tracks).length} tracks; to download: ${tracks.length} (quality: ${quality})`,
  )

  const merged =
    opts.refreshLinks === false
      ? new Map<string, Track>()
      : await refreshLinks(opts.client, tracks, logger, opts.signal)
  const targets = tracks.map((track) => {
    const fresh = merged.get(track.id)
    return fresh
      ? {
          ...track,
          url: fresh.url ?? track.url,
          streams: fresh.streams.length > 0 ? fresh.streams : track.streams,
        }
      : track
  })

  ensureDir(opts.paths.tmpDir)
  const limit = pLimit(Math.max(1, opts.concurrency ?? 3))
  const report: SyncReport = {
    catalog,
    summary: { done: 0, failed: 0, unavailable: 0 },
    downloaded: 0,
    skipped: Object.keys(catalog.tracks).length - tracks.length,
    failed: 0,
    unavailable: 0,
    bytes: 0,
    errors: [],
    durationMs: 0,
    playlistFolders: 0,
    listed,
  }
  const contexts = buildContexts(catalog)
  const startedAt = Date.now()
  const progress = (): SyncProgress => ({
    completed: report.downloaded + report.failed + report.unavailable,
    total: targets.length,
    downloaded: report.downloaded,
    failed: report.failed,
    unavailable: report.unavailable,
    bytes: report.bytes,
    startedAt,
  })
  opts.onProgress?.(progress())
  let completed = 0
  await Promise.all(
    targets.map((track) =>
      limit(async () => {
        if (opts.signal?.aborted) return
        const context = contexts.get(track.id)
        const previous = state.get(track.id)
        const outcome = await (opts.deps?.downloadTrack ?? downloadTrack)(
          track,
          {
            http,
            ffmpeg,
            tmpDir: opts.paths.tmpDir,
            outDir: opts.paths.outDir,
            quality,
            segments: opts.segments ?? 8,
            retries: 3,
            coverSize: 'photo_600',
            template: '{artist} - {title}',
            minBytes: 16_384,
            durationToleranceSec: 3,
            signal: opts.signal,
          },
          {
            existingFile: opts.overwrite ? previous?.file : undefined,
            coverFallback: context?.cover,
            tags: context?.tags,
          },
        )
        completed++
        applyOutcome(state, track, outcome, report, logger)
        opts.onProgress?.({ ...progress(), lastTitle: track.title, lastStatus: outcome.status })
        if (completed % 10 === 0) state.save()
      }),
    ),
  )

  report.playlistFolders = await layoutPlaylists(catalog, state, opts.paths, logger)
  report.summary = state.summary()
  report.durationMs = Date.now() - started
  state.save()
  await writeFile(
    opts.paths.reportFile,
    renderReport({ generatedAt: new Date().toISOString(), catalog, state: state.all() }),
  )
  await rm(opts.paths.tmpDir, { recursive: true, force: true })
  return report
}

function applyOutcome(
  state: StateStore,
  track: Track,
  outcome: DownloadOutcome,
  report: SyncReport,
  logger: Logger,
): void {
  const label = `${track.mainArtists[0]?.name ?? track.artist} — ${track.title}`
  if (outcome.status === 'done') {
    state.update(track.id, {
      status: 'done',
      file: outcome.file,
      bytes: outcome.bytes,
      checksum: outcome.checksum,
      container: outcome.container,
      bitrate: outcome.bitrate,
      streamType: outcome.streamType,
      warning: outcome.warning,
      lastError: undefined,
      attempts: 0,
    })
    report.downloaded++
    report.bytes += outcome.bytes
    logger.info(
      `✓ ${label} [${outcome.streamType}${outcome.bitrate ? ` ${Math.round(outcome.bitrate / 1000)}k` : ''}]${outcome.warning ? ` (${outcome.warning})` : ''}`,
    )
    return
  }
  if (outcome.status === 'unavailable') {
    state.update(track.id, { status: 'unavailable', lastError: outcome.reason })
    report.unavailable++
    report.errors.push({ id: track.id, title: label, error: outcome.reason })
    logger.warn(`– ${label}: ${outcome.reason}`)
    return
  }
  const previous = state.get(track.id)
  state.update(track.id, {
    status: 'failed',
    lastError: outcome.error,
    attempts: (previous?.attempts ?? 0) + 1,
  })
  report.failed++
  report.errors.push({ id: track.id, title: label, error: outcome.error })
  logger.error(`✗ ${label}: ${outcome.error}`)
}

interface TrackContext {
  cover?: string
  tags?: { album?: string; date?: string; track?: string; genre?: string }
}

function buildContexts(catalog: Catalog): Map<string, TrackContext> {
  const contexts = new Map<string, TrackContext>()
  for (const source of catalog.sources) {
    if (source.kind !== 'playlist' || !source.playlist) continue
    const meta = source.playlist
    source.trackIds.forEach((id, index) => {
      if (contexts.has(id)) return
      const track = catalog.tracks[id]
      contexts.set(id, {
        cover: track?.album?.thumb ? undefined : meta.cover,
        tags: {
          album: track?.album?.title ?? source.title,
          date: track?.album?.title ? undefined : meta.year ? String(meta.year) : undefined,
          track: track?.album?.title ? undefined : `${index + 1}/${source.trackIds.length}`,
          genre:
            track?.genreId !== undefined || meta.genres.length === 0 ? undefined : meta.genres.join(', '),
        },
      })
    })
  }
  return contexts
}

export async function layoutPlaylists(
  catalog: Catalog,
  state: StateStore,
  paths: Paths,
  logger: Logger,
): Promise<number> {
  const playlists = catalog.sources.filter((source) => source.kind === 'playlist')
  if (playlists.length === 0) return 0
  const root = join(paths.outDir, 'playlists')
  ensureDir(root)
  let folders = 0
  for (const [position, source] of playlists.entries()) {
    const done = source.trackIds
      .map((id) => ({ id, entry: state.get(id), track: catalog.tracks[id] }))
      .filter(
        (item): item is { id: string; entry: TrackState & { file: string }; track: Track } =>
          item.entry?.status === 'done' && typeof item.entry.file === 'string' && Boolean(item.track),
      )
    if (done.length === 0) continue
    const folderName = sanitizeFilename(`${String(position + 1).padStart(2, '0')} ${source.title}`)
    const folder = join(root, folderName)
    ensureDir(folder)
    const lines = ['#EXTM3U']
    for (const [index, item] of done.entries()) {
      const extension = `.${item.entry.file.split('.').pop() ?? 'm4a'}`
      const name = renderName('{index} - {artist} - {title}', {
        ...trackNameVars(item.track),
        index: index + 1,
      })
      const target = uniqueFileName(folder, sanitizeFilename(name), extension, { tag: item.id })
      await placeFile(join(paths.outDir, item.entry.file), join(folder, target))
      lines.push(`#EXTINF:${item.track.duration},${item.track.artist} — ${item.track.title}`)
      lines.push(target)
    }
    await writeFile(join(folder, 'playlist.m3u8'), `${lines.join('\n')}\n`)
    folders++
  }
  logger.info(`Playlists laid out: ${folders} folder(s) under ${relative(paths.outDir, root)}`)
  return folders
}

async function placeFile(from: string, to: string): Promise<void> {
  try {
    await unlink(to)
  } catch {
    // target did not exist
  }
  try {
    await link(from, to)
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === 'EXDEV' ||
      (error as NodeJS.ErrnoException).code === 'EPERM'
    ) {
      await copyFile(from, to)
      return
    }
    throw error
  }
}
