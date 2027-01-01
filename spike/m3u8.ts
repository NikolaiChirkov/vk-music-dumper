/**
 * Minimal HLS toolkit for the Phase 0 spike (port of the logic proven in
 * vkpymusic's m3u8converter.py / vkdl). Phase 1 replaces it with the
 * production parser under src/download/.
 */
import { createDecipheriv, createHash } from 'node:crypto'

export interface HlsKey {
  url: string
  iv?: Buffer
}

export interface HlsSegment {
  url: string
  seq: number
  byterange?: { offset: number; length: number }
  key?: HlsKey
}

export interface HlsVariant {
  url: string
  bandwidth: number
  codecs?: string
  resolution?: string
}

export interface HlsPlaylist {
  url: string
  isMaster: boolean
  variants: HlsVariant[]
  mediaSequence: number
  targetDuration?: number
  segments: HlsSegment[]
  map?: { url: string; key?: HlsKey }
  tagNames: string[]
  keyTags: string[]
}

export function parseAttrs(line: string): Record<string, string> {
  const colon = line.indexOf(':')
  const value = colon >= 0 ? line.slice(colon + 1) : ''
  const attrs: Record<string, string> = {}
  for (const match of value.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
    attrs[match[1]!] = match[2]!.replace(/^"|"$/g, '')
  }
  return attrs
}

export function parseIv(value: string | undefined): Buffer | undefined {
  if (value === undefined) return undefined
  return Buffer.from(value.replace(/^0[xX]/, '').padStart(32, '0'), 'hex')
}

/** HLS default IV when EXT-X-KEY has no IV attribute: the segment's sequence number as a 128-bit big-endian integer. */
export function ivForSequence(seq: number): Buffer {
  const iv = Buffer.alloc(16)
  iv.writeBigUInt64BE(BigInt(seq), 8)
  return iv
}

function parseByterange(
  value: string | null,
  url: string,
  offsets: Map<string, number>,
): { offset: number; length: number } | undefined {
  if (value === null) return undefined
  const [lengthText = '', offsetText] = value.split('@')
  const length = Number(lengthText)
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
  let map: HlsPlaylist['map']
  let currentKey: HlsKey | null = null
  let pendingVariant: { bandwidth: number; codecs?: string; resolution?: string } | null = null
  let pendingByterange: string | null = null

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
        seq: mediaSequence + segments.length,
        byterange: parseByterange(pendingByterange, resourceUrl, rangeOffsets),
        key: currentKey ?? undefined,
      })
      pendingByterange = null
      continue
    }

    const name = line.split(':')[0]!
    if (name !== '#EXTINF') tagNames.add(name)

    if (line.startsWith('#EXT-X-STREAM-INF')) {
      isMaster = true
      const attrs = parseAttrs(line)
      pendingVariant = {
        bandwidth: Number(attrs.BANDWIDTH ?? 0),
        codecs: attrs.CODECS,
        resolution: attrs.RESOLUTION,
      }
      continue
    }
    if (line.startsWith('#EXT-X-KEY')) {
      keyTags.push(line)
      const attrs = parseAttrs(line)
      const method = (attrs.METHOD ?? 'NONE').toUpperCase()
      if (method === 'NONE') {
        currentKey = null
        continue
      }
      if (method !== 'AES-128') throw new Error(`Unsupported EXT-X-KEY method: ${method}`)
      if (!attrs.URI) throw new Error('EXT-X-KEY without URI')
      currentKey = { url: new URL(attrs.URI, url).toString(), iv: parseIv(attrs.IV) }
      continue
    }
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE')) {
      mediaSequence = Number(line.slice(line.indexOf(':') + 1))
      continue
    }
    if (line.startsWith('#EXT-X-TARGETDURATION')) {
      targetDuration = Number(line.slice(line.indexOf(':') + 1))
      continue
    }
    if (line.startsWith('#EXT-X-MAP')) {
      const attrs = parseAttrs(line)
      if (!attrs.URI) throw new Error('EXT-X-MAP without URI')
      map = { url: new URL(attrs.URI, url).toString(), key: currentKey ?? undefined }
      continue
    }
    if (line.startsWith('#EXT-X-BYTERANGE')) {
      pendingByterange = line.slice(line.indexOf(':') + 1)
    }
  }

  return {
    url,
    isMaster,
    variants,
    mediaSequence,
    targetDuration,
    segments,
    map,
    tagNames: [...tagNames],
    keyTags,
  }
}

export function decryptAes128Cbc(data: Buffer, key: Buffer, iv: Buffer): Buffer {
  const decipher = createDecipheriv('aes-128-cbc', key, iv)
  decipher.setAutoPadding(false)
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()])
  const pad = decrypted[decrypted.length - 1]!
  if (pad < 1 || pad > 16 || pad > decrypted.length) throw new Error('Invalid PKCS7 padding')
  for (let i = decrypted.length - pad; i < decrypted.length; i++)
    if (decrypted[i] !== pad) throw new Error('Invalid PKCS7 padding')
  return decrypted.subarray(0, decrypted.length - pad)
}

export type AudioCodec = 'mp3' | 'aac' | 'mp4' | 'ts' | 'unknown'

/**
 * Codec/container guess from the first bytes of an assembled stream.
 * - ADTS AAC: 12-bit sync 0xFFF + layer bits 00 (ID bit 0 = MPEG-4, 1 = MPEG-2; both common).
 * - MPEG audio (Layer I/II/III): 11-bit sync 0xFFE and layer bits != 00 (`FF Ex` / `FF Fx`).
 *   The two share the top nibble, so the layer bits are the discriminator.
 * - ID3 tag → MP3 family. `....ftyp` → (fragmented) MP4, i.e. a track delivered with EXT-X-MAP.
 * - MPEG-TS: 0x47 sync byte every 188 bytes.
 */
export function detectCodec(head: Buffer): AudioCodec {
  if (head.length < 4) return 'unknown'
  if (head.subarray(0, 3).toString('latin1') === 'ID3') return 'mp3'
  if (head.subarray(4, 8).toString('latin1') === 'ftyp') return 'mp4'
  if (head.length >= 377 && head[0] === 0x47 && head[188] === 0x47 && head[376] === 0x47) return 'ts'
  const b0 = head[0]!
  const b1 = head[1]!
  if (b0 === 0xff) {
    if ((b1 & 0xf6) === 0xf0) return 'aac'
    if ((b1 & 0xe0) === 0xe0) return 'mp3'
  }
  return 'unknown'
}

export function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}
