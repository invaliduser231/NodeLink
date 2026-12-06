import assert from 'node:assert/strict'
import test from 'node:test'

import YouTubeSource from './YouTube.ts'

type MirrorFn = (
  this: unknown,
  track: Record<string, unknown>
) => Promise<unknown>

const mirror = (
  YouTubeSource.prototype as unknown as {
    _tryMirrorSourceTrackUrl: MirrorFn
  }
)._tryMirrorSourceTrackUrl

const FRED_RESULT = {
  title: 'Fred And RUFUS.. AGAIN',
  author: 'Fred again..',
  length: 910000
}

function createContext(
  results: Record<string, unknown>[] = [FRED_RESULT],
  enabledSources: string[] = ['soundcloud']
) {
  const searches: string[] = []
  const context = {
    mirrorFallbackInFlight: new Set<string>(),
    config: {},
    nodelink: {
      options: {
        search: { defaultSource: 'soundcloud' },
        sources: Object.fromEntries(
          enabledSources.map((name) => [name, { enabled: true }])
        )
      },
      sources: {
        getSource: () => ({ search: () => null, getTrackUrl: () => null }),
        search: async (name: string) => {
          searches.push(name)
          return {
            loadType: 'search',
            data: results.map((info) => ({
              info: { ...info, sourceName: name }
            }))
          }
        },
        getTrackUrl: async () => ({ url: 'https://example.com/a.mp3' })
      }
    }
  }
  return { context, searches }
}

test('live streams are never mirrored to another source', async () => {
  const { context, searches } = createContext()
  const result = await mirror.call(context, {
    identifier: '9IY19hboeBE',
    title: 'Fred again and again and again..',
    author: 'Fred again . .',
    isStream: true,
    length: -1
  })
  assert.equal(result, null)
  assert.deepEqual(searches, [])
})

test('regular tracks still fall back to another source', async () => {
  const { context, searches } = createContext()
  const result = (await mirror.call(context, {
    identifier: 'abc',
    title: 'Fred And RUFUS.. AGAIN',
    author: 'Fred again..',
    isStream: false,
    length: 910000
  })) as { newTrack?: { info?: { sourceName?: string } } } | null
  assert.equal(result?.newTrack?.info?.sourceName, 'soundcloud')
  assert.deepEqual(searches, ['soundcloud'])
})

test('unrelated search results are not played instead of the track', async () => {
  const { context, searches } = createContext([
    {
      title: 'Never Ending (From "Mayan - Chapter 1")',
      author: 'Anirudh Ravichander',
      length: 201000
    }
  ])
  const result = await mirror.call(context, {
    identifier: '1SqHN5u5F5U',
    title: 'Legendary Fortnite OG Dances From Chapter 1 (Fortnite OG)',
    author: 'Bullet',
    isStream: false,
    length: 834000
  })
  assert.equal(result, null)
  assert.deepEqual(searches, ['soundcloud'])
})

test('jiosaavn and gaana are never used as fallback sources', async () => {
  const { context, searches } = createContext(
    [FRED_RESULT],
    ['jiosaavn', 'gaana']
  )
  const result = await mirror.call(context, {
    identifier: 'abc',
    title: 'Fred And RUFUS.. AGAIN',
    author: 'Fred again..',
    isStream: false,
    length: 910000
  })
  assert.equal(result, null)
  assert.deepEqual(searches, [])
})
