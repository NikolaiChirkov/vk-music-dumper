export interface HlsKey {
  url: string
  iv?: Uint8Array
}

export interface HlsByteRange {
  offset: number
  length: number
}

export interface HlsSegment {
  url: string
  sequence: number
  byteRange?: HlsByteRange
  key?: HlsKey
}

export interface HlsVariant {
  url: string
  bandwidth: number
  codecs?: string
  resolution?: string
}

export interface HlsInitSection {
  url: string
  key?: HlsKey
}

export interface HlsPlaylist {
  url: string
  isMaster: boolean
  variants: HlsVariant[]
  mediaSequence: number
  targetDuration?: number
  segments: HlsSegment[]
  initSection?: HlsInitSection
  tagNames: string[]
  keyTags: string[]
}

export class HlsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HlsError'
  }
}

export function parseAttributes(line: string): Record<string, string> {
  const colon = line.indexOf(':')
  const value = colon >= 0 ? line.slice(colon + 1) : ''
  const attributes: Record<string, string> = {}
  for (const match of value.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
    attributes[match[1] ?? ''] = (match[2] ?? '').replace(/^"|"$/g, '')
  }
  return attributes
}

export function parseIv(value?: string): Uint8Array | undefined {
  if (value === undefined) return undefined
  const hex = value.replace(/^0[xX]/, '').padStart(32, '0')
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new HlsError(`Invalid IV attribute: ${value}`)
  return Uint8Array.from(hex.match(/.{2}/g) ?? [], (byte) => Number.parseInt(byte, 16))
}

export function ivForSequence(sequence: number): Uint8Array {
  const iv = new Uint8Array(16)
  new DataView(iv.buffer).setBigUint64(8, BigInt(sequence), false)
  return iv
}

function parseByteRange(
  value: string | null,
  url: string,
  offsets: Map<string, number>,
): HlsByteRange | undefined {
  if (value === null) return undefined
  const [lengthText = '', offsetText] = value.split('@')
  const length = Number(lengthText)
  if (!Number.isFinite(length)) throw new HlsError(`Invalid EXT-X-BYTERANGE: ${value}`)
  const offset = offsetText ? Number(offsetText) : (offsets.get(url) ?? 0)
  offsets.set(url, offset + length)
  return { offset, length }
}

export function parseM3u8(text: string, url: string): HlsPlaylist {
  const tagNames = new Set<string>()
  const keyTags: string[] = []
  const variants: HlsVariant[] = []
  const segments: HlsSegment[] = []
  const rangeOffsets = new Map<string, number>()
  let isMaster = false
  let mediaSequence = 0
  let targetDuration: number | undefined
  let initSection: HlsInitSection | undefined
  let currentKey: HlsKey | null = null
  let pendingVariant: Omit<HlsVariant, 'url'> | null = null
  let pendingByteRange: string | null = null

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue

    if (!line.startsWith('#')) {
      const resourceUrl = new URL(line, url).toString()
      if (pendingVariant) {
        variants.push({ url: resourceUrl, ...pendingVariant })
        pendingVariant = null
        continue
      }
      segments.push({
        url: resourceUrl,
        sequence: mediaSequence + segments.length,
        byteRange: parseByteRange(pendingByteRange, resourceUrl, rangeOffsets),
        key: currentKey ?? undefined,
      })
      pendingByteRange = null
      continue
    }

    const name = line.split(':')[0] ?? line
    if (name !== '#EXTINF') tagNames.add(name)

    if (line.startsWith('#EXT-X-STREAM-INF')) {
      isMaster = true
      const attributes = parseAttributes(line)
      pendingVariant = {
        bandwidth: Number(attributes.BANDWIDTH ?? 0),
        codecs: attributes.CODECS,
        resolution: attributes.RESOLUTION,
      }
      continue
    }
    if (line.startsWith('#EXT-X-KEY')) {
      keyTags.push(line)
      const attributes = parseAttributes(line)
      const method = (attributes.METHOD ?? 'NONE').toUpperCase()
      if (method === 'NONE') {
        currentKey = null
        continue
      }
      if (method !== 'AES-128') throw new HlsError(`Unsupported EXT-X-KEY method: ${method}`)
      if (attributes.KEYFORMAT !== undefined && attributes.KEYFORMAT !== 'identity') {
        throw new HlsError(`Unsupported EXT-X-KEY keyformat: ${attributes.KEYFORMAT}`)
      }
      if (!attributes.URI) throw new HlsError('EXT-X-KEY without URI')
      currentKey = { url: new URL(attributes.URI, url).toString(), iv: parseIv(attributes.IV) }
      continue
    }
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE')) {
      const value = Number(line.slice(line.indexOf(':') + 1))
      if (Number.isFinite(value)) mediaSequence = value
      continue
    }
    if (line.startsWith('#EXT-X-TARGETDURATION')) {
      const value = Number(line.slice(line.indexOf(':') + 1))
      if (Number.isFinite(value)) targetDuration = value
      continue
    }
    if (line.startsWith('#EXT-X-MAP')) {
      const attributes = parseAttributes(line)
      if (!attributes.URI) throw new HlsError('EXT-X-MAP without URI')
      initSection = { url: new URL(attributes.URI, url).toString(), key: currentKey ?? undefined }
      continue
    }
    if (line.startsWith('#EXT-X-BYTERANGE')) {
      pendingByteRange = line.slice(line.indexOf(':') + 1)
    }
  }

  return {
    url,
    isMaster,
    variants,
    mediaSequence,
    targetDuration,
    segments,
    initSection,
    tagNames: [...tagNames],
    keyTags,
  }
}

export function isHlsUrl(url: string): boolean {
  return url.includes('m3u8')
}

export function isHlsPlaylistBytes(head: Uint8Array): boolean {
  const text = String.fromCharCode(...head.subarray(0, 7))
  return text === '#EXTM3U'
}
