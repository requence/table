import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { VirtualTableHandle } from './VirtualTable.tsx'

/* ── Types ──────────────────────────────────────────────────────── */

export interface UseTableCacheOptions<T> {
  /** Number of rows per page */
  pageSize: number
  /** Fixed height of each row in pixels. Used to compute scroll corrections. */
  rowHeight: number
  /** Gap between rows in pixels (default: 0). Must match VirtualTable's rowGap. */
  rowGap?: number
  /** Extract unique ID from an item (for update/remove) */
  getItemId: (item: T) => string
  /**
   * Comparator for sort order. Used by `upsert()` to place subscription
   * items at the correct position within cached pages.
   * Return negative if a comes before b, positive if after, 0 if equal.
   */
  compare: (a: T, b: T) => number
  /**
   * Fetch a page of data. Called automatically when the visible range
   * enters an unfetched page. Must return the items and the total count.
   *
   * ── Suspense behavior ──
   * • First call (no cached pages): the returned promise is THROWN
   *   → component suspends → Suspense fallback is shown.
   * • Subsequent calls (at least one page cached): non-blocking
   *   → cache.loading becomes true → skeleton rows shown for missing indices.
   */
  fetchItems: (
    offset: number,
    limit: number,
  ) => Promise<{ items: T[]; total: number }>
  /**
   * Optional. Fetch just the total count from the server.
   * Called (debounced) when an upsert arrives for an unknown ID that
   * cannot be placed within a cached page (i.e. it sorts outside the
   * cached range), or after a within-page insert for drift correction.
   * If not provided, the cache falls back to incrementing totalCount
   * (which may drift when items on non-cached pages are updated).
   */
  fetchCount?: () => Promise<number>
}

export interface TableCache<T> {
  /** Ref to pass to VirtualTable for scroll correction */
  ref: React.RefObject<VirtualTableHandle | null>
  /** Fixed height of each row in pixels */
  rowHeight: number
  /** Gap between rows in pixels */
  rowGap: number
  /** Current total count (updated by fetch results and mutations) */
  totalCount: number
  /**
   * Read the live totalCount from the mutable cache state.
   * Unlike `totalCount` (which is a snapshot taken at render time),
   * this function always returns the latest value — including changes
   * made by `upsert()` / `remove()` calls that haven't triggered a
   * re-render yet. Useful when reading the count from a parent
   * component via a ref after an imperative mutation.
   */
  getTotalCount: () => number
  /** Get item at absolute index. Returns undefined if page not yet fetched. */
  getItem: (index: number) => T | undefined
  /**
   * Pass this to VirtualTable.onRangeChange (or spread the cache return
   * value onto VirtualTable) — triggers page fetches for visible pages.
   */
  onRangeChange: (range: { start: number; end: number }) => void
  /**
   * Upsert an item: if an item with the same ID already exists in a cached
   * page it is updated in-place (no position change, no totalCount change).
   * If the ID is known from a previous fetch but not on a cached page,
   * the item is ignored (it's an update to a non-visible item).
   * Otherwise the item is handled based on where it sorts relative to
   * cached pages — inserted surgically within, or deferred to the server
   * if it falls outside the cached range.
   */
  upsert: (item: T) => void
  /**
   * Remove item by ID.
   * If the item is on a cached page, it is spliced out and subsequent
   * contiguous pages are surgically adjusted. If the item was above the
   * viewport, scroll position is corrected to prevent layout shift.
   *
   * ── totalCount ──
   * • Known ID (seen in a fetched page or a previous upsert): decremented
   *   immediately, then reconciled via the debounced `fetchCount`.
   * • Unknown ID: `fetchCount` decides. The cache cannot tell an item on a
   *   never-fetched page from an ID that was never in this result set, and
   *   guessing wrong strands a row it can no longer render. Without
   *   `fetchCount` it falls back to decrementing.
   * • Already removed: ignored. Duplicate removals — a re-delivered event, or
   *   two producers reporting the same change — never shrink the table twice.
   */
  remove: (id: string) => void
  /** Clear all cached pages. Next render will re-suspend. */
  reset: () => void
  /**
   * true when a scroll-triggered page fetch is in-flight.
   * false during the initial Suspense-suspended fetch (Suspense handles that).
   * Use this to show a small loading indicator in the header/footer.
   */
  loading: boolean
}

/* ── Cache state ─────────────────────────────────────────────── */

