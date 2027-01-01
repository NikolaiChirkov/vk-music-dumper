import { toTrack } from './mapper.ts'
import type { RawAudio, Source, SourceKind, Track } from './types.ts'
import type { VkWebClient } from './web-client.ts'

export interface RawListPage {
  count?: number
  items?: unknown[]
  next_from?: string
}

type PageParams = Record<string, string | number>

export abstract class PagedAudioSource implements Source {
  abstract readonly kind: SourceKind
  abstract readonly id: string
  abstract readonly title: string
  reportedCount = 0
  protected readonly client: VkWebClient
  private readonly method: string
  private readonly params: PageParams

  constructor(client: VkWebClient, method: string, params: PageParams) {
    this.client = client
    this.method = method
    this.params = params
  }

  async *tracks(): AsyncIterable<Track> {
    const pages = this.client.paginate<RawListPage>(
      this.method,
      { ...this.params, count: 100 },
      {
        extract: (page) => (Array.isArray(page.items) ? page.items : []),
        onPage: (page) => {
          if (typeof page.count === 'number') this.reportedCount = page.count
        },
      },
    )
    for await (const chunk of pages) {
      for (const raw of chunk) {
        const track = toTrack(raw as RawAudio)
        if (track) yield track
      }
    }
  }
}

export class MyMusicSource extends PagedAudioSource {
  readonly kind = 'my-music' as const
  readonly id: string
  readonly title = 'Моя музыка'
  readonly ownerId: number

  constructor(client: VkWebClient, ownerId: number) {
    super(client, 'audio.get', { owner_id: ownerId })
    this.ownerId = ownerId
    this.id = `audios${ownerId}`
  }
}

export class PlaylistSource extends PagedAudioSource {
  readonly kind = 'playlist' as const
  readonly id: string
  readonly title: string
  readonly playlistId: number
  readonly ownerId: number
  readonly accessKey: string

  constructor(client: VkWebClient, playlistId: number, ownerId: number, accessKey: string, title: string) {
    super(client, 'audio.get', { owner_id: ownerId, album_id: playlistId, access_key: accessKey })
    this.playlistId = playlistId
    this.ownerId = ownerId
    this.accessKey = accessKey
    this.title = title
    this.id = `${ownerId}_${playlistId}`
  }
}
