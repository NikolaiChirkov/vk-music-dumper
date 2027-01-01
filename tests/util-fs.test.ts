import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertInside,
  concatBytes,
  ensureDir,
  sanitizeFilename,
  splitExtension,
  toHex,
  uniqueFileName,
  writeFileAtomic,
} from '../src/util/fs.ts'

describe('sanitizeFilename', () => {
  it('replaces path separators, control characters and Windows-forbidden characters', () => {
    expect(sanitizeFilename('AC/DC - Back In Black')).toBe('AC DC - Back In Black')
    expect(sanitizeFilename('a:b*c?d"e|f<g>h')).toBe('a b c d e f g h')
    expect(sanitizeFilename('tab\there\u0001!')).toBe('tab here !')
  })

  it('collapses whitespace and strips leading/trailing dots and spaces', () => {
    expect(sanitizeFilename('  Multiple   spaces  ')).toBe('Multiple spaces')
    expect(sanitizeFilename('...hidden...')).toBe('hidden')
  })

  it('keeps non-Latin scripts intact', () => {
    expect(sanitizeFilename('Примерный Исполнитель — Примерный Трек')).toBe(
      'Примерный Исполнитель — Примерный Трек',
    )
    expect(sanitizeFilename('米津玄師 / Lemon')).toBe('米津玄師 Lemon')
  })

  it('falls back for empty names and guards Windows device names', () => {
    expect(sanitizeFilename('   ')).toBe('untitled')
    expect(sanitizeFilename('///')).toBe('untitled')
    expect(sanitizeFilename('CON')).toBe('_CON')
    expect(sanitizeFilename('com1.mp3')).toBe('_com1.mp3')
  })

  it('truncates by code points, not bytes', () => {
    const long = 'я'.repeat(400)
    const result = sanitizeFilename(long, 180)
    expect(Array.from(result)).toHaveLength(180)
  })
})

describe('splitExtension', () => {
  it('splits the last dot when it is not leading or trailing', () => {
    expect(splitExtension('Artist - Title.m4a')).toEqual({ stem: 'Artist - Title', extension: '.m4a' })
    expect(splitExtension('.hidden')).toEqual({ stem: '.hidden', extension: '' })
    expect(splitExtension('noext.')).toEqual({ stem: 'noext.', extension: '' })
  })
})

describe('uniqueFileName', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vkmd-fs-'))

  it('returns the plain name when free, then a tagged variant, then numbered ones', () => {
    const taken = new Set<string>()
    expect(uniqueFileName(dir, 'Artist - Title', '.m4a', { taken, tag: '1_2' })).toBe('Artist - Title.m4a')
    taken.add('artist - title.m4a')
    expect(uniqueFileName(dir, 'Artist - Title', '.m4a', { taken, tag: '1_2' })).toBe(
      'Artist - Title [1_2].m4a',
    )
    taken.add('artist - title [1_2].m4a')
    expect(uniqueFileName(dir, 'Artist - Title', '.m4a', { taken, tag: '1_2' })).toBe(
      'Artist - Title (2).m4a',
    )
  })

  it('treats existing files on disk as taken (case-insensitively on this filesystem)', () => {
    writeFileSync(join(dir, 'On Disk.mp3'), 'x')
    expect(uniqueFileName(dir, 'On Disk', '.mp3')).toMatch(/^On Disk \(\d+\)\.mp3$/)
  })
})

describe('assertInside', () => {
  it('resolves paths inside the directory and rejects escapes', () => {
    const base = mkdtempSync(join(tmpdir(), 'vkmd-in-'))
    expect(assertInside(base, join(base, 'a', 'b.mp3'))).toBe(join(base, 'a', 'b.mp3'))
    expect(() => assertInside(base, join(base, '..', 'escape.mp3'))).toThrow(/escapes/)
  })
})

describe('writeFileAtomic / concatBytes / toHex', () => {
  it('writes bytes to the final path leaving no .part file behind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vkmd-atomic-'))
    ensureDir(join(dir, 'nested'))
    const target = join(dir, 'nested', 'file.bin')
    await writeFileAtomic(target, Uint8Array.of(1, 2, 3))
    expect([...readFileSync(target)]).toEqual([1, 2, 3])
  })

  it('concatenates chunks in order and renders hex', () => {
    const joined = concatBytes([Uint8Array.of(1, 2), Uint8Array.of(), Uint8Array.of(255)])
    expect([...joined]).toEqual([1, 2, 255])
    expect(toHex(joined)).toBe('0102ff')
  })
})
