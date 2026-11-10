import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  FeatureToggle,
  NodelinkConfig,
  SourceConfigBase,
  SourcesRegistry
} from '../typings/config/config.types.ts'
import type {
  SourceManagerLike,
  TrackFormat,
  TrackInfoExtended
} from '../typings/playback/player.types.ts'
import type {
  PlaylistData,
  SourceInstance,
  SourceResult,
  TrackCacheManager,
  TrackData,
  TrackInfo,
  TrackStreamResult,
  TrackUrlResult
} from '../typings/sources/source.types.ts'
import { getBestMatch, logger, normalizeIsrc } from '../utils.ts'

/**
 * Sources able to resolve an ISRC to the exact recording. Plain text search
 * engines are deliberately excluded, they treat an ISRC as free text.
 */
const ISRC_CAPABLE_SOURCES = ['dzisrc', 'qbisrc']

/**
 * Score a search based mirror candidate has to reach. Roughly corresponds to a
 * mostly matching title plus either a matching author or a matching duration.
 */
const MIRROR_MIN_SCORE = 150

/**
 * Cache namespace holding the resolved stand-in for a non streamable track.
 */
const MIRROR_CACHE_NAMESPACE = 'mirror'

/**
 * How long a mirror decision stays valid. Mirrors are stable in practice, so a
 * long window saves the whole search on every repeat play.
 */
const MIRROR_CACHE_TTL_MS = 6 * 60 * 60 * 1000

/**
 * Rejects a pending source call once it exceeds the given budget, so one slow
 * source cannot hold up an entire unified search.
 * @param promise - The pending call.
 * @param ms - Time budget in milliseconds.
 * @returns The original result, or a rejection once the budget is spent.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  if (!(ms > 0)) return promise
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timed out after ${ms}ms`)),
      ms
    )
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

/**
 * Merges per source result lists round robin, so the first hits of every source
 * appear before the second hit of the fastest one.
 * @param lists - One result list per source.
 * @returns A single merged list.
 */
export function interleave<T>(lists: T[][]): T[] {
  const merged: T[] = []
  const longest = Math.max(0, ...lists.map((list) => list.length))
  for (let index = 0; index < longest; index++) {
    for (const list of lists) {
      const item = list[index]
      if (item !== undefined) merged.push(item)
    }
  }
  return merged
}

/**
 * Drops duplicates that several sources returned for the same recording.
 * @param tracks - Merged track list.
 * @returns The list without duplicates, original order preserved.
 */
