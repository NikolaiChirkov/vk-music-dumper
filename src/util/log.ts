import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import pc from 'picocolors'

const SECRET_JSON =
  /"(access_token|refresh_token|password|client_secret|access_key|captcha_key|captcha_sid|sig|token)"\s*:\s*"([^"]*)"/g
const SECRET_PARAMS =
  /(access_token|refresh_token|password|client_secret|access_key|captcha_key|captcha_sid|sig|hash|token)=([^&\s"']+)/g
const COOKIE_HEADER = /(Cookie:\s*)([^\r\n]+)/gi

export function redact(input: string): string {
  return input
    .replace(SECRET_JSON, '"$1": "<redacted>"')
    .replace(SECRET_PARAMS, '$1=<redacted>')
    .replace(COOKIE_HEADER, '$1<redacted>')
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export interface Logger {
  debug(message: string): void
  info(message: string): void
  warn(message: string): void
  error(message: string): void
  child(bound: Record<string, unknown>): Logger
}

export interface LoggerOptions {
  verbose?: boolean
  filePath?: string
  console?: boolean
  stream?: { write(chunk: string): unknown }
  now?: () => Date
}

export function createLogger(opts: LoggerOptions = {}): Logger {
  const threshold = opts.verbose ? LEVEL_ORDER.debug : LEVEL_ORDER.info
  const stream = opts.stream ?? process.stderr
  const toConsole = opts.console ?? true
  const now = opts.now ?? (() => new Date())
  const emit = (level: LogLevel, message: string, fields: Record<string, unknown>): void => {
    if (LEVEL_ORDER[level] < threshold) return
    const line = `${now().toISOString()} [${level.toUpperCase()}] ${redact(message)}${formatFields(fields)}\n`
    if (toConsole) stream.write(level === 'error' ? pc.red(line) : level === 'warn' ? pc.yellow(line) : line)
    if (opts.filePath) {
      mkdirSync(dirname(opts.filePath), { recursive: true })
      appendFileSync(opts.filePath, line)
    }
  }
  const make = (bound: Record<string, unknown>): Logger => ({
    debug: (message) => emit('debug', message, bound),
    info: (message) => emit('info', message, bound),
    warn: (message) => emit('warn', message, bound),
    error: (message) => emit('error', message, bound),
    child: (extra) => make({ ...bound, ...extra }),
  })
  return make({})
}

export function formatFields(fields: Record<string, unknown>): string {
  const entries = Object.entries(fields)
  if (entries.length === 0) return ''
  return ` ${entries.map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`).join(' ')}`
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
