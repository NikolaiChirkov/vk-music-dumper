import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CatalogStore, createCatalog, sourceOfTrack, sourcesOfTrack, upsertSource } from '../src/catalog.ts'
import { createState, StateStore } from '../src/state.ts'
import type { Track } from '../src/vk/types.ts'

const track = (ownerId: number, audioId: number, title = 't'): Track => ({
  id: `${ownerId}_${audioId}`,
  ownerId,
  audioId,
  artist: 'a',
  title,
  duration: 100,
  streams: [],
  mainArtists: [],
})

describe('catalog', () => {
  it('upserts sources, merges tracks and tracks membership across sources', () => {
    let catalog = createCatalog(1, 'Me')
    catalog = upsertSource(
      catalog,
      { kind: 'my-music', id: 'audios1', title: 'Моя музыка', reportedCount: 3, trackIds: [] },
      [track(1, 1), track(1, 2), track(1, 2)],
    )
    expect(catalog.sources[0]?.trackIds).toEqual(['1_1', '1_2'])
    catalog = upsertSource(
      catalog,
      { kind: 'playlist', id: '1_10', title: 'Mix', reportedCount: 1, trackIds: [] },
      [track(1, 1, 'renamed')],
    )
    expect(Object.keys(catalog.tracks)).toEqual(['1_1', '1_2'])
    expect(catalog.tracks['1_1']?.title).toBe('renamed')
    expect(sourcesOfTrack(catalog, '1_1').map((s) => s.id)).toEqual(['audios1', '1_10'])
    expect(sourceOfTrack(catalog, '1_2')?.id).toBe('audios1')
    expect(sourceOfTrack(catalog, '9_9')).toBeUndefined()
  })

  it('replaces a source instead of duplicating it on re-sync', () => {
    let catalog = createCatalog(1)
    catalog = upsertSource(
      catalog,
      { kind: 'my-music', id: 'audios1', title: 'x', reportedCount: 1, trackIds: [] },
      [track(1, 1)],
    )
    catalog = upsertSource(
      catalog,
      { kind: 'my-music', id: 'audios1', title: 'x', reportedCount: 1, trackIds: [] },
      [track(1, 3)],
    )
    expect(catalog.sources).toHaveLength(1)
    expect(catalog.sources[0]?.trackIds).toEqual(['1_3'])
  })

  it('round-trips through disk and ignores foreign or corrupt files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vkmd-cat-'))
    const store = new CatalogStore(join(dir, 'catalog.json'))
    expect(store.load()).toBeUndefined()
    const catalog = upsertSource(
      createCatalog(1),
      { kind: 'my-music', id: 'audios1', title: 'x', reportedCount: 1, trackIds: [] },
      [track(1, 1)],
    )
    store.save(catalog)
    expect(store.load()?.tracks['1_1']?.title).toBe('t')
    store.save({ version: 2 } as never)
    expect(store.load()).toBeUndefined()
  })
})

describe('StateStore', () => {
  it('updates incrementally, counts attempts and summarizes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vkmd-state-'))
    const store = new StateStore(join(dir, 'state.json'))
    expect(store.summary()).toEqual({ done: 0, failed: 0, unavailable: 0 })
    const failed = store.update('1_1', { status: 'failed', lastError: 'boom' })
    expect(failed.attempts).toBe(1)
    const done = store.update('1_1', { status: 'done', file: 'a.m4a', bytes: 10 })
    expect(done).toEqual({
      status: 'done',
      file: 'a.m4a',
      bytes: 10,
      attempts: 2,
      lastError: 'boom',
      updatedAt: done.updatedAt,
    })
    store.update('1_2', { status: 'unavailable' })
    expect(store.summary()).toEqual({ done: 1, failed: 0, unavailable: 1 })
    store.save()
    const reloaded = new StateStore(join(dir, 'state.json'))
    expect(reloaded.get('1_1')?.file).toBe('a.m4a')
    expect(reloaded.get('1_1')?.attempts).toBe(2)
    expect(createState()).toEqual({ version: 1, tracks: {} })
  })
})
