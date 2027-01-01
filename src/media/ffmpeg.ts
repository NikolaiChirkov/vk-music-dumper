import { spawn, spawnSync } from 'node:child_process'

export interface FfmpegPaths {
  ffmpeg: string
  ffprobe: string
}

export class FfmpegUnavailableError extends Error {
  constructor(message?: string) {
    super(message ?? 'ffmpeg/ffprobe not found')
    this.name = 'FfmpegUnavailableError'
  }
}

export function findFfmpeg(env: NodeJS.ProcessEnv = process.env): FfmpegPaths | undefined {
  const ffmpeg = env.FFMPEG || 'ffmpeg'
  const ffprobe = env.FFPROBE || 'ffprobe'
  const result: FfmpegPaths = { ffmpeg, ffprobe }
  if (works(ffmpeg, env) && works(ffprobe, env)) return result
  if (env.FFMPEG || env.FFPROBE) {
    throw new FfmpegUnavailableError(
      `Configured ffmpeg/ffprobe do not run (FFMPEG=${env.FFMPEG ?? 'ffmpeg'}, FFPROBE=${env.FFPROBE ?? 'ffprobe'})`,
    )
  }
  return undefined
}

export async function resolveFfmpeg(env: NodeJS.ProcessEnv = process.env): Promise<FfmpegPaths> {
  const system = findFfmpeg(env)
  if (system) return system
  const bundled = await bundledFfmpeg()
  if (bundled) return bundled
  throw new FfmpegUnavailableError(
    'ffmpeg/ffprobe not found: install ffmpeg, set FFMPEG/FFPROBE, or reinstall to restore the bundled static builds',
  )
}

async function bundledFfmpeg(): Promise<FfmpegPaths | undefined> {
  try {
    const [ffmpegModule, ffprobeModule] = await Promise.all([
      import('ffmpeg-static'),
      import('ffprobe-static'),
    ])
    const ffmpeg = ffmpegModule.default
    const ffprobe = ffprobeModule.default?.path
    if (typeof ffmpeg === 'string' && typeof ffprobe === 'string' && works(ffmpeg) && works(ffprobe))
      return { ffmpeg, ffprobe }
  } catch {
    // optional dependencies are not installed
  }
  return undefined
}

function works(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const result = spawnSync(command, ['-version'], {
    stdio: 'ignore',
    timeout: 10_000,
    env: { ...process.env, ...env },
  })
  return result.status === 0 && !result.error
}

export interface CommandResult {
  code: number
  stdout: string
  stderr: string
}

export function run(
  command: string,
  args: string[],
  opts: { signal?: AbortSignal } = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], signal: opts.signal })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => (stdout += chunk))
    child.stderr.on('data', (chunk: string) => (stderr += chunk))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
  })
}

export interface ProbeResult {
  container?: string
  codec?: string
  duration?: number
  bitrate?: number
  size?: number
  tags: Record<string, string>
}

interface FfprobeJson {
  streams?: Array<{ codec_name?: string; codec_type?: string; bit_rate?: string; duration?: string }>
  format?: {
    format_name?: string
    duration?: string
    bit_rate?: string
    size?: string
    tags?: Record<string, string>
  }
}

export async function probeAudio(
  ff: FfmpegPaths,
  path: string,
  opts: { signal?: AbortSignal } = {},
): Promise<ProbeResult | undefined> {
  const result = await run(
    ff.ffprobe,
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path],
    opts,
  )
  if (result.code !== 0) return undefined
  try {
    const json = JSON.parse(result.stdout) as FfprobeJson
    const audio = json.streams?.find((stream) => stream.codec_type === 'audio')
    const duration = Number(json.format?.duration)
    const bitrate = Number(json.format?.bit_rate ?? audio?.bit_rate)
    return {
      container: json.format?.format_name,
      codec: audio?.codec_name,
      duration: Number.isFinite(duration) ? duration : undefined,
      bitrate: Number.isFinite(bitrate) ? bitrate : undefined,
      size: Number(json.format?.size),
      tags: json.format?.tags ?? {},
    }
  } catch {
    return undefined
  }
}

export interface AudioTags {
  title?: string
  artist?: string
  album?: string
  albumArtist?: string
  date?: string
  genre?: string
  track?: string
  comment?: string
}

export interface RemuxOptions {
  inputFormat?: string
  coverPath?: string
  tags: AudioTags
  signal?: AbortSignal
}

export async function remuxAudio(
  ff: FfmpegPaths,
  input: string,
  output: string,
  opts: RemuxOptions,
): Promise<void> {
  const args = ['-y', '-loglevel', 'error']
  if (opts.inputFormat) args.push('-f', opts.inputFormat)
  args.push('-i', input)
  if (opts.coverPath) args.push('-i', opts.coverPath)
  args.push('-map', '0:a')
  if (opts.coverPath) {
    args.push(
      '-map',
      '1:v',
      '-c',
      'copy',
      '-disposition:v:0',
      'attached_pic',
      '-metadata:s:v',
      'title=Album cover',
      '-metadata:s:v',
      'comment=Cover (front)',
    )
  } else {
    args.push('-c', 'copy')
  }
  if (output.toLowerCase().endsWith('.mp3')) args.push('-id3v2_version', '3')
  if (output.toLowerCase().endsWith('.m4a')) args.push('-movflags', '+faststart')
  const tags: Array<[string, string | undefined]> = [
    ['title', opts.tags.title],
    ['artist', opts.tags.artist],
    ['album', opts.tags.album],
    ['album_artist', opts.tags.albumArtist],
    ['date', opts.tags.date],
    ['genre', opts.tags.genre],
    ['track', opts.tags.track],
    ['comment', opts.tags.comment],
  ]
  for (const [key, value] of tags) if (value) args.push('-metadata', `${key}=${value}`)
  args.push(output)
  const result = await run(ff.ffmpeg, args, { signal: opts.signal })
  if (result.code !== 0) throw new Error(`ffmpeg exit ${result.code}: ${result.stderr.trim().slice(0, 300)}`)
}
