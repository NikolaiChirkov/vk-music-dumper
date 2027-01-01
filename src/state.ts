import type { Container } from './media/codec.ts'
import { readJsonOrThrow, writeJsonAtomic } from './util/json.ts'
import type { StreamType } from './vk/types.ts'

export type TrackStatus = 'done' | 'failed' | 'unavailable'

export interface TrackState {
  status: TrackStatus
  file?: string
  bytes?: number
  checksum?: string
  container?: Container
  bitrate?: number
  streamType?: StreamType
  attempts: number
  lastError?: string
  warning?: string
  updatedAt: string
}

export interface State {
  version: 1
  tracks: Record<string, TrackState>
}

export function createState(): State {
  return { version: 1, tracks: {} }
}

export class StateStore {
  private readonly path: string
  private state: State

  constructor(path: string) {
    this.path = path
    this.state = this.load()
  }

  private load(): State {
    try {
      const state = readJsonOrThrow<State>(this.path)
      return state.version === 1 && state.tracks ? state : createState()
    } catch {
      return createState()
    }
  }

  get(trackId: string): TrackState | undefined {
    return this.state.tracks[trackId]
  }

  all(): Record<string, TrackState> {
    return this.state.tracks
  }

  update(trackId: string, patch: Partial<Omit<TrackState, 'updatedAt'>>): TrackState {
    const previous = this.state.tracks[trackId] ?? {
      status: 'failed' as TrackStatus,
      attempts: 0,
      updatedAt: '',
    }
    const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined))
    const next: TrackState = {
      ...previous,
      ...defined,
      attempts: patch.attempts ?? previous.attempts + 1,
      updatedAt: new Date().toISOString(),
    }
    this.state.tracks[trackId] = next
    return next
  }

  save(): void {
    writeJsonAtomic(this.path, this.state)
  }

  summary(): Record<TrackStatus, number> {
    const summary: Record<TrackStatus, number> = { done: 0, failed: 0, unavailable: 0 }
    for (const state of Object.values(this.state.tracks))
      summary[state.status] = (summary[state.status] ?? 0) + 1
    return summary
  }
}