export function dedupeTracks(tracks: TrackData[]): TrackData[] {
  const seen = new Set<string>()
  const unique: TrackData[] = []

  const normalize = (value: unknown) =>
    String(value ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()

  for (const track of tracks) {
    const info = track.info
    if (!info) continue

    const keys: string[] = []
    const isrc = normalizeIsrc(info.isrc)
    if (isrc) keys.push(`isrc:${isrc}`)

    const uri = String(info.uri ?? '').toLowerCase()
    if (uri) keys.push(`uri:${uri}`)

    keys.push(
      [
        'meta',
        normalize(info.title),
        normalize(info.author),
        Math.round(Number(info.length ?? 0) / 3000)
      ].join('|')
    )

    if (keys.some((key) => seen.has(key))) continue
    for (const key of keys) seen.add(key)
    unique.push(track)
  }

  return unique
}

/**
 * Context object required by the SourcesManager for operation.
 * @public
 */
export interface SourcesManagerContext {
  /** Global NodeLink configuration options. */
  options: NodelinkConfig
  /** Global statistics manager for metric recording. */
  statsManager?: {
    /** Increments success counter for a specific source. */
    incrementSourceSuccess?: (source: string) => void
    /** Increments failure counter for a specific source. */
    incrementSourceFailure?: (source: string) => void
    /** Records an occurrences of a playback event. */
    incrementPlaybackEvent?: (event: string) => void
    /** Counts a started mirror resolution. */
    incrementMirrorAttempt?: () => void
    /** Counts a mirror resolution answered from the cache. */
    incrementMirrorCacheHit?: () => void
    /** Counts a mirror resolution matched by an exact ISRC lookup. */
    incrementMirrorIsrcHit?: () => void
    /** Counts a mirror resolution without an acceptable candidate. */
    incrementMirrorRejected?: () => void
  }
  /** Global credential manager for token persistence. */
  credentialManager?: {
    /** Retrieves a stored credential. */
    get: <T = unknown>(key: string) => T | null
    /** Stores a credential with an optional TTL. */
    set: (key: string, value: unknown, ttlMs?: number) => void
  } | null
  /** Optional disk-backed track cache. */
  trackCacheManager?: TrackCacheManager | null
  /** Optional route planner for outbound IP rotation. */
  routePlanner?: {
    /** Returns an available local IP address. */
    getIP?: () => string | null | undefined
  }
  /** Opaque worker manager reference. */
  workerManager?: unknown
  /** Opaque specialized source worker manager reference. */
  sourceWorkerManager?: unknown
  /** Global plugin manager for hook execution. */
  pluginManager?: import('./pluginManager.ts').default | null
  /** Global source health and observability manager. */
  sourceHealthManager?: import('./sourceHealthManager.ts').default | null
}

/**
 * Local interface for dynamically imported source modules.
 * @internal
 */
interface SourceModule {
  /** The default class constructor for the source. */
  default?: new (
    ctx: SourcesManagerContext
  ) => SourceInstance
}

/**
 * Central manager for audio source providers.
 * Handles source discovery, dynamic loading, and request routing based on URL patterns or aliases.
 * @public
 */
export default class SourcesManager implements SourceManagerLike {
  /** Source instances active in the current track URL resolution chain. */
  private readonly resolvingSources = new AsyncLocalStorage<
    ReadonlySet<SourceInstance>
  >()
  /** Reverse lookup of registered source instances to their primary key. */
  private readonly instanceKeys = new WeakMap<SourceInstance, string>()
  /** The parent NodeLink instance context. */
  public nodelink: SourcesManagerContext
  /** Map of primary source instances keyed by their unique identifier. */
  public sources: Map<string, SourceInstance>
  /** Unified map of all source aliases and identifiers. */
  public sourceMap: Map<string, SourceInstance>
  /** Map of search-specific aliases (e.g., 'ytsearch'). */
  public searchAliasMap: Map<string, SourceInstance>
  /** Prioritized list of URL patterns for routing. */
  public patternMap: PatternEntry[]

  /**
   * Constructs a new SourcesManager.
   * @param nodelink - The NodeLink server/worker context.
   */
  constructor(nodelink: SourcesManagerContext) {
    this.nodelink = nodelink
    this.sources = new Map()
    this.sourceMap = new Map()
    this.searchAliasMap = new Map()
    this.patternMap = []
  }

  /**
   * Scans the sources directory and dynamically loads all enabled providers.
   * Clears existing state before loading.
   * @returns A promise resolving when loading is complete.
   * @public
   */
  public async loadFolder(): Promise<void> {
    const __filename = fileURLToPath(import.meta.url)
    const __dirname = path.dirname(__filename)
    const sourcesDir = path.join(__dirname, '../sources')

    this.sources.clear()
    this.sourceMap.clear()
    this.searchAliasMap.clear()
    this.patternMap = []

    const processSource = async (
      name: string,
      mod: Record<string, unknown>
    ): Promise<void> => {
      const isYouTube = name === 'youtube' || name.includes('YouTube.ts')
      const sourceKey = isYouTube ? 'youtube' : name
      const sourceConfig = this.nodelink.options.sources

      const enabled = sourceConfig[sourceKey as keyof SourcesRegistry]?.enabled

      if (!enabled) return

      const importedModule = mod as SourceModule
      const Mod = importedModule.default
      if (!Mod) {
        logger(
          'warn',
          'Sources',
          `Invalid source module export for: ${sourceKey}`
        )
        return
      }
      const instance = new Mod(this.nodelink)

      if (instance.setup && (await instance.setup())) {
        this.sources.set(sourceKey, instance)
        this.sourceMap.set(sourceKey, instance)
        this.instanceKeys.set(instance, sourceKey)

        if (Array.isArray(instance.additionalsSourceName)) {
          for (const addName of instance.additionalsSourceName) {
            this.sourceMap.set(addName, instance)
          }
        }

        if (Array.isArray(instance.searchTerms)) {
          for (const term of instance.searchTerms) {
            this.searchAliasMap.set(term, instance)
          }
        }

        if (Array.isArray(instance.recommendationTerm)) {
          for (const term of instance.recommendationTerm) {
            this.searchAliasMap.set(term, instance)
          }
        }

        if (Array.isArray(instance.patterns)) {
          for (const regex of instance.patterns) {
            if (regex instanceof RegExp) {
              this.patternMap.push({
                regex,
                sourceName: sourceKey,
                priority: instance.priority || 0
              })
            }
          }
        }
        this.nodelink.sourceHealthManager?.registerSource(sourceKey)
        logger('info', 'Sources', `Loaded source: ${sourceKey}`)
      }
    }

    try {
      await fs.access(sourcesDir)

      const sources = this.nodelink.options.sources
      const enabledSourceKeys = Object.keys(sources)
        .filter((key) => {
          const config = sources[key] as
            | SourceConfigBase
            | FeatureToggle
            | undefined
          return config?.enabled
        })
        .map((key) => key.toLowerCase())

      const uniqueEnabled = Array.from(new Set(enabledSourceKeys))
      const sourceEntries = uniqueEnabled.map((sourceKey) => {
        const fileCandidates =
          sourceKey === 'youtube'
            ? [
                path.join(sourcesDir, 'youtube', 'YouTube.ts'),
                path.join(sourcesDir, 'youtube', 'YouTube.js')
              ]
            : [
                path.join(sourcesDir, `${sourceKey}.ts`),
                path.join(sourcesDir, `${sourceKey}.js`)
              ]
        return { sourceKey, fileCandidates }
      })

      await Promise.all(
        sourceEntries.map(async ({ sourceKey, fileCandidates }) => {
          let filePath: string | null = null

          for (const candidatePath of fileCandidates) {
            try {
              await fs.access(candidatePath)
              filePath = candidatePath
              break
            } catch {}
          }

          if (!filePath) {
            logger(
              'warn',
              'Sources',
              `Enabled source "${sourceKey}" has no entry file at ${fileCandidates[0]} or ${fileCandidates[1]}`
            )
            return
          }

          try {
            const fileUrl = new URL(`file://${filePath.replace(/\\/g, '/')}`)
            const mod = await import(fileUrl.href)
            await processSource(sourceKey, mod as Record<string, unknown>)
          } catch (e) {
            logger(
              'error',
              'Sources',
              `Failed to load source "${sourceKey}": ${(e as Error).message}`
            )
          }
        })
      )
    } catch (e) {
      logger(
        'error',
        'Sources',
        `Error loading sources: ${(e as Error).message}`
      )
    }

    this.patternMap.sort(
      (a: PatternEntry, b: PatternEntry) => b.priority - a.priority
    )
  }

  /**
   * Executes a source method with metric tracking and error handling.
   * @param sourceName - The identifier of the source to call.
   * @param method - The method name.
   * @param args - Arguments to pass to the method.
   * @returns A promise resolving to the SourceResult.
   * @internal
   */
  private async _instrumentedSourceCall(
    sourceName: string,
    method: 'search' | 'resolve' | 'getChapters' | 'loadStream',
    ...args: unknown[]
  ): Promise<SourceResult> {
    const instance = this.sourceMap.get(sourceName)
    if (
      !instance ||
      typeof (instance as Record<string, unknown>)[method] !== 'function'
    ) {
      this.nodelink.statsManager?.incrementSourceFailure?.(
        sourceName || 'unknown'
      )
      throw new Error(
        `Source ${sourceName} not found or does not support ${method}`
      )
    }

    const start = performance.now()
    const healthManager = this.nodelink.sourceHealthManager

    try {
      const fn = (instance as Record<string, unknown>)[method] as
        | ((...a: unknown[]) => Promise<SourceResult>)
        | undefined
      if (!fn) {
        throw new Error(`Method ${method} not found on source ${sourceName}`)
      }
      const result = await fn.apply(instance, args)
      const duration = Math.round(performance.now() - start)

      if (result.loadType === 'search') {
        for (const track of result.data) track.userData ??= {}
      } else if (result.loadType === 'track' || result.loadType === 'episode') {
        result.data.userData ??= {}
      } else if (
        result.loadType !== 'empty' &&
        result.loadType !== 'error' &&
        'tracks' in result.data
      ) {
        for (const track of result.data.tracks) track.userData ??= {}
      }

      if (result.loadType === 'error') {
        this.nodelink.statsManager?.incrementSourceFailure?.(sourceName)
        healthManager?.recordFailure(
          sourceName,
          duration,
          result.exception?.message ?? 'Source returned error loadType'
        )
      } else {
        this.nodelink.statsManager?.incrementSourceSuccess?.(sourceName)
        healthManager?.recordSuccess(sourceName, duration)
      }
      return result
    } catch (e) {
      const duration = Math.round(performance.now() - start)
      this.nodelink.statsManager?.incrementSourceFailure?.(sourceName)
      healthManager?.recordFailure(sourceName, duration, e)
      throw e
    }
  }

  /**
   * Performs a search using a specific source or alias.
   * @param sourceTerm - The source name or alias (e.g., 'ytsearch').
   * @param query - The search query.
   * @returns A promise resolving to a SourceResult.
   * @public
   */
  public async search(
    sourceTerm: string,
    query: string
  ): Promise<SourceResult> {
    let instance = this.searchAliasMap.get(sourceTerm)
    const sourceName = sourceTerm

    if (!instance) {
      instance = this.sourceMap.get(sourceTerm)
    }

    if (!instance) {
      throw new Error(`Source or search alias not found for: ${sourceTerm}`)
    }

    let searchType = 'track'
    let searchQuery = query

    if (query.includes(':')) {
      const parts = query.split(':')
      const possibleType = (parts[0] ?? '').toLowerCase()
      const types = ['playlist', 'artist', 'album', 'channel', 'track']

      if (types.includes(possibleType)) {
        searchType = possibleType
        searchQuery = parts.slice(1).join(':')
      }
    }

    const name =
      this.instanceKeys.get(instance) ??
      instance.constructor.name.replace('Source', '').toLowerCase()
    logger(
      'debug',
      'Sources',
      `Searching on ${name} (${searchType}) for: "${searchQuery}"`
    )

    this.nodelink.pluginManager?.callHook(
      'onSearch',
      searchQuery,
      sourceName,
      searchType
    )

    return this._instrumentedSourceCall(
      name,
      'search',
      searchQuery,
      sourceName,
      searchType
    )
  }

  /**
   * Searches using the configured default source(s) until results are found.
   * @param query - The search query.
   * @returns A promise resolving to a SourceResult.
   * @public
   */
  public async searchWithDefault(query: string): Promise<SourceResult> {
    const configuredDefaultSource = this.nodelink.options.search.defaultSource
    const defaultSources = Array.isArray(configuredDefaultSource)
      ? configuredDefaultSource
      : [configuredDefaultSource]
    const activeSources = this.resolvingSources.getStore()

    for (const source of defaultSources) {
      const instance =
        activeSources &&
        (this.searchAliasMap.get(source) ?? this.sourceMap.get(source))
      if (instance && activeSources.has(instance)) continue

      try {
        const result = await this.search(source as string, query)
        if (
          result.loadType === 'search' &&
          Array.isArray(result.data) &&
          result.data.length > 0
        ) {
          return result
        }
      } catch (e) {
        logger(
          'warn',
          'Sources',
          `Default source search failed for ${source}: ${(e as Error).message}`
        )
      }
    }

    return { loadType: 'empty', data: {} }
  }

  /**
   * Looks a recording up by its ISRC on sources that index ISRCs.
   *
   * Plain text search engines such as YouTube do not know what an ISRC is and
   * answer with arbitrary results, so only sources able to resolve an ISRC
   * exactly are queried here.
   * @param isrc - The recording identifier.
   * @returns The matching track info or null.
   * @public
   */
  public async searchByIsrc(isrc: string): Promise<TrackInfo | null> {
    const normalized = normalizeIsrc(isrc)
    if (!normalized) return null

    const activeSources = this.resolvingSources.getStore()

    for (const source of ISRC_CAPABLE_SOURCES) {
      const instance =
        this.searchAliasMap.get(source) ?? this.sourceMap.get(source)
      if (!instance || activeSources?.has(instance)) continue

      try {
        const result = await this.search(source, normalized)
        if (
          result.loadType === 'search' &&
          Array.isArray(result.data) &&
          result.data.length > 0
        ) {
          const info = result.data[0]?.info
          if (info) return info
        }
      } catch (e) {
        logger(
          'debug',
          'Sources',
          `ISRC lookup failed on ${source}: ${(e as Error).message}`
        )
      }
    }

    return null
  }

  /**
   * Resolves a playable stand-in for a track whose own source cannot stream it.
   *
   * Tries an exact ISRC lookup first and only then falls back to a title and
   * author search, verifying the result so an unrelated song is never played
   * under the requested track's name.
   * @param track - The track that needs a playable equivalent.
   * @param options - Optional scoring overrides, e.g. explicit handling.
   * @returns The mirrored track info or null when nothing matched.
   * @public
   */
  public async mirrorTrack(
    track: TrackInfo,
    options: { allowExplicit?: boolean } = {}
  ): Promise<TrackInfo | null> {
    const stats = this.nodelink.statsManager
    stats?.incrementMirrorAttempt?.()

    const cache = this.nodelink.trackCacheManager
    const cacheKey = `${track.sourceName}:${track.identifier}`
    const cached = cache?.get<TrackInfo>(MIRROR_CACHE_NAMESPACE, cacheKey)
    if (cached) {
      stats?.incrementMirrorCacheHit?.()
      logger(
        'debug',
        'Mirror',
        `Reused cached mirror for "${track.title}" on ${cached.sourceName}`
      )
      return cached
    }

    const isrcMatch = track.isrc ? await this.searchByIsrc(track.isrc) : null
    if (isrcMatch) {
      stats?.incrementMirrorIsrcHit?.()
      logger(
        'info',
        'Mirror',
        `Matched "${track.title}" by ISRC on ${isrcMatch.sourceName}`
      )
      cache?.set(MIRROR_CACHE_NAMESPACE, cacheKey, isrcMatch, MIRROR_CACHE_TTL_MS)
      return isrcMatch
    }

    const query = `${track.title} ${track.author}`.trim()
    if (!query) return null

    const searchResult = await this.searchWithDefault(query)
    if (
      searchResult.loadType !== 'search' ||
      !Array.isArray(searchResult.data) ||
      searchResult.data.length === 0
    ) {
      stats?.incrementMirrorRejected?.()
      logger('warn', 'Mirror', `No candidates found for "${query}"`)
      return null
    }

    const best = getBestMatch(searchResult.data, track, {
      minScore: MIRROR_MIN_SCORE,
      ...(options.allowExplicit !== undefined
        ? { allowExplicit: options.allowExplicit }
        : {})
    })
    if (!best) {
      stats?.incrementMirrorRejected?.()
      logger(
        'warn',
        'Mirror',
        `Rejected ${searchResult.data.length} candidate(s) for "${query}", none matched the requested track`
      )
      return null
    }

    logger(
      'info',
      'Mirror',
      `Matched "${track.title}" by search on ${best.info.sourceName}: "${best.info.title}"`
    )
    cache?.set(MIRROR_CACHE_NAMESPACE, cacheKey, best.info, MIRROR_CACHE_TTL_MS)
    return best.info
  }

  /**
   * Performs a concurrent search across multiple sources and consolidates the results into a playlist.
   * @param query - The search query.
   * @returns A promise resolving to a SourceResult.
   * @public
   */
  public async unifiedSearch(query: string): Promise<SourceResult> {
    const searchSources = this.nodelink.options.search.unifiedSources
    logger(
      'debug',
      'Sources',
      `Performing unified search for "${query}" on [${searchSources.join(', ')}]`
    )

    const timeoutMs = this.nodelink.options.search.sourceTimeoutMs ?? 6000
    const searchPromises = searchSources.map((sourceName: string) =>
      withTimeout(
        this._instrumentedSourceCall(sourceName, 'search', query),
        timeoutMs
      ).catch((e) => {
        logger(
          'warn',
          'Sources',
          `A source (${sourceName}) failed during unified search: ${(e as Error).message}`
        )
        return {
          loadType: 'error',
          exception: { message: (e as Error).message, severity: 'common' }
        } as SourceResult
      })
    )

    const results = await Promise.all(searchPromises)

    const perSource = results.map((result) =>
      result.loadType === 'search' && Array.isArray(result.data)
        ? (result.data as TrackData[])
        : []
    )
    const allTracks = dedupeTracks(interleave(perSource))

    if (allTracks.length === 0) {
      return { loadType: 'empty', data: {} }
    }

    const playlistData: PlaylistData = {
      info: {
        name: `Search results for: ${query}`,
        selectedTrack: -1
      },
      pluginInfo: {},
      tracks: allTracks
    }

    return {
      loadType: 'playlist',
      data: playlistData
    }
  }

  /**
   * Resolves a URL to a resource using the prioritized pattern map.
   * @param url - The resource URL.
   * @returns A promise resolving to a SourceResult.
   * @public
   */
  public async resolve(url: string): Promise<SourceResult> {
    let sourceName: string | null = null

    for (const entry of this.patternMap) {
      if (entry.regex.test(url)) {
        sourceName = entry.sourceName
        break
      }
    }

    if (
      !sourceName &&
      (url.startsWith('https://') || url.startsWith('http://'))
    ) {
      sourceName = 'http'
    }

    if (!sourceName || !this.sourceMap.has(sourceName)) {
      logger('warn', 'Sources', `No source found for URL: ${url}`)
      return {
        loadType: 'error',
        exception: {
          message: 'No source found for URL',
          severity: 'fault',
          cause: 'Unknown'
        }
      }
    }

    logger('debug', 'Sources', `Resolving with ${sourceName} for: ${url}`)

    this.nodelink.pluginManager?.callHook('onResolve', url, sourceName)

    return this._instrumentedSourceCall(sourceName, 'resolve', url)
  }

  /**
   * Reloads the source definitions from the file system.
   * @returns A promise resolving when reloading is complete.
   * @public
   */
  public async reload(): Promise<void> {
    await this.loadFolder()
  }

  /**
   * Retrieves a playable URL for a specific track.
   * @param track - The normalized track metadata.
   * @param itag - Optional YouTube-specific itag override.
   * @param isRecovering - Whether this is a recovery attempt.
   * @param isUpscaling - Whether this is an upscale attempt.
   * @returns A promise resolving to the URL result.
   * @public
   */
  public async getTrackUrl(
    track: TrackInfo | TrackInfoExtended,
    itag?: number,
    isRecovering?: boolean,
    isUpscaling?: boolean
  ): Promise<
    TrackUrlResult & {
      protocol?: string
      format?: TrackFormat
      trackInfo?: TrackInfoExtended
      additionalData?: Record<string, unknown>
    }
  > {
    const instance = this.sourceMap.get(track.sourceName)
    if (!instance?.getTrackUrl) {
      throw new Error(
        `Source ${track.sourceName} not found or does not support getTrackUrl`
      )
    }
    const sourceGetTrackUrl = instance.getTrackUrl

    const activeSources = this.resolvingSources.getStore()
    if (activeSources?.has(instance)) {
      return {
        exception: {
          message: `Circular track URL resolution detected for source ${track.sourceName}.`,
          severity: 'fault'
        }
      }
    }

    const nextActiveSources = new Set(activeSources).add(instance)

    return this.resolvingSources.run(nextActiveSources, async () => {
      // ISRC Upscale: If track has ISRC and is from YouTube, try high-quality sources first.
      if (
        track.isrc &&
        !isUpscaling &&
        !isRecovering &&
        (track.sourceName === 'youtube' || track.sourceName === 'ytmusic')
      ) {
        const hqSources = ['tidal', 'qobuz', 'applemusic', 'deezer']
        for (const source of hqSources) {
          const hqSource = this.sources.get(source)
          if (!hqSource || nextActiveSources.has(hqSource)) continue

          try {
            const searchResult = await this.search(source, track.isrc)
            if (
              searchResult.loadType === 'search' &&
              Array.isArray(searchResult.data) &&
              searchResult.data.length > 0
            ) {
              const match = getBestMatch(searchResult.data, track, {
                requireIsrc: true
              })
              if (match) {
                logger(
                  'info',
                  'Sources',
                  `ISRC Upscale: found match for ${track.isrc} on ${source}. Using high-quality source.`
                )
                return await this.getTrackUrl(
                  match.info,
                  undefined,
                  false,
                  true
                )
              }
            }
          } catch (e) {
            logger(
              'debug',
              'Sources',
              `ISRC Upscale attempt failed for ${source}: ${(e as Error).message}`
            )
          }
        }
      }

      const trackStart = performance.now()
      try {
        const urlResult = (await sourceGetTrackUrl.call(
          instance,
          track,
          itag,
          isRecovering
        )) as TrackUrlResult & {
          protocol?: string
          format?: TrackFormat
          trackInfo?: TrackInfoExtended
          additionalData?: Record<string, unknown>
        }
        const trackDuration = Math.round(performance.now() - trackStart)
        if (urlResult.exception) {
          this.nodelink.sourceHealthManager?.recordFailure(
            track.sourceName,
            trackDuration,
            urlResult.exception.message
          )
        } else {
          this.nodelink.sourceHealthManager?.recordSuccess(
            track.sourceName,
            trackDuration
          )
        }
        return urlResult
      } catch (err) {
        const trackDuration = Math.round(performance.now() - trackStart)
        this.nodelink.sourceHealthManager?.recordFailure(
          track.sourceName,
          trackDuration,
          err
        )
        throw err
      }
    })
  }

  /**
   * Retrieves an audio stream for a resolved track URL.
   * @param track - The track metadata.
   * @param url - The resolved stream URL.
   * @param protocol - The stream protocol.
   * @param additionalData - Optional metadata for the stream.
   * @returns A promise resolving to the stream result.
   * @public
   */
  public async getTrackStream(
    track: TrackInfo | TrackInfoExtended,
    url: string,
    protocol?: string,
    additionalData?: Record<string, unknown>
  ): Promise<
    TrackStreamResult & { type?: string; exception?: { message: string } }
  > {
    const instance = this.sourceMap.get(track.sourceName)
    if (!instance?.loadStream) {
      throw new Error(
        `Source ${track.sourceName} not found or does not support loadStream`
      )
    }
    const normalizedAdditionalData = {
      ...(additionalData ?? {})
    } as Record<string, unknown> & { startTime?: number; position?: number }

    if (
      typeof normalizedAdditionalData.startTime === 'number' &&
      typeof normalizedAdditionalData.position !== 'number'
    ) {
      normalizedAdditionalData.position = normalizedAdditionalData.startTime
    }

    if (
      typeof normalizedAdditionalData.position === 'number' &&
      typeof normalizedAdditionalData.startTime !== 'number'
    ) {
      normalizedAdditionalData.startTime = normalizedAdditionalData.position
    }

    return (await instance.loadStream(
      track,
      url,
      protocol,
      normalizedAdditionalData
    )) as TrackStreamResult & { type?: string; exception?: { message: string } }
  }

  /**
   * Retrieves chapter metadata for a track.
   * @param track - Object containing the track metadata.
   * @returns A promise resolving to an array of chapters.
   * @public
   */
  public async getChapters(track: {
    info?: TrackInfo | TrackInfoExtended
  }): Promise<unknown[]> {
    const sourceName = track.info?.sourceName
    if (!sourceName) return []

    const instance = this.sourceMap.get(sourceName)
    if (
      !instance ||
      typeof instance.getChapters !== 'function' ||
      !track.info
    ) {
      return []
    }
    return await instance.getChapters(track.info)
  }

  /**
   * Returns a list of all unique source instances.
   * @returns Array of SourceInstance.
   * @public
   */
  public getAllSources(): SourceInstance[] {
    return Array.from(this.sources.values())
  }

  /**
   * Returns a specific source instance by its name.
   * @param name - The source identifier.
   * @returns The instance or null if not found.
   * @public
   */
  public getSource(name: string): SourceInstance | null {
    return this.sourceMap.get(name) || null
  }

  /**
   * Returns the identifiers of all currently enabled sources.
   * @returns Array of source name strings.
   * @public
   */
  public getEnabledSourceNames(): string[] {
    const enabledNames: string[] = []
    const sources = this.nodelink.options.sources
    if (sources) {
      for (const sourceName in sources) {
        if (sources[sourceName as keyof SourcesRegistry]?.enabled) {
          enabledNames.push(sourceName)
        }
      }
    }
    return enabledNames
  }
}

/**
 * Entry in the prioritized pattern map used for URL-to-source routing.
 * @internal
 */
interface PatternEntry {
  /** Compiled regular expression for matching. */
  regex: RegExp
  /** Unique identifier of the source to route to. */
  sourceName: string
  /** Numeric priority used for sorting (higher values matched first). */
  priority: number
}