/** `knownIds` value: the item is in the result set but not on any cached page. */
const PAGE_UNPLACED = -1
/**
 * `knownIds` value: the item was removed. Kept as a tombstone rather than
 * deleted so a repeated `remove()` for the same ID is a no-op — `upsert()`
 * clears it when the item re-enters the result set.
 */
const PAGE_REMOVED = -2

interface CacheState<T> {
  pages: Map<number, T[]>
  totalCount: number
  inflight: Set<number>
  compare: UseTableCacheOptions<T>['compare']
  fetchItems: UseTableCacheOptions<T>['fetchItems']
  fetchCount: UseTableCacheOptions<T>['fetchCount']
  getItemId: UseTableCacheOptions<T>['getItemId']
  /**
   * Tracks every item ID the cache has ever seen in the current result set.
   * The value is the page index where the item was last seen, or one of the
   * `PAGE_UNPLACED` / `PAGE_REMOVED` sentinels. This survives page eviction
   * and is used by `upsert()` to distinguish updates to non-cached items from
   * genuinely new items, and by `remove()` to decide whether the removal
   * affects `totalCount` at all and whether the item was above the viewport
   * for scroll correction.
   */
  knownIds: Map<string, number>
  /** Timer handle for the debounced fetchCount call */
  fetchCountTimer: ReturnType<typeof setTimeout> | null
  /** Last visible range reported by onRangeChange, used for scroll correction decisions */
  lastVisibleRange: { start: number; end: number } | null
  /**
   * Number of upsert events where the item sorted above all cached pages.
   * Reset when the debounced fetchCount response arrives and scroll
   * correction is applied.
   */
  pendingAboveCount: number
}

/* ── The cache lives per hook instance ───────────────────────── */
// Each mounted `useTableCache` owns its pages, `totalCount` and `knownIds`
// outright (see `statesRef` in the hook). Two components that pass the SAME
// key are two independent caches.
//
// They must be. A shared cache means a shared `totalCount` and shared pages,
// while `fetchItems`/`fetchCount` are re-pointed at whichever instance rendered
// most recently — so one instance's rows end up under the other instance's
// count, and the table renders real rows followed by permanent placeholders.
// Only the two instances' *identity* separates them, and the caller's key is
// not an identity: nothing stops a list from being mounted twice (a route
// transition that retains the old tree, a widget mirroring the list beside it).

function createCacheState<T>(
  options: Pick<
    UseTableCacheOptions<T>,
    'fetchItems' | 'fetchCount' | 'compare' | 'getItemId'
  >,
  firstPage: { items: T[]; total: number },
): CacheState<T> {
  const state: CacheState<T> = {
    // Copied, never aliased: `upsert`/`remove` splice this array in place, and
    // the loader's result is handed to every instance that seeds from it.
    pages: new Map([[0, [...firstPage.items]]]),
    totalCount: firstPage.total,
    inflight: new Set(),
    compare: options.compare,
    fetchItems: options.fetchItems,
    fetchCount: options.fetchCount,
    getItemId: options.getItemId,
    knownIds: new Map(),
    fetchCountTimer: null,
    lastVisibleRange: null,
    pendingAboveCount: 0,
  }
  for (const item of firstPage.items) {
    state.knownIds.set(options.getItemId(item), 0)
  }
  return state
}

/* ── Initial-fetch loaders, keyed by dataset ─────────────────── */
// The first render has no pages, so it throws to suspend — and React discards
// the render that threw. NOTHING created in it survives the retry: not a
// `useRef` (the hook state is thrown away with it) and not `useId()` (its
// counter advances on every attempt, so the value differs each time). So the
// one thing that can carry the page-0 fetch across the throw is a module-level
// entry keyed by the dataset, i.e. the caller's key plus the reset iteration.
// Every retry finds the same loader and re-throws the same promise, which is
// what makes it exactly one request instead of a fetch-per-retry loop.
//
// A loader is dropped once a render that read it has COMMITTED (see the effect
// in the hook), not when it is read. Reading is not enough: two instances under
// one Suspense boundary retry together, and if the first to get past the throw
// deleted the entry, the second would start another fetch and suspend the
// boundary again — discarding the first one's state, which then has no loader
// either. That ping-pongs. Holding the result until commit means both seed from
// the same page-0 fetch, and a later mount on the same key still gets fresh
// data because by then the entry is gone.
//
// Commit is the only safe anchor for that — a timer is not, because React may
// yield mid-retry, and a deletion landing in that window is the ping-pong above.
// But a render that never commits never runs the effect either, so a tree
// abandoned mid-load (navigated away, discarded transition) would strand its
// entry forever: a later mount on that key would seed page 0 from an arbitrarily
// old snapshot, and `fetchPage` will not refresh a page it considers complete.
// The grace timer below covers exactly that case — it drops a loader NOTHING has
// seeded from, so it cannot race a retry that is still coming.
//
// A loader carries a result across a throw and nothing more. It is never a
// shared cache: each instance copies the page into its own `CacheState`.

