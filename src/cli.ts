#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Command } from 'commander'
import pc from 'picocolors'
import { type Credentials, LoginError, login } from './auth/login.ts'
import { describeSession, FileSessionStore } from './auth/session.ts'
import { createPuppeteerTokenIssuer, type IssuedToken, WebTokenProvider } from './auth/web-token.ts'
import { CatalogStore } from './catalog.ts'
import { migrateLegacyPaths, type Paths, resolvePaths } from './config.ts'
import { QUALITY_LABEL, type Quality } from './download/streams.ts'
import { buildCatalog, catalogStats, formatDuration, type SourceSelection } from './list.ts'
import { createBarView, createLogView, supportsBar } from './progress.ts'
import { renderReport } from './report.ts'
import { StateStore } from './state.ts'
import { type SyncReport, sync } from './sync.ts'
import { createHttp } from './util/http.ts'
import { createLogger } from './util/log.ts'
import { promptHidden, promptText } from './util/prompt.ts'
import { VkWebClient } from './vk/web-client.ts'

interface GlobalOptions {
  out: string
  verbose: boolean
}

interface Profile {
  id: number
  first_name?: string
  last_name?: string
}

function buildClient(
  paths: ReturnType<typeof resolvePaths>,
  opts: { headless: boolean; verbose: boolean; onIssue?: (token: IssuedToken) => void },
): VkWebClient {
  const provider = new WebTokenProvider({
    issuer: createPuppeteerTokenIssuer({ profileDir: paths.chromeProfileDir }),
    headless: opts.headless,
    onIssue: opts.onIssue,
  })
  return new VkWebClient({ http: createHttp(), tokens: provider, minIntervalMs: 350 })
}

function resolvePathsWithMigration(global: GlobalOptions): Paths {
  const paths = resolvePaths({ outDir: global.out })
  for (const from of migrateLegacyPaths(paths))
    console.log(pc.dim(`Moved legacy directory: ${from} → it now lives under ${paths.configDir}`))
  return paths
}

function debugSink(verbose: boolean): ((message: string) => void) | undefined {
  const file = process.env.VKMD_LOGIN_DEBUG
  if (file) {
    mkdirSync(dirname(file), { recursive: true })
    return (message) => appendFileSync(file, `${new Date().toISOString()} ${message}\n`)
  }
  return verbose ? (message) => console.error(pc.dim(message)) : undefined
}

function requireSession(store: FileSessionStore): {
  userId: number
  loggedIn: true
  createdAt: string
  profileDir: string
} {
  const session = store.load()
  if (!session?.userId) {
    console.log(pc.yellow('No VK session. Run `npm run login` and scan the QR code.'))
    process.exit(2)
  }
  return session as { userId: number; loggedIn: true; createdAt: string; profileDir: string }
}

interface LoginCommand {
  password?: boolean
  login?: string
  timeout: string
}

interface SyncCommand {
  quality: string
  concurrency: string
  sources: string
  skipList?: boolean
  overwrite?: boolean
  failed?: boolean
  max?: string
  headed?: boolean
}

interface RetryCommand {
  quality: string
  concurrency: string
  max?: string
  all?: boolean
  headed?: boolean
}

interface RunOptions {
  quality: string
  concurrency: string
  sources?: string
  skipList?: boolean
  overwrite?: boolean
  onlyFailed?: boolean
  includeUnavailable?: boolean
  max?: string
  headed?: boolean
}

