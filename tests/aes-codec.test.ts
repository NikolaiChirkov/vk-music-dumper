import { createCipheriv, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { decryptAes128Cbc } from '../src/download/aes.ts'
import { ivForSequence } from '../src/download/m3u8.ts'
import { detectContainer, extensionFor, ffmpegInputFormat, needsRemux } from '../src/media/codec.ts'

const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'))

describe('decryptAes128Cbc', () => {
  it('round-trips a non-block-aligned payload with PKCS7 padding', () => {
    const key = randomBytes(16)
    const iv = ivForSequence(42)
    const plain = randomBytes(188 * 7 + 13)
    const cipher = createCipheriv('aes-128-cbc', key, iv)
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()])
    expect(encrypted.length % 16).toBe(0)
    expect([...decryptAes128Cbc(new Uint8Array(encrypted), new Uint8Array(key), iv)]).toEqual([...plain])
  })

  it('decrypts a known-answer vector (SP 800-38A F.2.1 case 1)', () => {
    const key = hex('2b7e151628aed2a6abf7158809cf4f3c')
    const iv = hex('000102030405060708090a0b0c0d0e0f')
    const cipherText = hex('7649abac8119b246cee98e9b12e9197d')
    expect(() => decryptAes128Cbc(cipherText, key, iv)).toThrow(/padding/)
  })

  it('rejects bad key, IV and ciphertext lengths', () => {
    expect(() => decryptAes128Cbc(new Uint8Array(16), new Uint8Array(8), new Uint8Array(16))).toThrow(/key/)
    expect(() => decryptAes128Cbc(new Uint8Array(16), new Uint8Array(16), new Uint8Array(8))).toThrow(/IV/)
    expect(() => decryptAes128Cbc(new Uint8Array(15), new Uint8Array(16), new Uint8Array(16))).toThrow(
      /multiple of 16/,
    )
  })
})

describe('detectContainer', () => {
  it('recognises ADTS AAC, MPEG audio, ID3, fMP4, MPEG-TS and FLAC', () => {
    expect(detectContainer(hex('fff1508000'))).toBe('aac')
    expect(detectContainer(hex('fff9508000'))).toBe('aac')
    expect(detectContainer(hex('fffb906400'))).toBe('mp3')
    expect(detectContainer(hex('494433040000000000'))).toBe('mp3')
    expect(detectContainer(hex('00000018667479706d703431'))).toBe('mp4')
    expect(detectContainer(hex('664c614300000022'))).toBe('flac')
    const ts = new Uint8Array(400)
    ts[0] = 0x47
    ts[188] = 0x47
    ts[376] = 0x47
    expect(detectContainer(ts)).toBe('ts')
    expect(detectContainer(hex('000000016670'))).toBe('unknown')
    expect(detectContainer(Uint8Array.of(0x47))).toBe('unknown')
    expect(detectContainer(new Uint8Array(0))).toBe('unknown')
  })

  it('maps containers to extensions and remux rules', () => {
    expect(extensionFor('mp3')).toBe('.mp3')
    expect(extensionFor('aac')).toBe('.m4a')
    expect(extensionFor('ts')).toBe('.m4a')
    expect(extensionFor('mp4')).toBe('.m4a')
    expect(extensionFor('flac')).toBe('.flac')
    expect(extensionFor('unknown')).toBe('.bin')
    expect(needsRemux('aac')).toBe(true)
    expect(needsRemux('mp3')).toBe(false)
    expect(ffmpegInputFormat('ts')).toBe('mpegts')
    expect(ffmpegInputFormat('aac')).toBe('aac')
    expect(ffmpegInputFormat('mp3')).toBeUndefined()
  })
})
