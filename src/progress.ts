import cliProgress from 'cli-progress'
import type { SyncProgress } from './sync.ts'

export interface ProgressView {
  status(message: string): void
  update(progress: SyncProgress): void
  stop(): void
}

const BAR_FORMAT =
  '  [{bar}] {pct}% | {completed}/{total} | ✓ {downloaded}  ✗ {failed}  – {unavailable} | {size}  {speed}  ETA {eta}  {title}'
const TITLE_WIDTH = 44

export function supportsBar(
  stream: NodeJS.WriteStream = process.stderr,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return Boolean(stream.isTTY) && env.VKMD_NO_BAR === undefined && env.TERM !== 'dumb'
}

export function formatDurationShort(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '–'
  const s = Math.round(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  if (h > 0) return `${h}h${String(m).padStart(2, '0')}m`
  if (m > 0) return `${m}m${String(r).padStart(2, '0')}s`
  return `${r}s`
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${Math.round(bytes)} B`
}

export function progressTokens(progress: SyncProgress, now = Date.now()): Record<string, string | number> {
  const elapsed = Math.max(1, (now - progress.startedAt) / 1000)
  const remaining = Math.max(0, progress.total - progress.completed)
  const eta = progress.completed > 0 ? (remaining * elapsed) / progress.completed : Number.POSITIVE_INFINITY
  const title = (progress.lastTitle ?? '').replace(/\s+/g, ' ')
  return {
    pct: progress.total > 0 ? Math.floor((progress.completed / progress.total) * 100) : 0,
    completed: progress.completed,
    total: progress.total || '?',
    downloaded: progress.downloaded,
    failed: progress.failed,
    unavailable: progress.unavailable,
    size: formatBytes(progress.bytes),
    speed: `${formatBytes(progress.bytes / elapsed)}/s`,
    eta: formatDurationShort(eta),
    title: title.length > TITLE_WIDTH ? `${title.slice(0, TITLE_WIDTH - 1)}…` : title,
  }
}

export function createBarView(stream: NodeJS.WriteStream = process.stderr): ProgressView {
  const bar = new cliProgress.SingleBar(
    { format: BAR_FORMAT, hideCursor: true, clearOnComplete: false, stream, barsize: 24 },
    cliProgress.Presets.shades_classic,
  )
  let started = false
  let value = 0
  let tokens: Record<string, string | number> = progressTokens(emptyProgress())
  return {
    status(message) {
      tokens = { ...tokens, title: message }
      if (!started) {
        bar.start(0, 0, tokens)
        started = true
        return
      }
      bar.update(value, tokens)
    },
    update(progress) {
      tokens = progressTokens(progress)
      if (!started) {
        bar.start(progress.total, progress.completed, tokens)
        started = true
        value = progress.completed
        return
      }
      if (bar.getTotal() !== progress.total) bar.setTotal(progress.total)
      value = progress.completed
      bar.update(value, tokens)
    },
    stop() {
      if (started) bar.stop()
    },
  }
}

export function createLogView(onStatus: (message: string) => void): ProgressView {
  return {
    status: onStatus,
    update: () => {},
    stop: () => {},
  }
}

function emptyProgress(): SyncProgress {
  return { completed: 0, total: 0, downloaded: 0, failed: 0, unavailable: 0, bytes: 0, startedAt: Date.now() }
}