async function runSync(global: GlobalOptions, cmd: RunOptions): Promise<void> {
  const paths = resolvePathsWithMigration(global)
  const session = requireSession(new FileSessionStore(paths.sessionFile))
  const useBar = supportsBar() && !global.verbose
  const logger = createLogger({
    verbose: global.verbose,
    filePath: join(paths.logDir, `${cmd.onlyFailed ? 'retry' : 'sync'}-${timestamp()}.log`),
    console: !useBar,
  })
  const view = useBar ? createBarView() : createLogView((message) => logger.info(message))
  const client = buildClient(paths, { headless: !cmd.headed, verbose: global.verbose })
  try {
    const report = await sync({
      paths,
      client,
      userId: session.userId,
      quality: parseQuality(cmd.quality),
      concurrency: Number(cmd.concurrency),
      sources: cmd.sources ? parseSources(cmd.sources) : undefined,
      skipList: cmd.skipList,
      overwrite: cmd.overwrite,
      onlyFailed: cmd.onlyFailed,
      includeUnavailable: cmd.includeUnavailable,
      max: cmd.max ? Number(cmd.max) : undefined,
      logger,
      onProgress: view.update,
      onStatus: view.status,
    })
    view.stop()
    printSyncReport(report)
  } catch (error) {
    view.stop()
    throw error
  }
}

function parseQuality(value: string): Quality {
  if (value === 'best' || value === 'high' || value === 'balanced') return value
  throw new Error(
    `Unknown quality "${value}". Use: ${Object.entries(QUALITY_LABEL)
      .map(([k, v]) => `${k} (${v})`)
      .join('; ')}`,
  )
}