/**
 * How long a settled loader nothing has read is kept. Long enough that React's
 * Suspense retry always beats it; short enough that an abandoned load does not
 * seed a later mount. Also how a FAILED fetch is retired: within the window every
 * render re-throws the recorded failure, so it reaches the error boundary without
 * a fetch per retry, and after it the key is clean, so resetting the boundary (or
 * remounting) tries again instead of re-throwing forever.
 */
const LOADER_GRACE_MS = 1000

interface Loader<T> {
  /** Thrown on every render until the fetch settles. It never rejects: throwing
   *  a rejected promise leaves the Suspense boundary in its fallback forever
   *  (React retries the render, which throws the same rejection, and no error
   *  boundary is ever reached). The failure is recorded below instead, and the
   *  retry throws THAT — which does reach the boundary. */
  promise: Promise<void>
  result: { items: T[]; total: number } | null
  /** Set when the fetch rejected. Re-thrown by every render inside the grace
   *  window, so the boundary sees the error without a fetch per retry. */
  failed: boolean
  error: unknown
  /** Set by the first render that seeds a `CacheState` from `result`. Once true
   *  the grace timer leaves the entry alone: a sibling may still be retrying,
   *  and only the commit effect knows when they are all through. */
  seeded: boolean
  graceTimer: ReturnType<typeof setTimeout> | null
}

const loaders = new Map<string, Loader<any>>()

function resolveLoader<T>(
  loaderKey: string,
  fetchItems: UseTableCacheOptions<T>['fetchItems'],
  pageSize: number,
): Loader<T> {
  const existing = loaders.get(loaderKey)
  if (existing) {
    return existing
  }

  const loader: Loader<T> = {
    promise: undefined as never,
    result: null,
    failed: false,
    error: null,
    seeded: false,
    graceTimer: null,
  }
  loader.promise = fetchItems(0, pageSize)
    .then((result) => {
      loader.result = result
    })
    .catch((error: unknown) => {
      // Recorded, not re-thrown: `promise` has to fulfill so React retries the
      // render, and the retry is what hands the error to the boundary.
      loader.failed = true
      loader.error = error
      console.error(error)
    })
    .finally(() => {
      loader.graceTimer = setTimeout(() => {
        loader.graceTimer = null
        // Identity-checked: the entry may already have been retired at commit
        // and replaced by a newer mount's loader for the same key.
        if (loaders.get(loaderKey) === loader && !loader.seeded) {
          loaders.delete(loaderKey)
        }
      }, LOADER_GRACE_MS)
    })
  loaders.set(loaderKey, loader)
  return loader
}

function retireLoader(loaderKey: string) {
  const loader = loaders.get(loaderKey)
  if (!loader) {
    return
  }
  if (loader.graceTimer) {
    clearTimeout(loader.graceTimer)
    loader.graceTimer = null
  }
  loaders.delete(loaderKey)
}

/* ── One mounted instance per key ────────────────────────────── */
// A key names one dataset for one mounted instance. Caches are per instance, so
// a duplicate key no longer corrupts anything — but the page-0 fetch above is
// shared per key, so two instances whose options differ can seed from the same
// first page. Which of them owns that fetch is not knowable from inside a render
// (nothing survives the throw to identify an instance), so instead every
// instance that finds the key already mounted refetches page 0 through its OWN
// `fetchItems` after mounting: whoever seeded from a foreign page overwrites it,
// and whoever seeded from their own pays one redundant request. The library
// cannot tell a legitimate duplicate from a mistake, so it also says so once and
// lets the caller decide.

const mountedKeys = new Map<string, number>()
const warnedKeys = new Set<string>()

/* ── Hook ────────────────────────────────────────────────────── */

export type CacheKey = string | number | (string | number)[]

