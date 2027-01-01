import type { StreamType, Track } from '../vk/types.ts'

export type Quality = 'best' | 'high' | 'balanced'

export const QUALITY_ORDER: Record<Quality, StreamType[]> = {
  best: ['flac', 'hls_range', 'aac', 'hls_ts', 'mp3'],
  high: ['hls_range', 'aac', 'hls_ts', 'mp3'],
  balanced: ['aac', 'mp3', 'hls_ts', 'aac_low'],
}

export const QUALITY_LABEL: Record<Quality, string> = {
  best: 'best available (FLAC > AAC 384k > AAC 192k > MP3 192k)',
  high: 'lossy maximum (AAC 384k > AAC 192k > MP3)',
  balanced: 'AAC 192k > MP3 > smaller alternatives',
}

export interface ChosenSource {
  kind: 'stream' | 'url'
  streamType: StreamType
  url: string
  fallbackUrl?: string
}

export function chooseSource(track: Track, quality: Quality): ChosenSource | undefined {
  for (const type of QUALITY_ORDER[quality]) {
    const stream = track.streams.find((candidate) => candidate.type === type)
    if (stream) return { kind: 'stream', streamType: type, url: stream.url, fallbackUrl: stream.fallbackUrl }
  }
  if (track.url) return { kind: 'url', streamType: 'mp3', url: track.url }
  return undefined
}

export function isHlsSource(source: ChosenSource): boolean {
  return source.url.includes('m3u8') || source.streamType.startsWith('hls')
}

export function sourceCandidates(source: ChosenSource): string[] {
  return source.fallbackUrl ? [source.url, source.fallbackUrl] : [source.url]
}
