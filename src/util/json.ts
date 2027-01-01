import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return fallback
  }
}

export function writeJsonAtomic(path: string, data: unknown, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), mode === undefined ? {} : { mode })
  renameSync(tmp, path)
}

export function readJsonOrThrow<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}