export function useTableCache<T>(
  key: CacheKey,
  options: UseTableCacheOptions<T>,
): TableCache<T> {
  const {
    pageSize,
    rowHeight,
    rowGap = 0,
    getItemId,
    compare,
    fetchItems,
    fetchCount,
  } = options
  const rowStride = rowHeight + rowGap

  // ── Stable wrappers for user-supplied option functions ────────
  // Use refs instead of useEffectEvent because these functions may be
  // called during the render phase (e.g. via urql's useState updater
  // in subscription handlers). useEffectEvent throws when called
  // during rendering.
  const getItemIdRef = useRef(getItemId)
  getItemIdRef.current = getItemId
  const stableGetItemId = useCallback((item: T) => getItemIdRef.current(item), [])
  const compareRef = useRef(compare)
  compareRef.current = compare
  const stableCompare = useCallback((a: T, b: T) => compareRef.current(a, b), [])

  const [, forceRender] = useState(0)
  const [iteration, setIteration] = useState(0)
  const rerender = useCallback(() => {
    forceRender((c) => c + 1)
  }, [])

  const normalizedKey = Array.isArray(key) ? key.join('-') : String(key)
  const activeKey = [normalizedKey, iteration].join('-')

  // ── This instance's caches, one per dataset it has held ────────
  // Keyed by `activeKey` rather than a single slot so a key change can be
  // rendered concurrently: the urgent render keeps showing the old dataset
  // (its cache is still here, with data) while the deferred render switches to
  // the new one and suspends. Only the two most recent are kept — anything
  // older cannot be rendered again, and holding its pages would be a leak.
  const statesRef = useRef<Map<string, CacheState<T>>>(undefined as never)
  statesRef.current ??= new Map()
  const states = statesRef.current

  let currentCache = states.get(activeKey)

  if (!currentCache) {
    // ── Suspense: throw until page 0 has landed ──────────────────
    const loader = resolveLoader<T>(activeKey, fetchItems, pageSize)
    if (loader.failed) {
      // Reaches the nearest error boundary. The entry survives the grace window
      // so retries inside it re-throw instead of refetching; once it expires the
      // key is clean, and resetting the boundary (or remounting) tries again.
      throw loader.error
    }
    if (!loader.result) {
      throw loader.promise
    }
    loader.seeded = true

    currentCache = createCacheState<T>(
      { fetchItems, fetchCount, compare, getItemId },
      loader.result,
    )

    states.set(activeKey, currentCache)
    while (states.size > 2) {
      const oldest = states.keys().next().value as string
      const evicted = states.get(oldest)
      if (evicted?.fetchCountTimer) {
        clearTimeout(evicted.fetchCountTimer)
      }
      states.delete(oldest)
    }
  }

  // The option closures are recreated on every render and capture the current
  // filter/sort, so the cache always calls the latest ones.
  currentCache.fetchItems = fetchItems
  currentCache.fetchCount = fetchCount
  currentCache.compare = compare
  currentCache.getItemId = getItemId

  // Keep a ref so mutation callbacks always access the current cache
  const cacheRef = useRef(currentCache)
  cacheRef.current = currentCache

  // Ref to the VirtualTable imperative handle (for scroll correction)
  const tableRef = useRef<VirtualTableHandle | null>(null)

  // ── Refetch page 0 unconditionally ─────────────────────────────
  // Unlike fetchPage(), this ignores "already cached" and "terminal page": the
  // point is to REPLACE a page 0 this instance did not fetch itself (see the
  // duplicate-key effect below). Pages after 0 are left alone — a seeded cache
  // has none, and a retained one fetched them with this instance's own options.
  const refetchFirstPage = useCallback(() => {
    const c = cacheRef.current
    if (c.inflight.has(0)) {
      return
    }
    c.inflight.add(0)

    c.fetchItems(0, pageSize).then((result) => {
      if (cacheRef.current === c) {
        c.pages.set(0, result.items)
        c.totalCount = result.total
        c.inflight.delete(0)
        for (const item of result.items) {
          c.knownIds.set(c.getItemId(item), 0)
        }
        rerender()
      }
    })
  }, [pageSize, rerender])

  // ── Duplicate key: reseed page 0, and warn once ────────────────
  useEffect(() => {
    const count = (mountedKeys.get(normalizedKey) ?? 0) + 1
    mountedKeys.set(normalizedKey, count)

    if (count > 1) {
      // This instance mounted into a key someone else already holds, so its
      // page 0 may have come from the other one's `fetchItems` — a different
      // filter or sort, under that filter's `total`. Nothing later repairs it:
      // fetchPage() treats a complete page as done. Refetch it here.
      refetchFirstPage()

      if (process.env.NODE_ENV !== 'production' && !warnedKeys.has(normalizedKey)) {
        warnedKeys.add(normalizedKey)
        console.warn(
          `[useTableCache] the key "${normalizedKey}" is mounted ${count} times. ` +
            'A key names one dataset for one mounted instance. Give each instance ' +
            'its own key (append a row id, or the component instance id). Their ' +
            'caches are independent, but the first page fetched for a key is ' +
            'shared, so each extra instance has to refetch page 0 to be sure it ' +
            'is looking at its own filter and sort.',
        )
      }
    }

    return () => {
      const left = (mountedKeys.get(normalizedKey) ?? 1) - 1
      if (left > 0) {
        mountedKeys.set(normalizedKey, left)
      } else {
        mountedKeys.delete(normalizedKey)
        warnedKeys.delete(normalizedKey)
      }
    }
  }, [normalizedKey, refetchFirstPage])

  // ── Retire the loader for the dataset now on screen ────────────
  // Effects only run once a render has committed, which is exactly the point
  // this instance no longer needs the loader — and late enough that every
  // sibling retrying alongside it has seeded from the same page-0 fetch.
  useEffect(() => {
    retireLoader(activeKey)
  }, [activeKey])

  // ── Drop pending timers on unmount ─────────────────────────────
  // The caches themselves need no cleanup: they hang off this instance's ref
  // and are collected with it. Only the debounce timer outlives a render.
  useEffect(
    () => () => {
      for (const state of states.values()) {
        if (state.fetchCountTimer) {
          clearTimeout(state.fetchCountTimer)
          state.fetchCountTimer = null
        }
      }
    },
    [states],
  )

  // ── Fetch a page (non-blocking, for scroll-triggered loads) ────
  const fetchPage = useCallback(
    (pageIndex: number) => {
      const c = cacheRef.current
      if (c.inflight.has(pageIndex)) {
        return
      }

      const existingPage = c.pages.get(pageIndex)
      if (existingPage) {
        // Full page — already fetched
        if (existingPage.length >= pageSize) {
          return
        }
        // Legitimate last page of the dataset — no more items to fetch
        if (pageIndex * pageSize + pageSize > c.totalCount) {
          return
        }
      }

      const offset = pageIndex * pageSize
      c.inflight.add(pageIndex)

      c.fetchItems(offset, pageSize).then((result) => {
        if (cacheRef.current === c) {
          c.pages.set(pageIndex, result.items)
          c.totalCount = result.total
          c.inflight.delete(pageIndex)
          for (const item of result.items) {
            c.knownIds.set(c.getItemId(item), pageIndex)
          }
          rerender()
        }
      })
    },
    [pageSize, rerender],
  )

  // ── getItem ────────────────────────────────────────────────────
  const getItem = useCallback(
    (index: number): T | undefined => {
      const c = cacheRef.current
      const pageIndex = Math.floor(index / pageSize)
      const page = c.pages.get(pageIndex)
      if (!page) {
        return undefined
      }
      const offsetInPage = index - pageIndex * pageSize
      return page[offsetInPage]
    },
    [pageSize],
  )

  // ── fetchVisibleRange ─────────────────────────────────────────
  // Fetch every page overlapping the last reported visible range.
  // Also called after upsert()/remove() mutate the page structure:
  // a surgical shift/pull that hits a gap can leave a visible page
  // short (or evicted), and in a static viewport no scroll or resize
  // will re-trigger onRangeChange to repair it. fetchPage's guards
  // (inflight, full page, terminal page) make this a no-op when
  // nothing needs refilling.
  const fetchVisibleRange = useCallback(() => {
    const c = cacheRef.current
    const range = c.lastVisibleRange
    if (!range || c.totalCount === 0) {
      return
    }

    const startPage = Math.floor(range.start / pageSize)
    const endPage = Math.floor(Math.min(range.end, c.totalCount - 1) / pageSize)

    for (let p = startPage; p <= endPage; p++) {
      fetchPage(p)
    }
  }, [pageSize, fetchPage])

  // ── onRangeChange ─────────────────────────────────────────────
  const onRangeChange = useCallback(
    (range: { start: number; end: number }) => {
      cacheRef.current.lastVisibleRange = range
      fetchVisibleRange()
    },
    [fetchVisibleRange],
  )

  // ── debounced fetchCount ────────────────────────────────────────
  const debouncedFetchCount = useCallback(() => {
    const c = cacheRef.current
    if (!c.fetchCount) {
      return
    }

    if (c.fetchCountTimer) {
      clearTimeout(c.fetchCountTimer)
    }

    c.fetchCountTimer = setTimeout(() => {
      const current = cacheRef.current
      current.fetchCountTimer = null

      const oldCount = current.totalCount
      const pending = current.pendingAboveCount

      current.fetchCount?.().then((total) => {
        if (cacheRef.current === current) {
          const countDelta = total - oldCount
          // Cap scroll correction at pendingAboveCount — some of
          // the delta may be from items inserted below the viewport.
          const aboveAdjustment = Math.min(pending, Math.max(0, countDelta))

          current.pendingAboveCount = 0
          current.totalCount = total

          if (aboveAdjustment > 0) {
            tableRef.current?.scrollBy(aboveAdjustment * rowStride)
          }

          rerender()
        }
      })
    }, 150)
  }, [rerender, rowStride])

  // ── upsert (sort-aware insert or in-place update) ──────────────
  const upsert = useCallback(
    (item: T) => {
      const c = cacheRef.current
      const id = stableGetItemId(item)

      // ── Case 1: existing item on cached page → update in-place
      for (const [, page] of c.pages) {
        const idx = page.findIndex((p) => stableGetItemId(p) === id)
        if (idx !== -1) {
          page[idx] = item
          rerender()
          return
        }
      }

      // ── Case 2: known ID on a non-cached page → skip
      // A tombstoned ID is not known: the item left the set and is now
      // re-entering it, so it counts as new below.
      const knownPage = c.knownIds.get(id)
      if (knownPage !== undefined && knownPage !== PAGE_REMOVED) {
        return
      }

      // ── Unknown ID → genuinely new to this result set ──────────
      c.knownIds.set(id, PAGE_UNPLACED)

      const sortedPageIndices = [...c.pages.keys()].sort((a, b) => a - b)

      if (sortedPageIndices.length === 0) {
        // No cached pages at all — just query count
        if (c.fetchCount) {
          debouncedFetchCount()
        } else {
          c.totalCount += 1
        }
        rerender()
        return
      }

      const firstPageIndex = sortedPageIndices[0]
      const lastPageIndex = sortedPageIndices[sortedPageIndices.length - 1]
      const firstPage = c.pages.get(firstPageIndex)!
      const lastPage = c.pages.get(lastPageIndex)!

      // ── Case 4: sorts before first cached item AND there are
      //    uncached pages before it → item is above viewport
      if (
        firstPageIndex > 0 &&
        firstPage.length > 0 &&
        stableCompare(item, firstPage[0]) < 0
      ) {
        c.pendingAboveCount++
        if (c.fetchCount) {
          debouncedFetchCount()
        } else {
          c.totalCount += 1
          // Without fetchCount, apply scroll correction immediately
          tableRef.current?.scrollBy(rowStride)
        }
        rerender()
        return
      }

      // ── Case 5: sorts after last cached item
      if (
        lastPage.length > 0 &&
        stableCompare(item, lastPage[lastPage.length - 1]) > 0
      ) {
        // Check if the last cached page is the terminal page of the
        // dataset. If so, append directly — there are no unseen items
        // between the last cached item and the new one.
        const isTerminalPage =
          lastPageIndex * pageSize + lastPage.length >= c.totalCount

        if (isTerminalPage) {
          lastPage.push(item)
          c.knownIds.set(id, lastPageIndex)
          surgicalShift(c, lastPageIndex, pageSize)
          c.totalCount += 1

          if (c.fetchCount) {
            debouncedFetchCount()
          }
        } else {
          // Not the terminal page → item is below viewport, defer
          if (c.fetchCount) {
            debouncedFetchCount()
          } else {
            c.totalCount += 1
          }
        }

        rerender()
        return
      }

      // ── Case 3 / 6: try to insert within a cached page ─────────
      let inserted = false
      let insertedAtIndex: number | null = null

      for (const pageIndex of sortedPageIndices) {
        const page = c.pages.get(pageIndex)!
        if (page.length === 0) {
          // Empty page (e.g. 0→1 transition) — insert directly
          page.push(item)
          c.knownIds.set(id, pageIndex)
          insertedAtIndex = pageIndex * pageSize
          inserted = true
          break
        }

        const firstItem = page[0]
        const lastItem = page[page.length - 1]

        // Item sorts before first item of this page
        if (stableCompare(item, firstItem) <= 0) {
          page.unshift(item)
          c.knownIds.set(id, pageIndex)
          surgicalShift(c, pageIndex, pageSize)
          insertedAtIndex = pageIndex * pageSize
          inserted = true
          break
        }

        // Item sorts within this page
        if (stableCompare(item, lastItem) <= 0) {
          // Binary search for insertion point
          let lo = 0
          let hi = page.length
          while (lo < hi) {
            const mid = (lo + hi) >>> 1
            if (stableCompare(item, page[mid]) <= 0) {
              hi = mid
            } else {
              lo = mid + 1
            }
          }
          page.splice(lo, 0, item)
          c.knownIds.set(id, pageIndex)
          surgicalShift(c, pageIndex, pageSize)
          insertedAtIndex = pageIndex * pageSize + lo
          inserted = true
          break
        }
      }

      if (inserted) {
        // ── Case 3: definitively new, increment immediately
        c.totalCount += 1

        // Scroll correction: if the insert is at or above the first
        // visible row, the visible content shifted down by 1 position.
        // Use scrollTop (not visibleRange which includes overscan).
        const scrollTop = tableRef.current?.scrollTop ?? 0
        const firstVisibleRow = Math.floor(scrollTop / rowStride)
        if (insertedAtIndex !== null && insertedAtIndex <= firstVisibleRow) {
          tableRef.current?.scrollBy(rowStride)
        }

        // Trigger debounced fetchCount for drift correction
        if (c.fetchCount) {
          debouncedFetchCount()
        }

        // Self-heal: surgicalShift invalidates the pages past a gap;
        // if any of them were visible, refill without waiting for a
        // scroll-triggered onRangeChange.
        fetchVisibleRange()
      } else {
        // ── Case 6: falls in a gap between cached pages
        // Determine if above or below visible range for scroll correction
        const visibleStart = c.lastVisibleRange?.start ?? 0
        const firstVisiblePage = Math.floor(visibleStart / pageSize)

        // Check if the item would be above the visible range
        // by checking against the first visible page's first item
        const firstVisiblePageData = c.pages.get(firstVisiblePage)
        if (
          firstVisiblePageData &&
          firstVisiblePageData.length > 0 &&
          stableCompare(item, firstVisiblePageData[0]) < 0
        ) {
          c.pendingAboveCount++
        }

        if (c.fetchCount) {
          debouncedFetchCount()
        } else {
          c.totalCount += 1
        }
      }

      rerender()
    },
    [rerender, debouncedFetchCount, pageSize, rowStride, fetchVisibleRange],
  )

  // ── remove ─────────────────────────────────────────────────────
  const remove = useCallback(
    (id: string) => {
      const c = cacheRef.current
      const lastKnownPage = c.knownIds.get(id)

      // Already gone. A second removal of the same ID would shrink the table
      // by one more row than actually left it — the rows are still cached, so
      // the count is what decides how many of them the table renders.
      if (lastKnownPage === PAGE_REMOVED) {
        return
      }

      c.knownIds.set(id, PAGE_REMOVED)

      let removedAbsoluteIndex: number | null = null

      for (const [pageIndex, page] of c.pages) {
        const idx = page.findIndex((item) => stableGetItemId(item) === id)
        if (idx !== -1) {
          removedAbsoluteIndex = pageIndex * pageSize + idx
          page.splice(idx, 1)
          surgicalPull(c, pageIndex, pageSize)
          break
        }
      }

      if (lastKnownPage !== undefined) {
        // Seen in this result set → the count is definitively one lower.
        c.totalCount = Math.max(0, c.totalCount - 1)
        // Drift correction, as after a definitive insert in upsert().
        if (c.fetchCount) {
          debouncedFetchCount()
        }
      } else if (c.fetchCount) {
        // Never seen: either an item on a never-fetched page (the count really
        // did drop) or an ID that was never in this filtered result set — a
        // subscription pushing changes the filter would have excluded. The
        // cache cannot tell them apart, and decrementing on the second case
        // hides a row it still holds, so let the server settle it.
        debouncedFetchCount()
      } else {
        c.totalCount = Math.max(0, c.totalCount - 1)
      }

      // ── Scroll correction: was the item at or above the viewport?
      // Use scrollTop (not visibleRange which includes overscan).
      const scrollTop = tableRef.current?.scrollTop ?? 0
      const firstVisibleRow = Math.floor(scrollTop / rowStride)

      if (removedAbsoluteIndex !== null) {
        // Item was on a cached page — use exact position
        if (removedAbsoluteIndex <= firstVisibleRow) {
          tableRef.current?.scrollBy(-rowStride)
        }
      } else if (lastKnownPage !== undefined && lastKnownPage >= 0) {
        // Item was known but not on a cached page — use last-known page
        const firstVisiblePage = Math.floor(firstVisibleRow / pageSize)
        if (lastKnownPage < firstVisiblePage) {
          tableRef.current?.scrollBy(-rowStride)
        }
      }

      // Self-heal: surgicalPull leaves the page short when the next
      // page isn't cached (the client never holds the backfill row).
      fetchVisibleRange()

      rerender()
    },
    [rerender, debouncedFetchCount, pageSize, rowStride, fetchVisibleRange],
  )

  // ── reset ──────────────────────────────────────────────────────
  const reset = useCallback(() => {
    const c = cacheRef.current
    if (c.fetchCountTimer) {
      clearTimeout(c.fetchCountTimer)
      c.fetchCountTimer = null
    }
    // Scroll back to top — the old offset is meaningless after a full reset
    tableRef.current?.scrollTo(0)
    setIteration((iteration) => iteration + 1)
    rerender()
  }, [rerender])

  const getTotalCount = useCallback(() => cacheRef.current.totalCount, [])

  const totalCount = currentCache.totalCount
  const loading = currentCache.inflight.size > 0

  return useMemo(
    () => ({
      ref: tableRef,
      rowHeight,
      rowGap,
      totalCount,
      getTotalCount,
      getItem,
      onRangeChange,
      upsert,
      remove,
      reset,
      loading,
    }),
    [
      tableRef,
      rowHeight,
      rowGap,
      totalCount,
      getTotalCount,
      getItem,
      onRangeChange,
      upsert,
      remove,
      reset,
      loading,
    ],
  )
}

