/**
 * Phase 0.5 — where is TLS impersonation actually required?
 * Compares native fetch against several impit profiles on: playlist, plain
 * segment, encrypted segment, HLS key (CDN) and one api.vk.com call.
 *   npm run spike:tls-check
 */
import type { Browser } from 'impit'
import { Impit } from 'impit'
import pc from 'picocolors'
import { die, hr, loadAuth, readJson, redact, writeJson } from './lib.ts'
import { sha256 } from './m3u8.ts'

interface Meta {
  playlistUrl?: string
  segmentSamples?: Array<{ url: string; encrypted: boolean }>
  keyUrlSample?: string
}

type ClientId = 'native' | Browser
const CLIENTS: ClientId[] = ['native', 'chrome110', 'chrome', 'okhttp4', 'firefox']
const CHROME_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36'

interface Result {
  status: number
  bytes: number
  sha: string
  ms: number
  type: string
  head: string
  error?: string
}

async function get(instance: Impit | null, native: boolean, url: string, ua: string): Promise<Result> {
  const started = Date.now()
  try {
    let status = 0
    let body: Buffer
    let type = ''
    if (native) {
      const r = await fetch(url, { headers: { 'User-Agent': ua, Accept: '*/*' } })
      status = r.status
      type = r.headers.get('content-type') ?? ''
      body = Buffer.from(await r.arrayBuffer())
    } else {
      const r = await instance!.fetch(url)
      status = r.status
      type = r.headers.get('content-type') ?? ''
      body = Buffer.from(await r.bytes())
    }
    return {
      status,
      bytes: body.length,
      sha: sha256(body).slice(0, 10),
      ms: Date.now() - started,
      type,
      head: body.subarray(0, 60).toString('latin1').replace(/\s+/g, ' '),
    }
  } catch (error) {
    return {
      status: 0,
      bytes: 0,
      sha: '',
      ms: Date.now() - started,
      type: '',
      head: '',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

async function main(): Promise<void> {
  const meta = readJson<Meta>('hls-meta')
  if (!meta?.playlistUrl) die('Нет spike/out/hls-meta.json — сначала npm run spike:hls')
  // The API target needs a token (Path A); the CDN targets do not (Path B via hls --url).
  const auth = loadAuth()

  // CDN targets: let impit use the impersonated browser's own UA; native gets a Chrome UA.
  const targets: Array<{ label: string; url: string; ua: string; kind: 'cdn' | 'api' }> = [
    { label: 'playlist', url: meta.playlistUrl, ua: CHROME_UA, kind: 'cdn' },
    ...(meta.segmentSamples ?? []).map((s, i) => ({
      label: `seg${i}/${s.encrypted ? 'enc' : 'plain'}`,
      url: s.url,
      ua: CHROME_UA,
      kind: 'cdn' as const,
    })),
  ]
  if (meta.keyUrlSample) targets.push({ label: 'key', url: meta.keyUrlSample, ua: CHROME_UA, kind: 'cdn' })

  if (auth?.userId) {
    // API target: the real call with the Android UA.
    const apiUrl = new URL('https://api.vk.com/method/audio.getCount')
    apiUrl.search = new URLSearchParams({
      owner_id: String(auth.userId),
      access_token: auth.token,
      v: '5.131',
      https: '1',
      lang: 'ru',
    }).toString()
    targets.push({ label: 'api.getCount', url: apiUrl.toString(), ua: auth.userAgent, kind: 'api' })
  } else {
    console.log(pc.dim('  (нет токена API — цель api.getCount пропущена)'))
  }

  const instances = new Map<ClientId, Impit | null>()
  instances.set('native', null)
  for (const id of CLIENTS) {
    if (id !== 'native') instances.set(id, new Impit({ browser: id, timeout: 30_000 }))
  }

  const report: Record<string, Record<string, Result>> = {}
  for (const target of targets) {
    hr(`Цель: ${target.label}  ${pc.dim(`[${target.kind}] ${redact(target.url).slice(0, 70)}…`)}`)
    const row: Record<string, Result> = {}
    report[target.label] = row
    const results: Result[] = []
    for (const id of CLIENTS) {
      const result = await get(instances.get(id)!, id === 'native', target.url, target.ua)
      results.push(result)
      row[id] = result
      await new Promise((r) => setTimeout(r, 150))
    }
    // Reference = the most common sha among HTTP 200 bodies.
    const counts = new Map<string, number>()
    for (const r of results) if (r.status === 200) counts.set(r.sha, (counts.get(r.sha) ?? 0) + 1)
    const reference = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0]
    CLIENTS.forEach((id, i) => {
      const r = results[i]!
      const mismatch =
        r.status === 200 && reference && r.sha !== reference
          ? ` ${pc.red('⚠ ОТЛИЧАЕТСЯ')} ${JSON.stringify(r.head.slice(0, 60))}`
          : ''
      const err = r.error ? ` ${pc.red(`ERR ${r.error}`)}` : ''
      const sizeFlag =
        target.kind === 'cdn' &&
        target.label !== 'playlist' &&
        target.label !== 'key' &&
        r.status === 200 &&
        r.bytes < 4096
          ? ` ${pc.yellow('(подозрительно мало)')}`
          : ''
      console.log(
        `  ${id.padEnd(9)} ${String(r.status).padEnd(4)} ${String(r.bytes).padStart(8)}B  ${r.sha || '-'.repeat(10)}  ${String(r.ms).padStart(5)}ms  ${pc.dim(r.type.slice(0, 24).padEnd(24))}${sizeFlag}${mismatch}${err}`,
      )
    })
  }

  hr('Стриминг body у impit (9.11)')
  const streamImpit = instances.get('chrome110')!
  const segUrl = meta.segmentSamples?.[0]?.url
  if (segUrl) {
    const r = await streamImpit.fetch(segUrl)
    const reader = r.body.getReader()
    let chunks = 0
    let bytes = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks++
      bytes += value.length
    }
    console.log(
      `  ReadableStream<Uint8Array>: chunks=${chunks} bytes=${bytes} ${chunks > 0 ? pc.green('OK') : pc.red('EMPTY')}`,
    )
  }

  writeJson('tls-check', report)
  console.log(pc.green('\n✓ spike/out/tls-check.json'))
}

main().catch((error: unknown) => die(`Ошибка: ${error instanceof Error ? error.message : String(error)}`))