function parseSources(value: string): SourceSelection {
  const parsed = value
    .split(',')
    .map((item) => item.trim())
    .filter((item): item is SourceSelection[number] => item === 'my-music' || item === 'playlists')
  if (parsed.length === 0) throw new Error('No valid sources given (use my-music, playlists)')
  return parsed
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

function printSyncReport(report: SyncReport): void {
  const secs = (report.durationMs / 1000).toFixed(1)
  console.log(
    pc.green(
      `\nDone in ${secs}s: downloaded ${report.downloaded} (${(report.bytes / 1024 / 1024).toFixed(1)} MB), skipped ${report.skipped}, failed ${report.failed}, unavailable ${report.unavailable}`,
    ),
  )
  if (report.errors.length > 0) {
    console.log(pc.yellow(`Problems (${report.errors.length}):`))
    for (const error of report.errors.slice(0, 20)) console.log(`  ${error.title}: ${error.error}`)
    if (report.errors.length > 20) console.log(`  … ${report.errors.length - 20} more (see report.md)`)
  }
  console.log(`State: ${JSON.stringify(report.summary)}; playlist folders: ${report.playlistFolders}`)
}

async function main(): Promise<void> {
  const program = new Command()
    .name('vk-music-dumper')
    .description('Dump all music from your VK profile into a local tagged library')
    .version('0.1.0')
    .option('-o, --out <dir>', 'output directory', 'downloads')
    .option('-v, --verbose', 'verbose logging')

  program
    .command('login')
    .description('Sign in to VK in a Chrome window: QR code (default) or phone/email + password')
    .option('--password', 'sign in with a phone number or email and a password instead of the QR code')
    .option('--login <login>', 'phone number or email (asked interactively when omitted)')
    .option('--timeout <seconds>', 'seconds to wait for the login to complete', '600')
    .action(async (cmd: LoginCommand) => {
      const paths = resolvePathsWithMigration(program.opts<GlobalOptions>())
      const store = new FileSessionStore(paths.sessionFile)
      let credentials: Credentials | undefined
      if (cmd.password) {
        const loginName = cmd.login ?? (await promptText('VK login (phone or email): '))
        const password = process.env.VK_PASSWORD || (await promptHidden('VK password (input is hidden): '))
        credentials = { login: loginName, password }
      }
      try {
        const session = await login({
          method: credentials ? 'password' : 'qr',
          credentials,
          profileDir: paths.chromeProfileDir,
          store,
          timeoutMs: Number(cmd.timeout) * 1000,
          onStatus: (message) => console.log(pc.cyan(message)),
          onDebug: debugSink(program.opts<GlobalOptions>().verbose),
        })
        console.log(pc.green(`Signed in. ${describeSession(session)}`))
      } catch (error) {
        if (error instanceof LoginError) {
          console.error(pc.red(error.message))
          process.exit(2)
        }
        throw error
      }
    })

  program
    .command('whoami')
    .description('Check the session and web token; show the profile and library sizes')
    .option('--headed', 'issue the web token in a visible Chrome window')
    .action(async (cmd: { headed: boolean }) => {
      const global = program.opts<GlobalOptions>()
      const paths = resolvePathsWithMigration(global)
      const store = new FileSessionStore(paths.sessionFile)
      const session = store.load()
      if (!session) {
        console.log(pc.yellow('No VK session. Run `npm run login` and scan the QR code.'))
        process.exit(2)
      }
      console.log(`Session: ${describeSession(session)}`)
      let issued: IssuedToken | undefined
      const client = buildClient(paths, {
        headless: !cmd.headed,
        verbose: global.verbose,
        onIssue: (token) => {
          issued = token
          console.log(
            `Web token: issued (${token.headless ? 'headless' : 'headed'}), expires ${new Date(token.expiresAt).toLocaleTimeString()}`,
          )
        },
      })
      const userId = session.userId
      if (userId) {
        const users = await client.call<Profile[]>('users.get', { user_ids: userId })
        const user = users?.[0]
        console.log(
          `Profile: ${user ? `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim() : '?'} (id ${userId})`,
        )
      }
      const audio = await client.call<{ count: number; items: unknown[] }>('audio.get', {
        owner_id: userId,
        count: 1,
        offset: 0,
      })
      const playlists = await client.call<{ count: number; items: unknown[] }>('audio.getPlaylists', {
        owner_id: userId,
        count: 1,
        offset: 0,
      })
      console.log(`Library: ${audio.count} tracks (VK count), ${playlists.count} playlists/albums`)
      if (issued)
        console.log(pc.green(`Token OK, valid until ${new Date(issued.expiresAt).toLocaleTimeString()}`))
    })

  program
    .command('list')
    .description('Build the track catalog (my music + playlists) without downloading')
    .option('--sources <list>', 'comma-separated: my-music,playlists', 'my-music,playlists')
    .option('--limit <n>', 'list only the first n tracks per source (smoke test)')
    .action(async (cmd: { sources: string; limit?: string }) => {
      const global = program.opts<GlobalOptions>()
      const paths = resolvePathsWithMigration(global)
      const store = new FileSessionStore(paths.sessionFile)
      const session = requireSession(store)
      const client = buildClient(paths, { headless: true, verbose: global.verbose })
      const sources = cmd.sources
        .split(',')
        .map((s) => s.trim())
        .filter((s): s is 'my-music' | 'playlists' => s === 'my-music' || s === 'playlists')
      const result = await buildCatalog(client, {
        ownerId: session.userId,
        sources,
        limit: cmd.limit ? Number(cmd.limit) : undefined,
        existing: new CatalogStore(paths.catalogFile).load(),
        onProgress: (message) => console.log(pc.dim(message)),
      })
      new CatalogStore(paths.catalogFile).save(result.catalog)
      const stats = catalogStats(result.catalog)
      console.log(
        pc.green(`\nCatalog: ${stats.tracks} tracks in ${stats.sources} sources → ${paths.catalogFile}`),
      )
      console.log(`  my music: ${result.stats.myMusic.listed} listed (VK: ${result.stats.myMusic.reported})`)
      console.log(
        `  playlists: ${result.stats.playlists.listed} listed (VK: ${result.stats.playlists.reported}), ${result.stats.playlists.tracksListed} tracks (VK: ${result.stats.playlists.tracksReported})`,
      )
      console.log(
        `  streams: ${stats.withStreams} with alternatives, ${stats.lossless} with FLAC, ${stats.withUrl} with a direct url; covers for ${stats.withCover}`,
      )
      console.log(`  duration: ${formatDuration(stats.durationSec)}`)
    })

  program
    .command('sync')
    .description('List tracks, download what is missing, write tags/covers and the report')
    .option('--quality <level>', 'best | high | balanced', 'best')
    .option('--concurrency <n>', 'tracks downloaded in parallel', '3')
    .option('--sources <list>', 'comma-separated: my-music,playlists', 'my-music,playlists')
    .option('--skip-list', 'use the existing catalog instead of listing')
    .option('--overwrite', 're-download tracks already marked as done')
    .option('--failed', 'retry only tracks that failed last time')
    .option('--max <n>', 'download at most n tracks in this run')
    .option('--headed', 'issue the web token in a visible Chrome window')
    .action(async (cmd: SyncCommand) => {
      await runSync(program.opts<GlobalOptions>(), {
        quality: cmd.quality,
        concurrency: cmd.concurrency,
        sources: cmd.sources,
        skipList: cmd.skipList,
        overwrite: cmd.overwrite,
        onlyFailed: cmd.failed,
        max: cmd.max,
        headed: cmd.headed,
      })
    })

  program
    .command('retry-failed')
    .description('Retry the tracks that failed last time (--all also retries unavailable ones)')
    .option('--quality <level>', 'best | high | balanced', 'best')
    .option('--concurrency <n>', 'tracks downloaded in parallel', '3')
    .option('--max <n>', 'download at most n tracks in this run')
    .option('--all', 'retry unavailable tracks as well')
    .option('--headed', 'issue the web token in a visible Chrome window')
    .action(async (cmd: RetryCommand) => {
      await runSync(program.opts<GlobalOptions>(), {
        quality: cmd.quality,
        concurrency: cmd.concurrency,
        skipList: true,
        onlyFailed: true,
        includeUnavailable: cmd.all,
        max: cmd.max,
        headed: cmd.headed,
      })
    })

  program
    .command('status')
    .description('Show catalog and download state summary')
    .action(() => {
      const paths = resolvePathsWithMigration(program.opts<GlobalOptions>())
      const catalog = new CatalogStore(paths.catalogFile).load()
      const state = new StateStore(paths.stateFile)
      if (!catalog) {
        console.log(pc.yellow('No catalog yet. Run `npm run vk-music-dumper -- list` or `sync`.'))
        process.exit(2)
      }
      const stats = catalogStats(catalog)
      const summary = state.summary()
      console.log(
        `Catalog: ${stats.tracks} tracks in ${stats.sources} sources, ${formatDuration(stats.durationSec)}`,
      )
      console.log(
        `State:   done ${summary.done}, failed ${summary.failed}, unavailable ${summary.unavailable}, not attempted ${Math.max(0, stats.tracks - summary.done - summary.failed - summary.unavailable)}`,
      )
    })

  program
    .command('report')
    .description('Regenerate report.md from the catalog and state')
    .action(() => {
      const paths = resolvePathsWithMigration(program.opts<GlobalOptions>())
      const catalog = new CatalogStore(paths.catalogFile).load()
      if (!catalog) {
        console.log(pc.yellow('No catalog yet.'))
        process.exit(2)
      }
      const text = renderReport({
        generatedAt: new Date().toISOString(),
        catalog,
        state: new StateStore(paths.stateFile).all(),
      })
      writeFileSync(paths.reportFile, text)
      console.log(pc.green(`Report written to ${paths.reportFile}`))
    })

  program
    .command('logout')
    .description('Forget the saved session (the Chrome profile is kept)')
    .action(() => {
      const paths = resolvePathsWithMigration(program.opts<GlobalOptions>())
      const store = new FileSessionStore(paths.sessionFile)
      store.save({ loggedIn: false, createdAt: new Date().toISOString(), profileDir: paths.chromeProfileDir })
      console.log('Session marker cleared.')
    })

  await program.parseAsync(process.argv)
}

main().catch((error: unknown) => {
  console.error(pc.red(error instanceof Error ? error.message : String(error)))
  process.exit(1)
})
