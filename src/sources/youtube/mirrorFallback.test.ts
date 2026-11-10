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

function createContext() {
  const searches: string[] = []
  const context = {
    mirrorFallbackInFlight: new Set<string>(),
    config: {},
    nodelink: {
      options: {
        search: { defaultSource: 'soundcloud' },
        sources: { soundcloud: { enabled: true } }
      },
      sources: {
        getSource: () => ({ search: () => null, getTrackUrl: () => null }),
        search: async (name: string) => {
          searches.push(name)
          return {
            loadType: 'search',
            data: [
              {
                info: {
                  title: 'Fred And RUFUS.. AGAIN',
                  author: 'Fred again..',
                  sourceName: 'soundcloud',
                  length: 910000
                }
              }
            ]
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
