import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readJson, writeJsonAtomic } from '../src/util/json.ts'
import { createLogger, redact } from '../src/util/log.ts'
import { RateLimiter } from '../src/util/ratelimit.ts'

describe('RateLimiter', () => {
  it('spaces concurrent callers by the interval', async () => {
    const limiter = new RateLimiter(40)
    const started = Date.now()
    const stamps = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        limiter.run(async () => {
          return { i, at: Date.now() - started }
        }),
      ),
    )
    stamps.sort((a, b) => a.at - b.at)
    for (let i = 1; i < stamps.length; i++) {
      expect(stamps[i]!.at - stamps[i - 1]!.at).toBeGreaterThanOrEqual(30)
    }
  })

  it('keeps working after a failed task', async () => {
    const limiter = new RateLimiter(0)
    await expect(
      limiter.run(async () => {
        throw new Error('x')
      }),
    ).rejects.toThrow('x')
    await expect(limiter.run(async () => 'fine')).resolves.toBe('fine')
  })
})

describe('redact', () => {
  it('masks tokens in URLs, JSON and Cookie headers', () => {
    expect(redact('https://x/y?access_token=abc123&v=1')).toBe('https://x/y?access_token=<redacted>&v=1')
    expect(redact('https://cdn/f?sig=deadbeef&expires=1')).toContain('sig=<redacted>')
    expect(redact('{"access_token": "secret", "user_id": 1}')).toBe(
      '{"access_token": "<redacted>", "user_id": 1}',
    )
    expect(redact('Cookie: remixsid=abcdef; remixdt=1')).toBe('Cookie: <redacted>')
    expect(redact('nothing secret here')).toBe('nothing secret here')
  })
})

describe('createLogger', () => {
  it('filters by verbosity and formats bound fields', () => {
    const lines: string[] = []
    const logger = createLogger({
      stream: { write: (chunk: string) => lines.push(chunk) },
      now: () => new Date(0),
    })
    logger.debug('hidden')
    logger.child({ track: 'x' }).info('shown access_token=zzz')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('[INFO] shown access_token=<redacted> track=x')
  })
})

describe('json helpers', () => {
  it('round-trips data and falls back on missing or corrupt files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vkmd-json-'))
    const path = join(dir, 'nested', 'data.json')
    expect(readJson(path, 'fallback')).toBe('fallback')
    writeJsonAtomic(path, { a: 1 })
    expect(readJson(path, 'fallback')).toEqual({ a: 1 })
    writeFileSync(path, '{broken')
    expect(readJson<unknown>(path, null)).toBeNull()
  })
})
