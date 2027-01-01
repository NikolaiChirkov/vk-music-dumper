import { existsSync, mkdirSync } from 'node:fs'
import { rename, writeFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const MAX_STEM_LENGTH = 180

function replaceControlsAndForbidden(input: string): string {
  const forbidden = new Set('<>:"|?*'.split(''))
  return Array.from(input, (char) => {
    const code = char.codePointAt(0) ?? 0
    return code <= 0x1f || code === 0x7f || forbidden.has(char) ? ' ' : char
  }).join('')
}

export function sanitizeFilename(name: string, maxLength = MAX_STEM_LENGTH): string {
  const stem = replaceControlsAndForbidden(name.normalize('NFC'))
    .replace(/[\\/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '')
  const base = stem || 'untitled'
  const chars = Array.from(base)
  const truncated = chars.length > maxLength ? chars.slice(0, maxLength).join('').trim() : base
  return WINDOWS_RESERVED.test(truncated) ? `_${truncated}` : truncated
}

export function splitExtension(fileName: string): { stem: string; extension: string } {
  const dot = fileName.lastIndexOf('.')
  if (dot <= 0 || dot === fileName.length - 1) return { stem: fileName, extension: '' }
  return { stem: fileName.slice(0, dot), extension: fileName.slice(dot) }
}

export interface UniqueNameOptions {
  taken?: Set<string>
  tag?: string
}

export function uniqueFileName(
  dir: string,
  stem: string,
  extension: string,
  opts: UniqueNameOptions = {},
): string {
  const taken = opts.taken
  const lower = (name: string) => name.toLowerCase()
  const isFree = (name: string): boolean => !taken?.has(lower(name)) && !existsSync(resolve(dir, name))
  if (isFree(`${stem}${extension}`)) return `${stem}${extension}`
  if (opts.tag && isFree(`${stem} [${opts.tag}]${extension}`)) return `${stem} [${opts.tag}]${extension}`
  for (let i = 2; ; i++) {
    const candidate = `${stem} (${i})${extension}`
    if (isFree(candidate)) return candidate
  }
}

export function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true })
}

export function assertInside(dir: string, target: string): string {
  const resolvedDir = resolve(dir)
  const resolvedTarget = resolve(target)
  const rel = relative(resolvedDir, resolvedTarget)
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`Path escapes ${resolvedDir}: ${target}`)
  return resolvedTarget
}

export async function writeFileAtomic(path: string, data: Uint8Array, mode?: number): Promise<void> {
  const tmp = `${path}.${process.pid}.part`
  await writeFile(tmp, data, mode === undefined ? {} : { mode })
  await rename(tmp, path)
}

export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}
