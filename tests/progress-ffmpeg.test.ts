import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FfmpegUnavailableError, findFfmpeg, resolveFfmpeg } from '../src/media/ffmpeg.ts'
import {
  createBarView,
  createLogView,
  formatBytes,
  formatDurationShort,
  progressTokens,
  supportsBar,
} from '../src/progress.ts'
import type { SyncProgress } from '../src/sync.ts'
import { createLogger } from '../src/util/log.ts'

const progress = (overrides: Partial<SyncProgress> = {}): SyncProgress => ({
  completed: 10,
  total: 40,
  downloaded: 9,
  failed: 1,
  unavailable: 0,
  bytes: 90 * 1024 * 1024,
  startedAt: 1_000_000,
  ...overrides,
})

describe('progress tokens', () => {
  it('computes percentage, size, speed and ETA from elapsed time', () => {
    const tokens = progressTokens(progress({ lastTitle: 'Some  Track Title' }), 1_000_000 + 20_000)
    expect(tokens).toMatchObject({
      pct: 25,
      completed: 10,
      total: 40,
      downloaded: 9,
      failed: 1,
      unavailable: 0,
      size: '90.0 MB',
      speed: '4.5 MB/s',
      eta: '1m00s',
      title: 'Some Track Title',
    })
    expect(progressTokens(progress({ total: 0 })).total).toBe('?')
    expect(progressTokens(progress({ completed: 0 }), 1_000_000 + 1000).eta).toBe('–')
  })

  it('truncates long titles and formats durations and byte sizes', () => {
    expect(progressTokens(progress({ lastTitle: 'x'.repeat(80) })).title).toHaveLength(44)
    expect(formatDurationShort(3720)).toBe('1h02m')
    expect(formatDurationShort(65)).toBe('1m05s')
    expect(formatDurationShort(42)).toBe('42s')
    expect(formatDurationShort(Number.POSITIVE_INFINITY)).toBe('–')
    expect(formatBytes(1.5 * 1024 ** 3)).toBe('1.50 GB')
    expect(formatBytes(2048)).toBe('2 KB')
    expect(formatBytes(10)).toBe('10 B')
  })
})

describe('progress views', () => {
  it('enables the bar only for TTY stderr without VKMD_NO_BAR', () => {
    const tty = { isTTY: true } as NodeJS.WriteStream
    const pipe = { isTTY: false } as NodeJS.WriteStream
    expect(supportsBar(tty, {})).toBe(true)
    expect(supportsBar(pipe, {})).toBe(false)
    expect(supportsBar(tty, { VKMD_NO_BAR: '1' })).toBe(false)
    expect(supportsBar(tty, { TERM: 'dumb' })).toBe(false)
  })

  it('renders status and progress lines onto the bar stream', async () => {
    const chunks: string[] = []
    const stream = {
      isTTY: true,
      columns: 120,
      write: (chunk: string) => {
        chunks.push(String(chunk))
        return true
      },
    } as unknown as NodeJS.WriteStream
    const view = createBarView(stream)
    view.status('Listing «Моя музыка»…')
    await new Promise((resolve) => setTimeout(resolve, 80))
    view.update(progress({ lastTitle: 'Alpha', startedAt: Date.now() - 20_000 }))
    await new Promise((resolve) => setTimeout(resolve, 80))
    view.update(progress({ completed: 40, downloaded: 39, lastTitle: 'Omega' }))
    await new Promise((resolve) => setTimeout(resolve, 80))
    view.stop()
    const out = chunks.join('')
    expect(out).toContain('Listing «Моя музыка»…')
    expect(out).toContain('10/40')
    expect(out).toContain('Alpha')
    expect(out).toContain('40/40')
    expect(out).toContain('Omega')
  })

  it('log view forwards status messages and ignores progress', () => {
    const seen: string[] = []
    const view = createLogView((message) => seen.push(message))
    view.status('hello')
    view.update(progress())
    view.stop()
    expect(seen).toEqual(['hello'])
  })
})

describe('logger console switch', () => {
  it('writes to the file only when console is disabled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vkmd-log-'))
    const file = join(dir, 'run.log')
    const lines: string[] = []
    const logger = createLogger({
      console: false,
      filePath: file,
      stream: { write: (chunk: string) => lines.push(chunk) },
    })
    logger.info('only to file')
    expect(lines).toEqual([])
    expect(readFileSync(file, 'utf8')).toContain('only to file')
  })
})

describe('resolveFfmpeg', () => {
  it.skipIf(!hasSystemFfmpeg())('prefers a working system ffmpeg', async () => {
    const system = await resolveFfmpeg({ ...process.env, FFMPEG: 'ffmpeg', FFPROBE: 'ffprobe' })
    expect(system).toEqual({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' })
  })

  it.skipIf(!hasBundledFfmpeg())(
    'falls back to the bundled static builds when the system has none',
    async () => {
      const paths = await resolveFfmpeg({ PATH: '/nonexistent' })
      expect(paths.ffmpeg).toContain('ffmpeg-static')
      expect(paths.ffprobe).toContain('ffprobe-static')
      expect(spawnSync(paths.ffmpeg, ['-version']).status).toBe(0)
      expect(spawnSync(paths.ffprobe, ['-version']).status).toBe(0)
    },
  )

  it('rejects explicitly configured but broken binaries and reports absence', async () => {
    await expect(resolveFfmpeg({ ...process.env, FFMPEG: '/nonexistent/ffmpeg' })).rejects.toBeInstanceOf(
      FfmpegUnavailableError,
    )
    expect(findFfmpeg({ PATH: '/nonexistent' })).toBeUndefined()
    expect(() => findFfmpeg({ FFMPEG: '/nonexistent' })).toThrow(FfmpegUnavailableError)
  })
})

function hasBundledFfmpeg(): boolean {
  try {
    const require = createRequire(import.meta.url)
    return existsSync(join(dirname(require.resolve('ffmpeg-static')), 'ffmpeg'))
  } catch {
    return false
  }
}

function hasSystemFfmpeg(): boolean {
  const probe = (command: string): boolean =>
    spawnSync(command, ['-version'], { stdio: 'ignore' }).status === 0
  return probe('ffmpeg') && probe('ffprobe')
}
