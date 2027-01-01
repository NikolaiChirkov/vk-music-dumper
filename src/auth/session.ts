import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface WebSession {
  loggedIn: boolean
  userId?: number
  createdAt: string
  profileDir: string
}

export interface SessionStore {
  load(): WebSession | undefined
  save(session: WebSession): void
}

export class FileSessionStore implements SessionStore {
  private readonly path: string

  constructor(path: string) {
    this.path = path
  }

  load(): WebSession | undefined {
    if (!existsSync(this.path)) return undefined
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<WebSession>
      return parsed.loggedIn
        ? {
            loggedIn: true,
            userId: parsed.userId,
            createdAt: parsed.createdAt ?? '',
            profileDir: parsed.profileDir ?? '',
          }
        : undefined
    } catch {
      return undefined
    }
  }

  save(session: WebSession): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    const tmp = `${this.path}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(session, null, 2), { mode: 0o600 })
    renameSync(tmp, this.path)
  }
}

export class MemorySessionStore implements SessionStore {
  private session: WebSession | undefined

  constructor(session?: WebSession) {
    this.session = session
  }

  load(): WebSession | undefined {
    return this.session
  }

  save(session: WebSession): void {
    this.session = session
  }
}

export function describeSession(session: WebSession | undefined): string {
  if (!session) return 'no session (run `login` first)'
  return `logged in${session.userId ? ` as id ${session.userId}` : ''} since ${session.createdAt || '?'}`
}
