import { existsSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const APP_NAME = 'vk-music-dumper'
export const LEGACY_APP_NAME = 'vk-audio-dump'
export const STATE_DIR_NAME = `_${APP_NAME}`
export const LEGACY_STATE_DIR_NAME = `_${LEGACY_APP_NAME}`
export const DEFAULT_OUT_DIR = 'downloads'

export interface Paths {
  configDir: string
  chromeProfileDir: string
  sessionFile: string
  outDir: string
  stateDir: string
  catalogFile: string
  stateFile: string
  reportFile: string
  logDir: string
  tmpDir: string
}

export function resolveConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.VKMD_CONFIG_DIR) return resolve(env.VKMD_CONFIG_DIR)
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, APP_NAME)
  return join(homedir(), '.config', APP_NAME)
}

export function resolvePaths(opts: { outDir?: string; configDir?: string } = {}): Paths {
  const configDir = opts.configDir ?? resolveConfigDir()
  const outDir = resolve(opts.outDir ?? DEFAULT_OUT_DIR)
  const stateDir = join(outDir, STATE_DIR_NAME)
  return {
    configDir,
    chromeProfileDir: join(configDir, 'chrome-profile'),
    sessionFile: join(configDir, 'web-session.json'),
    outDir,
    stateDir,
    catalogFile: join(stateDir, 'catalog.json'),
    stateFile: join(stateDir, 'state.json'),
    reportFile: join(stateDir, 'report.md'),
    logDir: join(stateDir, 'logs'),
    tmpDir: join(stateDir, 'tmp'),
  }
}

export function migrateLegacyPaths(
  paths: Paths,
  env: NodeJS.ProcessEnv = process.env,
): Array<{ from: string; to: string }> {
  const moved: Array<{ from: string; to: string }> = []
  const legacyConfig = env.XDG_CONFIG_HOME
    ? join(env.XDG_CONFIG_HOME, LEGACY_APP_NAME)
    : join(homedir(), '.config', LEGACY_APP_NAME)
  const legacyState = join(paths.outDir, LEGACY_STATE_DIR_NAME)
  if (!env.VKMD_CONFIG_DIR && !existsSync(paths.configDir) && existsSync(legacyConfig)) {
    try {
      renameSync(legacyConfig, paths.configDir)
      moved.push({ from: legacyConfig, to: paths.configDir })
    } catch {
      // keep going: the user can move the directory manually
    }
  }
  if (!existsSync(paths.stateDir) && existsSync(legacyState)) {
    try {
      renameSync(legacyState, paths.stateDir)
      moved.push({ from: legacyState, to: paths.stateDir })
    } catch {
      // keep going
    }
  }
  return moved
}

export function chromeCandidates(env: NodeJS.ProcessEnv): string[] {
  return [
    env.CHROME_PATH ?? '',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Chromium\\Application\\chrome.exe',
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
  ].filter(Boolean)
}

export function findChrome(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return chromeCandidates(env).find((candidate) => existsSync(candidate))
}