/* ── Helpers ──────────────────────────────────────────────────── */

/**
 * After inserting an item into a page (which now has pageSize + 1 items),
 * cascade the overflow through subsequent contiguous cached pages.
 * Each page pops its last item and unshifts it onto the next page.
 * The last contiguous page is truncated to pageSize.
 *
 * If a gap is encountered (next page index not cached), all cached
 * pages after the gap are invalidated (they can't be surgically fixed).
 */
function surgicalShift<T>(
  cache: CacheState<T>,
  pageIndex: number,
  pageSize: number,
) {
  let currentPage = cache.pages.get(pageIndex)
  if (!currentPage || currentPage.length <= pageSize) {
    return
  }

  let nextIndex = pageIndex + 1
  while (currentPage.length > pageSize) {
    const overflow = currentPage.pop()!

    const nextPage = cache.pages.get(nextIndex)
    if (!nextPage) {
      // No next page cached — seed one with the overflow item so
      // getItem() can address it immediately (avoids skeleton flash).
      // fetchPage() will re-fetch the full page when scrolling reaches it.
      cache.pages.set(nextIndex, [overflow])
      cache.knownIds.set(cache.getItemId(overflow), nextIndex)
      // Invalidate any cached pages beyond the seeded page (they're shifted)
      for (const key of cache.pages.keys()) {
        if (key > nextIndex) {
          cache.pages.delete(key)
        }
      }
      return
    }

    nextPage.unshift(overflow)
    // Update the knownIds page index for the shifted item
    cache.knownIds.set(cache.getItemId(overflow), nextIndex)

    currentPage = nextPage
    nextIndex++
  }

  // The last contiguous page now has pageSize + 1 items if we
  // didn't hit a gap — truncate it
  if (currentPage.length > pageSize) {
    currentPage.pop()
  }
}

/**
 * After removing an item from a page (which now has pageSize - 1 items),
 * pull the first item from each subsequent contiguous cached page to
 * fill the gap. The last contiguous page shrinks by 1.
 *
 * If a gap is encountered (next page index not cached), all cached
 * pages after the gap are invalidated (they can't be surgically fixed).
 */
function surgicalPull<T>(
  cache: CacheState<T>,
  pageIndex: number,
  pageSize: number,
) {
  let currentPage = cache.pages.get(pageIndex)
  if (!currentPage) {
    return
  }

  let currentIndex = pageIndex
  while (currentPage.length < pageSize) {
    const nextIndex = currentIndex + 1
    const nextPage = cache.pages.get(nextIndex)
    if (!nextPage || nextPage.length === 0) {
      // Gap or empty page: invalidate all cached pages after this point
      for (const key of cache.pages.keys()) {
        if (key > currentIndex) {
          cache.pages.delete(key)
        }
      }
      return
    }

    const pulled = nextPage.shift()!
    currentPage.push(pulled)
    // Update the knownIds page index for the pulled item
    cache.knownIds.set(cache.getItemId(pulled), currentIndex)

    currentPage = nextPage
    currentIndex = nextIndex
  }
}
