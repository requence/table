import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'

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
   *
   * It has to order rows exactly as `fetchItems` returns them, tiebreaker
   * included: where the server breaks ties (say on the ID, in the sort
   * direction), so must this — either here or with `tieBreak`. Two different rows comparing as 0 have no
   * position the cache can derive, so a new one is placed before its equals,
   * which is only right by accident. In development the cache checks every
   * fetched page against the comparator and warns once when they disagree.
   */
  compare: (a: T, b: T) => number
  /**
   * Order of rows that `compare` treats as equal. Has to match the last
   * `ORDER BY` term of the server.
   *
   * • `'asc'` / `'desc'`: by `getItemId`, compared as strings by code unit —
   *   the order of a `uuid` column or a text column with a binary collation.
   * • a function: any other order, for instance numeric IDs or a collation
   *   that sorts differently from JavaScript's `<`.
   *
   * There is no default, because the cache cannot know the server's
   * direction. Without it `compare` alone has to leave no ties.
   */
  tieBreak?: 'asc' | 'desc' | ((a: T, b: T) => number)
  /**
   * Fetch a page of data. Called automatically when the visible range
   * enters an unfetched page. Must return the items and the total count.
   *
   * ── Suspense behavior ──
   * • First call (no cached pages): the returned promise is THROWN
   *   → component suspends → Suspense fallback is shown.
   * • Subsequent calls (at least one page cached): non-blocking
   *   → cache.loading becomes true → skeleton rows shown for missing indices.
   *
   * ── Abort ──
   * `options.signal` is aborted when the page has been scrolled far out of
   * view before the response arrived, on `reset()` and on unmount. Passing it
   * on to the request is optional: a response that arrives anyway is used.
   */
  fetchItems: (
    offset: number,
    limit: number,
    options: { signal: AbortSignal },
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
  /**
   * Longest time, in milliseconds, a pushed change may arrive after a page
   * response that already contains it (default: 250).
   *
   * Pages and pushed changes travel separately, so a page fetched just before
   * a change is pushed may or may not include it — and applying the change to
   * a page that already has it shifts its rows twice. A page that settled
   * within this window is therefore not trusted when a change arrives that
   * moves rows or touches one of its own: it is refetched instead. Once a page
   * is older than this, changes are applied to it without a request.
   *
   * Raise it if your change events can trail the database by more than the
   * default; 0 turns the check off.
   */
  eventLag?: number
  /**
   * Most pages kept in memory (default: `Infinity`, every page is kept).
   * Beyond that, the pages furthest from the visible rows are released and
   * fetched again when scrolled back to. The first page and the visible ones
   * are always kept.
   *
   * Released pages leave a gap, and a pushed row cannot be placed with
   * certainty across a gap — the visible pages behind one are then refetched
   * instead.
   */
  maxPages?: number
}

/** What a pushed change may bring along. */
export interface MutationOptions {
  /**
   * Total row count of the result set after this change, if the event
   * carries it. Replaces the cache's own bookkeeping and the `fetchCount`
   * request the change would otherwise cause.
   */
  total?: number
}
// `upsert` and `remove` also accept a number in place of these options and
// ignore it, so they can still be handed to an iterator, which passes the
// index: `items.forEach(cache.upsert)`.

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
   * ID of the item at an absolute index, undefined if it is not cached.
   * VirtualTable uses it as the row's React key (wired up by spreading the
   * cache), so a row keeps its DOM and local state when rows above it change.
   */
  getRowKey: (index: number) => string | undefined
  /**
   * Pass this to VirtualTable.onRangeChange (or spread the cache return
   * value onto VirtualTable) — triggers page fetches for visible pages.
   */
  onRangeChange: (range: { start: number; end: number }) => void
  /**
   * Upsert an item.
   * • On a cached page: replaced in place while it still sorts where it
   *   stands, otherwise moved to its new position (no totalCount change).
   * • Known from a previous fetch but not on a cached page: placed if it now
   *   sorts within the cached rows; cached pages its old position may have
   *   shifted are refetched.
   * • New to the result set: inserted where it sorts within the cached rows,
   *   or deferred to the server if it falls outside them.
   *
   * Where the position cannot be derived — the row sorts into a gap between
   * cached pages, or came from a page the cache does not hold — the cached
   * pages it may have shifted keep rendering and are refetched.
   */
  upsert: (item: T, options?: MutationOptions | number) => void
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
  remove: (id: string, options?: MutationOptions | number) => void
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

const DEFAULT_EVENT_LAG_MS = 250
/**
 * While the rows on screen pass faster than this many milliseconds per
 * viewport, pages are not asked for: they would be gone before they arrive.
 */
const SCROLL_SETTLE_MS = 100

interface CacheState<T> {
  pages: Map<number, T[]>
  totalCount: number
  inflight: Set<number>
  /** The abort handle of every page request `fetchPage` has in flight */
  requests: Map<number, AbortController>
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
   * When each page's rows were last taken from the server as they are, on the
   * clock the hook passes in. A change pushed shortly after may already be in
   * them (see `eventLag`).
   */
  settledAt: Map<number, number>
  /** When `totalCount` was last taken from the server, on the same clock */
  countSettledAt: number
  /**
   * Pages whose rows may no longer sit at the offsets the server has them at:
   * a row was placed by guess, or a row the cache does not hold moved or left
   * somewhere above them. They keep rendering what they have and are refetched
   * while visible (`fetchPage` ignores its "already complete" guards for them).
   *
   * Until then nothing is derived from them. A position is only ever worked
   * out against pages that are not stale; a stale page counts as a gap.
   */
  stale: Set<number>
  /**
   * In-flight pages a mutation has overtaken. Their response describes offsets
   * from before (or halfway through) that mutation, so it cannot be trusted to
   * replace what the cache has worked out since.
   */
  dirtyInflight: Set<number>
  /**
   * Rows that entered the result set outside the cached rows while `fetchCount`
   * is in charge of the count: `totalCount` does not include them until the
   * server answers. Until then the dataset is at least this much longer than
   * `totalCount` says, which matters wherever the cache asks itself whether
   * its last row is the dataset's last row.
   */
  uncounted: number
  /**
   * Advances every time a mutation asks for the server count. A count request
   * that was already on its way then answers for a state that has passed.
   */
  countGeneration: number
  /**
   * Number of row counts taken from pushed changes (`MutationOptions.total`).
   * A page request sent before the latest of them answers with an older count.
   */
  eventTotals: number
  /** Development only: the "page is not in `compare` order" warning was issued */
  warnedUnsorted: boolean
  /** Development only: the "`compare` leaves ties" warning was issued */
  warnedTies: boolean
}

/** What a mutation asks of the hook once the pages are rearranged. */
interface MutationOutcome {
  /** Rows to scroll by so the rows on screen stay where they are */
  scrollRows: number
  /** Whether the server count is worth asking for */
  recount: boolean
  /**
   * Lowest page whose rows the mutation moved or may have moved; Infinity if
   * it moved none. Pages before it are as they were.
   */
  from: number
  /**
   * Rows whose slot now shows something else, as absolute indices (`end`
   * exclusive, Infinity when every row behind `start` may have moved); null
   * if none did. Decides whether the change is worth a render.
   */
  changed: { start: number; end: number } | null
}

/** Where a row sorts among the cached rows. */
interface Placement {
  pageIndex: number
  idx: number
  /**
   * false when the row sorts before the first row of a page whose predecessor
   * is not cached: it belongs either right there or anywhere in the gap.
   */
  exact: boolean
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
  now: number,
): CacheState<T> {
  const state: CacheState<T> = {
    // Copied, never aliased: `upsert`/`remove` splice this array in place, and
    // the loader's result is handed to every instance that seeds from it.
    pages: new Map([[0, [...firstPage.items]]]),
    totalCount: firstPage.total,
    inflight: new Set(),
    requests: new Map(),
    compare: options.compare,
    fetchItems: options.fetchItems,
    fetchCount: options.fetchCount,
    getItemId: options.getItemId,
    knownIds: new Map(),
    fetchCountTimer: null,
    lastVisibleRange: null,
    settledAt: new Map([[0, now]]),
    countSettledAt: now,
    stale: new Set(),
    dirtyInflight: new Set(),
    uncounted: 0,
    countGeneration: 0,
    eventTotals: 0,
    warnedUnsorted: false,
    warnedTies: false,
  }
  for (const item of firstPage.items) {
    state.knownIds.set(options.getItemId(item), 0)
  }
  warnIfUnsorted(state, firstPage.items)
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
  /** When `result` arrived, on the clock the cache uses */
  settledAt: number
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

/** For the requests nothing ever aborts: the shared first page and its refetch. */
const NEVER_ABORTED = new AbortController().signal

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
    settledAt: 0,
    failed: false,
    error: null,
    seeded: false,
    graceTimer: null,
  }
  loader.promise = fetchItems(0, pageSize, { signal: NEVER_ABORTED })
    .then((result) => {
      loader.result = result
      loader.settledAt = performance.now()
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
    tieBreak,
    fetchItems,
    fetchCount,
    eventLag = DEFAULT_EVENT_LAG_MS,
    maxPages = Infinity,
  } = options
  const compare = tieBreak
    ? withTieBreak(options.compare, getItemId, tieBreak)
    : options.compare
  const rowStride = rowHeight + rowGap

  const [, forceRender] = useState(0)
  const [iteration, setIteration] = useState(0)
  const rerender = useCallback(() => {
    forceRender((c) => c + 1)
  }, [])

  // ── One render per frame for pushed changes ────────────────────
  // A burst of subscription events mutates the cache as often as it likes;
  // the table only has to show the outcome. The render is flushed inside the
  // frame callback so it is painted together with the scroll correction the
  // mutations applied, never one frame behind it.
  const frameRef = useRef<number | null>(null)
  const scheduleRender = useCallback(() => {
    if (typeof requestAnimationFrame !== 'function') {
      rerender()
      return
    }
    frameRef.current ??= requestAnimationFrame(() => {
      frameRef.current = null
      flushSync(rerender)
    })
  }, [rerender])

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
      loader.settledAt,
    )

    states.set(activeKey, currentCache)
    while (states.size > 2) {
      const oldest = states.keys().next().value as string
      const evicted = states.get(oldest)
      if (evicted?.fetchCountTimer) {
        clearTimeout(evicted.fetchCountTimer)
      }
      for (const controller of evicted?.requests.values() ?? []) {
        controller.abort()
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

    c.fetchItems(0, pageSize, { signal: NEVER_ABORTED }).then(
      (result) => {
        if (cacheRef.current === c) {
          c.pages.set(0, result.items)
          c.totalCount = result.total
          c.inflight.delete(0)
          c.dirtyInflight.delete(0)
          c.stale.delete(0)
          c.settledAt.set(0, performance.now())
          c.countSettledAt = performance.now()
          for (const item of result.items) {
            c.knownIds.set(c.getItemId(item), 0)
          }
          rerender()
        }
      },
      (error: unknown) => {
        // Free the page, or nothing could ever fetch it again. It may still
        // hold another instance's rows, so it is refetched when next asked for.
        failPage(c, 0)
        c.stale.add(0)
        if (cacheRef.current === c) {
          rerender()
        }
        throw error
      },
    )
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

  // Timer that asks for the visible pages once a fast scroll has settled
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Where the visible rows started when `onRangeChange` last reported, and when
  const lastRangeRef = useRef<{ start: number; at: number } | null>(null)

  // ── Drop pending timers and requests on unmount ────────────────
  // The caches themselves need no cleanup: they hang off this instance's ref
  // and are collected with it. Timers, a scheduled frame and page requests
  // outlive a render.
  useEffect(
    () => () => {
      for (const state of states.values()) {
        if (state.fetchCountTimer) {
          clearTimeout(state.fetchCountTimer)
          state.fetchCountTimer = null
        }
        for (const controller of state.requests.values()) {
          controller.abort()
        }
      }
      if (settleTimerRef.current) {
        clearTimeout(settleTimerRef.current)
        settleTimerRef.current = null
      }
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = null
      }
    },
    [states],
  )

  // `fetchPage` and `fetchVisibleRange` call each other: a response that a
  // mutation overtook has to be asked for again. The ref breaks the cycle.
  const fetchVisibleRangeRef = useRef<() => void>(() => {})

  // ── Fetch a page (non-blocking, for scroll-triggered loads) ────
  const fetchPage = useCallback(
    (pageIndex: number) => {
      const c = cacheRef.current
      if (!needsFetch(c, pageIndex, pageSize)) {
        return
      }

      const offset = pageIndex * pageSize
      const controller = new AbortController()
      const totalsSeen = c.eventTotals
      c.inflight.add(pageIndex)
      c.requests.set(pageIndex, controller)
      const release = () => {
        if (c.requests.get(pageIndex) === controller) {
          c.requests.delete(pageIndex)
        }
      }

      c.fetchItems(offset, pageSize, { signal: controller.signal }).then(
        (result) => {
          release()
          if (cacheRef.current === c) {
            const overtaken = settlePage(
              c,
              pageIndex,
              result,
              pageSize,
              performance.now(),
              totalsSeen,
            )
            const range = c.lastVisibleRange
            if (range) {
              evictPages(
                c,
                Math.floor(range.start / pageSize),
                Math.floor(range.end / pageSize),
                maxPages,
              )
            }
            rerender()
            if (overtaken) {
              // Still stale; ask again if it is still on screen.
              fetchVisibleRangeRef.current()
            }
          }
        },
        (error: unknown) => {
          // Either way the page has to be free to be asked for again; left
          // in flight it would show placeholders for good.
          release()
          failPage(c, pageIndex)
          if (cacheRef.current === c) {
            rerender()
          }
          if (!controller.signal.aborted) {
            // A real failure. It is not retried here — that would loop while
            // the server is down — but by the next scroll or pushed change
            // that finds the page on screen. Re-thrown so it is reported the
            // way it always was, as an unhandled rejection.
            throw error
          }
          // Aborted because its rows were scrolled away. They may be back on
          // screen by now — but not while the rows are still flying by: the
          // settle timer asks for what is on screen once they stop.
          if (cacheRef.current === c && !settleTimerRef.current) {
            fetchVisibleRangeRef.current()
          }
        },
      )
    },
    [pageSize, rerender, maxPages],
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

  const getRowKey = useCallback(
    (index: number) => {
      const item = getItem(index)
      return item === undefined ? undefined : cacheRef.current.getItemId(item)
    },
    [getItem],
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
  fetchVisibleRangeRef.current = fetchVisibleRange

  // ── onRangeChange ─────────────────────────────────────────────
  const onRangeChange = useCallback(
    (range: { start: number; end: number }) => {
      const c = cacheRef.current
      const now = performance.now()
      const fast = isFastScroll(
        lastRangeRef.current,
        range,
        now,
        SCROLL_SETTLE_MS,
      )
      lastRangeRef.current = { start: range.start, at: now }
      c.lastVisibleRange = range

      // Pages scrolled far away: stop waiting for them, and let go of the
      // ones furthest off if there are too many.
      const firstPage = Math.floor(range.start / pageSize)
      const lastPage = Math.floor(range.end / pageSize)
      abortOutside(c, firstPage - 1, lastPage + 1)
      evictPages(c, firstPage, lastPage, maxPages)

      if (settleTimerRef.current) {
        clearTimeout(settleTimerRef.current)
        settleTimerRef.current = null
      }
      if (fast) {
        // The rows are flying by; ask once they stop.
        settleTimerRef.current = setTimeout(() => {
          settleTimerRef.current = null
          fetchVisibleRangeRef.current()
        }, SCROLL_SETTLE_MS)
        return
      }
      fetchVisibleRange()
    },
    [fetchVisibleRange, pageSize, maxPages],
  )

  // ── debounced fetchCount ────────────────────────────────────────
  const debouncedFetchCount = useCallback(() => {
    const c = cacheRef.current
    if (!c.fetchCount) {
      return
    }

    // Whatever count request is in flight was sent before this change.
    c.countGeneration++

    if (c.fetchCountTimer) {
      clearTimeout(c.fetchCountTimer)
    }

    c.fetchCountTimer = setTimeout(() => {
      const current = cacheRef.current
      current.fetchCountTimer = null

      const ticket = beginCount(current)

      current.fetchCount?.().then((total) => {
        if (
          cacheRef.current === current &&
          settleCount(current, ticket, total, performance.now())
        ) {
          rerender()
          // A higher count can turn a last page that looked complete into
          // one that is short of rows.
          fetchVisibleRangeRef.current()
        }
      })
    }, 150)
  }, [rerender])

  // What the last render showed of the count and the loading flag
  const renderedRef = useRef({ totalCount: 0, loading: false })

  // ── What every mutation is followed by ─────────────────────────
  const finishMutation = useCallback(
    (
      c: CacheState<T>,
      outcome: MutationOutcome,
      mutation: MutationOptions | number | undefined,
    ) => {
      if (outcome.scrollRows !== 0) {
        tableRef.current?.scrollBy(outcome.scrollRows * rowStride)
      }
      // A number is the index an iterator passed along
      // (`items.forEach(cache.upsert)`), not options.
      const total = typeof mutation === 'object' ? mutation?.total : undefined
      const taken =
        typeof total === 'number' &&
        takeTotal(c, total, performance.now(), eventLag)
      if (!taken && outcome.recount) {
        debouncedFetchCount()
      }

      // Self-heal: a shift or pull that hits a gap drops or shortens the pages
      // past it, and a row placed by guess leaves its page stale; refill
      // whatever of that is visible without waiting for a scroll-triggered
      // onRangeChange.
      fetchVisibleRange()

      // Render only if the table would look different: a row on screen, the
      // row count or the loading flag changed. Everything else is read from
      // the cache when it scrolls into view.
      const rendered = renderedRef.current
      if (
        showsChange(c, outcome.changed) ||
        c.totalCount !== rendered.totalCount ||
        c.inflight.size > 0 !== rendered.loading
      ) {
        scheduleRender()
      }
    },
    [
      rowStride,
      eventLag,
      debouncedFetchCount,
      fetchVisibleRange,
      scheduleRender,
    ],
  )

  // ── upsert (sort-aware insert, move or in-place update) ────────
  const upsert = useCallback(
    (item: T, mutation?: MutationOptions | number) => {
      const c = cacheRef.current
      const scrollTop = tableRef.current?.scrollTop ?? 0
      // Use scrollTop (not visibleRange which includes overscan).
      const firstVisibleRow = Math.floor(scrollTop / rowStride)

      const outcome = applyUpsert(
        c,
        item,
        pageSize,
        firstVisibleRow,
        performance.now(),
        eventLag,
      )

      finishMutation(c, outcome, mutation)
    },
    [finishMutation, pageSize, rowStride, eventLag],
  )

  // ── remove ─────────────────────────────────────────────────────
  const remove = useCallback(
    (id: string, mutation?: MutationOptions | number) => {
      const c = cacheRef.current
      const scrollTop = tableRef.current?.scrollTop ?? 0
      // Use scrollTop (not visibleRange which includes overscan).
      const firstVisibleRow = Math.floor(scrollTop / rowStride)

      const outcome = applyRemove(
        c,
        id,
        pageSize,
        firstVisibleRow,
        performance.now(),
        eventLag,
      )
      if (!outcome) {
        return
      }

      finishMutation(c, outcome, mutation)
    },
    [finishMutation, pageSize, rowStride, eventLag],
  )

  // ── reset ──────────────────────────────────────────────────────
  const reset = useCallback(() => {
    const c = cacheRef.current
    if (c.fetchCountTimer) {
      clearTimeout(c.fetchCountTimer)
      c.fetchCountTimer = null
    }
    for (const controller of c.requests.values()) {
      controller.abort()
    }
    // Scroll back to top — the old offset is meaningless after a full reset
    tableRef.current?.scrollTo(0)
    setIteration((iteration) => iteration + 1)
    rerender()
  }, [rerender])

  const getTotalCount = useCallback(() => cacheRef.current.totalCount, [])

  const totalCount = currentCache.totalCount
  const loading = currentCache.inflight.size > 0
  renderedRef.current = { totalCount, loading }

  return useMemo(
    () => ({
      ref: tableRef,
      rowHeight,
      rowGap,
      totalCount,
      getTotalCount,
      getItem,
      getRowKey,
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
      getRowKey,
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
 * Extends `compare` so that rows it treats as equal are ordered by
 * `tieBreak`: by ID in the given direction, or by a comparator of its own.
 */
function withTieBreak<T>(
  compare: UseTableCacheOptions<T>['compare'],
  getItemId: UseTableCacheOptions<T>['getItemId'],
  tieBreak: NonNullable<UseTableCacheOptions<T>['tieBreak']>,
): UseTableCacheOptions<T>['compare'] {
  return (a, b) => {
    const primary = compare(a, b)
    if (primary !== 0) {
      return primary
    }
    if (typeof tieBreak === 'function') {
      return tieBreak(a, b)
    }
    const idA = getItemId(a)
    const idB = getItemId(b)
    const byId = idA < idB ? -1 : idA > idB ? 1 : 0
    return tieBreak === 'asc' ? byId : -byId
  }
}

/**
 * Development only. Checks a fetched page against `compare`, once per cache.
 * A mismatch is the one sort error the cache cannot repair: every placement it
 * derives is only as right as the comparator's agreement with the server.
 */
function warnIfUnsorted<T>(cache: CacheState<T>, items: T[]) {
  if (process.env.NODE_ENV === 'production') {
    return
  }
  for (let i = 1; i < items.length; i++) {
    if (cache.warnedUnsorted && cache.warnedTies) {
      return
    }
    const order = cache.compare(items[i - 1], items[i])
    if (order > 0 && !cache.warnedUnsorted) {
      cache.warnedUnsorted = true
      console.warn(
        '[useTableCache] `fetchItems` returned rows that are not in `compare` ' +
          `order (ids "${cache.getItemId(items[i - 1])}" and ` +
          `"${cache.getItemId(items[i])}"). \`upsert()\` places rows with ` +
          '`compare`, so it has to sort exactly as the server does — same ' +
          'field, direction, collation and tiebreaker. Until it does, pushed ' +
          'rows land in the wrong position.',
      )
    }
    if (order === 0 && !cache.warnedTies) {
      cache.warnedTies = true
      console.warn(
        '[useTableCache] `compare` returned 0 for two different rows (ids ' +
          `"${cache.getItemId(items[i - 1])}" and ` +
          `"${cache.getItemId(items[i])}"). Rows that tie have no position ` +
          'the cache can derive, so a pushed row is placed before its equals. ' +
          'Break ties the way the server does (usually on the ID, in the sort ' +
          'direction), in `compare` or with the `tieBreak` option.',
      )
    }
  }
}

/** Drop a cached page together with what is tracked about it. */
function dropPage<T>(cache: CacheState<T>, pageIndex: number) {
  cache.pages.delete(pageIndex)
  cache.stale.delete(pageIndex)
  cache.settledAt.delete(pageIndex)
}

/**
 * Whether a page has to be asked for: not in flight, and either not cached,
 * stale, or short of rows the dataset still has.
 */
function needsFetch<T>(
  cache: CacheState<T>,
  pageIndex: number,
  pageSize: number,
) {
  if (cache.inflight.has(pageIndex)) {
    return false
  }
  const page = cache.pages.get(pageIndex)
  // A stale page is refetched however complete it looks.
  if (!page || cache.stale.has(pageIndex)) {
    return true
  }
  // Full page — already fetched
  if (page.length >= pageSize) {
    return false
  }
  // Last page of the dataset, holding every row up to its end — no more
  // items to fetch. A last page that is short of that is not done: a
  // row that moved out of the cached rows leaves it one behind.
  return pageIndex * pageSize + page.length < cache.totalCount
}

/**
 * Pages and pushed changes arrive separately. A page that settled less than
 * `lag` ago may already contain the change now being applied, in which case
 * its rows sit at the offsets from after it — moving them again would be
 * wrong, and nothing in the page says which it is. So for the length of this
 * change such pages count as stale. Returns them, for `trustUntouched`.
 */
function distrustFresh<T>(cache: CacheState<T>, now: number, lag: number) {
  const fresh: number[] = []
  for (const pageIndex of cache.settledAt.keys()) {
    if (
      isFresh(cache, pageIndex, now, lag) &&
      cache.pages.has(pageIndex) &&
      !cache.stale.has(pageIndex)
    ) {
      fresh.push(pageIndex)
      cache.stale.add(pageIndex)
    }
  }
  return fresh
}

/** Whether a page settled so recently that a change pushed now may be in it. */
function isFresh<T>(
  cache: CacheState<T>,
  pageIndex: number,
  now: number,
  lag: number,
) {
  const settledAt = cache.settledAt.get(pageIndex)
  return lag > 0 && settledAt !== undefined && settledAt > now - lag
}

/**
 * Give back the trust `distrustFresh` took from pages the change did not
 * reach: rows before the first one it moved are the same either way.
 */
function trustUntouched<T>(
  cache: CacheState<T>,
  fresh: number[],
  from: number,
) {
  for (const pageIndex of fresh) {
    if (pageIndex < from && cache.pages.has(pageIndex)) {
      cache.stale.delete(pageIndex)
    }
  }
}

/**
 * Rows from `fromPage` on changed offsets: whatever is in flight for them was
 * (or may have been) read before that, and must not be taken at face value.
 */
function markDirtyFrom<T>(cache: CacheState<T>, fromPage: number) {
  for (const pageIndex of cache.inflight) {
    if (pageIndex >= fromPage) {
      cache.dirtyInflight.add(pageIndex)
    }
  }
}

/**
 * Number of leading pages that form one unbroken, trustworthy run from row 0.
 * Every row these pages do not hold lies after their rows.
 */
function prefixPageCount<T>(cache: CacheState<T>, pageSize: number) {
  let count = 0
  for (;;) {
    const page = cache.pages.get(count)
    if (!page || cache.stale.has(count)) {
      return count
    }
    count++
    if (page.length < pageSize) {
      return count
    }
  }
}

/** Whether every row of the result set is on a page that can be trusted. */
function holdsEveryRow<T>(cache: CacheState<T>, pageSize: number) {
  const pageCount = prefixPageCount(cache, pageSize)
  let rows = 0
  for (let pageIndex = 0; pageIndex < pageCount; pageIndex++) {
    rows += cache.pages.get(pageIndex)!.length
  }
  return rows >= cache.totalCount + cache.uncounted
}

/**
 * A row the cache does not hold moved or left. Wherever it was, it was past the
 * unbroken run from row 0, so those pages are untouched — but any page beyond
 * the first gap may have had it above them, and is now off by one.
 */
function markStaleBeyondPrefix<T>(cache: CacheState<T>, pageSize: number) {
  const pageCount = prefixPageCount(cache, pageSize)
  for (const pageIndex of cache.pages.keys()) {
    if (pageIndex >= pageCount) {
      cache.stale.add(pageIndex)
    }
  }
  markDirtyFrom(cache, 0)
}

/**
 * Find a row on a cached page. A page that is not stale is preferred: only
 * there does the slot say where the server has the row. `trusted` is false for
 * a row found on a stale page alone.
 */
function locateRow<T>(cache: CacheState<T>, id: string) {
  const knownPage = cache.knownIds.get(id)
  if (knownPage === undefined) {
    // Every row that enters a page is recorded, so an ID never seen is on
    // none of them.
    return null
  }
  if (knownPage >= 0 && !cache.stale.has(knownPage)) {
    // `knownIds` follows a row from page to page, so this is where it is —
    // unless that page has been dropped since.
    const page = cache.pages.get(knownPage)
    const idx = page ? page.findIndex((row) => cache.getItemId(row) === id) : -1
    if (idx !== -1) {
      return { pageIndex: knownPage, idx, trusted: true }
    }
  }

  let untrusted: { pageIndex: number; idx: number; trusted: boolean } | null =
    null
  for (const [pageIndex, page] of cache.pages) {
    const trusted = !cache.stale.has(pageIndex)
    if (!trusted && untrusted) {
      continue
    }
    const idx = page.findIndex((row) => cache.getItemId(row) === id)
    if (idx !== -1) {
      if (trusted) {
        return { pageIndex, idx, trusted }
      }
      untrusted = { pageIndex, idx, trusted }
    }
  }
  return untrusted
}

/**
 * Whether a changed row still sorts between the rows around it. A neighbour
 * the cache does not hold, or holds on a stale page, counts as "no": the row
 * may have moved past it.
 */
function staysInPlace<T>(
  cache: CacheState<T>,
  pageIndex: number,
  idx: number,
  item: T,
  pageSize: number,
) {
  const page = cache.pages.get(pageIndex)!

  if (idx > 0) {
    if (cache.compare(page[idx - 1], item) > 0) {
      return false
    }
  } else if (pageIndex > 0) {
    const previous = cache.pages.get(pageIndex - 1)
    if (
      !previous ||
      previous.length < pageSize ||
      cache.stale.has(pageIndex - 1)
    ) {
      return false
    }
    if (cache.compare(previous[previous.length - 1], item) > 0) {
      return false
    }
  }

  if (idx < page.length - 1) {
    return cache.compare(item, page[idx + 1]) <= 0
  }
  if (pageIndex * pageSize + idx >= cache.totalCount + cache.uncounted - 1) {
    // Last row of the result set
    return true
  }
  const next = cache.pages.get(pageIndex + 1)
  if (
    page.length < pageSize ||
    !next ||
    next.length === 0 ||
    cache.stale.has(pageIndex + 1)
  ) {
    return false
  }
  return cache.compare(item, next[0]) <= 0
}

/**
 * Where `item` sorts among the rows the cache can vouch for, or null when that
 * is outside them: after the last such row while the server has more, or with
 * none cached. Stale pages are skipped — their rows prove nothing about order.
 *
 * `counted` says whether `totalCount` already includes the item — true for a
 * row that is moving, false for one entering the result set. It decides how
 * many rows the cache must hold to know it has reached the end of the dataset.
 */
function findPlacement<T>(
  cache: CacheState<T>,
  item: T,
  pageSize: number,
  counted: boolean,
): Placement | null {
  const otherRows = cache.totalCount + cache.uncounted - (counted ? 1 : 0)
  const pageIndices = [...cache.pages.keys()].sort((a, b) => a - b)
  let lastFilledPage = -1
  let lastFilledIsStale = false

  for (const pageIndex of pageIndices) {
    const page = cache.pages.get(pageIndex)!
    if (page.length === 0) {
      continue
    }
    lastFilledPage = pageIndex
    lastFilledIsStale = cache.stale.has(pageIndex)
    if (lastFilledIsStale) {
      continue
    }

    if (cache.compare(item, page[0]) <= 0) {
      // Before the first row of this page — and after the last row of every
      // trustworthy page before it. That is this exact slot only if the page
      // before is one of those and cached in full; otherwise the rows in
      // between are unknown.
      const previous = cache.pages.get(pageIndex - 1)
      const exact =
        pageIndex === 0 ||
        (previous !== undefined &&
          previous.length >= pageSize &&
          !cache.stale.has(pageIndex - 1))
      return { pageIndex, idx: 0, exact }
    }

    if (cache.compare(item, page[page.length - 1]) <= 0) {
      // Binary search for insertion point
      let lo = 0
      let hi = page.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (cache.compare(item, page[mid]) <= 0) {
          hi = mid
        } else {
          lo = mid + 1
        }
      }
      return { pageIndex, idx: lo, exact: true }
    }
  }

  if (lastFilledPage === -1) {
    // No rows cached. An empty result set (0→1 transition) takes the row on
    // its empty first page; anything else is the server's to place.
    return otherRows <= 0 && cache.pages.has(0) && !cache.stale.has(0)
      ? { pageIndex: 0, idx: 0, exact: true }
      : null
  }

  // After the last row the cache can vouch for. If that row is the last of the
  // dataset there are no unseen rows in between, so the item goes right behind
  // it. A stale page further down means there are, whatever it holds.
  const lastPage = cache.pages.get(lastFilledPage)!
  if (
    !lastFilledIsStale &&
    lastFilledPage * pageSize + lastPage.length >= otherRows
  ) {
    return { pageIndex: lastFilledPage, idx: lastPage.length, exact: true }
  }
  return null
}

/** Put a row at its placement. Returns its absolute index. */
function insertRow<T>(
  cache: CacheState<T>,
  placement: Placement,
  item: T,
  pageSize: number,
) {
  const { pageIndex, idx } = placement
  cache.pages.get(pageIndex)!.splice(idx, 0, item)
  cache.knownIds.set(cache.getItemId(item), pageIndex)
  surgicalShift(cache, pageIndex, pageSize)
  if (!placement.exact) {
    // Every row from here on is at its new offset, but this slot is a guess:
    // the row may belong further up, in the gap. Let the server say.
    cache.stale.add(pageIndex)
  }
  // A guessed slot says nothing about which page above really took the row.
  markDirtyFrom(cache, placement.exact ? pageIndex : 0)
  return pageIndex * pageSize + idx
}

/**
 * Take a row off its cached page. Returns where it stood, or null if it is not
 * on one. Only a page that is not stale knows where the server had the row, so
 * only there are the rows behind it moved up; on a stale page the copy is just
 * dropped and the caller has to treat the row's position as unknown.
 */
function detachRow<T>(cache: CacheState<T>, id: string, pageSize: number) {
  const located = locateRow(cache, id)
  if (!located) {
    return null
  }
  const { pageIndex, idx, trusted } = located
  cache.pages.get(pageIndex)!.splice(idx, 1)
  if (trusted) {
    surgicalPull(cache, pageIndex, pageSize)
    markDirtyFrom(cache, pageIndex)
  }
  return { pageIndex, index: pageIndex * pageSize + idx, trusted }
}

function applyUpsert<T>(
  cache: CacheState<T>,
  item: T,
  pageSize: number,
  firstVisibleRow: number,
  now: number,
  lag: number,
): MutationOutcome {
  const id = cache.getItemId(item)
  const held = locateRow(cache, id)

  // Same sort key as the row the cache holds: nothing moved, so there is no
  // offset to get wrong. That conclusion needs a page from before the change,
  // though — on a fresh one the row may sit where the change already put it,
  // while older pages still show the rows around its former position.
  if (held?.trusted && !isFresh(cache, held.pageIndex, now, lag)) {
    const page = cache.pages.get(held.pageIndex)!
    if (cache.compare(page[held.idx], item) === 0) {
      page[held.idx] = item
      if (cache.inflight.has(held.pageIndex)) {
        // A refetch of this page may answer with the row as it was.
        cache.dirtyInflight.add(held.pageIndex)
      }
      return {
        scrollRows: 0,
        recount: false,
        from: Infinity,
        changed: oneRow(held.pageIndex * pageSize + held.idx),
      }
    }
  }

  const fresh = distrustFresh(cache, now, lag)
  const outcome = placeChangedRow(cache, item, pageSize, firstVisibleRow)
  trustUntouched(cache, fresh, outcome.from)
  return outcome
}

/** `applyUpsert` for a row that is new, moved, or of unknown position. */
function placeChangedRow<T>(
  cache: CacheState<T>,
  item: T,
  pageSize: number,
  firstVisibleRow: number,
): MutationOutcome {
  const id = cache.getItemId(item)
  const located = locateRow(cache, id)

  // ── On a page that is not stale: its slot is the row's position ──
  if (located?.trusted) {
    const { pageIndex, idx } = located
    const page = cache.pages.get(pageIndex)!

    // A new sort key that still fits between its neighbours: replace in
    // place.
    if (staysInPlace(cache, pageIndex, idx, item, pageSize)) {
      page[idx] = item
      if (cache.inflight.has(pageIndex)) {
        // A refetch of this page may answer with the row as it was.
        cache.dirtyInflight.add(pageIndex)
      }
      return {
        scrollRows: 0,
        recount: false,
        from: Infinity,
        changed: oneRow(pageIndex * pageSize + idx),
      }
    }

    // The row sorts somewhere else now: take it out and place it again. The
    // count does not change, the row is still part of the result set.
    let scrollRows = 0
    const removed = detachRow(cache, id, pageSize)!
    if (removed.index <= firstVisibleRow) {
      scrollRows -= 1
    }

    let from = removed.pageIndex
    let firstChanged = removed.index
    const placement = findPlacement(cache, item, pageSize, true)
    if (placement) {
      const insertedAt = insertRow(cache, placement, item, pageSize)
      if (insertedAt <= firstVisibleRow + scrollRows) {
        scrollRows += 1
      }
      from = placement.exact ? Math.min(from, placement.pageIndex) : 0
      firstChanged = Math.min(firstChanged, insertedAt)
    } else {
      // Moved past the cached rows; the server has it on a page not held here.
      cache.knownIds.set(id, PAGE_UNPLACED)
      markDirtyFrom(cache, 0)
    }
    return {
      scrollRows,
      recount: false,
      from,
      changed: { start: firstChanged, end: Infinity },
    }
  }

  // ── Not on a page the cache can vouch for ───────────────────────
  // A tombstoned ID is not known: the item left the set and is now
  // re-entering it. Nor is a known ID once every row is cached and it is not
  // among them. Both count as new.
  const holdsAll = !located && holdsEveryRow(cache, pageSize)
  const knownPage = cache.knownIds.get(id)
  const isNew =
    knownPage === undefined || knownPage === PAGE_REMOVED || holdsAll
  const prefixRows = prefixPageCount(cache, pageSize) * pageSize

  if (!holdsAll) {
    // Short of holding every row, the cache cannot tell a row entering the
    // result set from one that changed on a page not held here — an ID it has
    // never seen may be either. If the row was already in the set, it left a
    // position past the unbroken run from row 0, and any page beyond the first
    // gap may have had it above them.
    markStaleBeyondPrefix(cache, pageSize)
  }

  const placement = findPlacement(cache, item, pageSize, !isNew)

  if (located) {
    // A copy on a stale page: shown, but neither its slot nor its content
    // says where the server has the row, or whether it moved. Keep showing it
    // there, refreshed, unless the row now has a slot the cache can vouch for.
    const stalePage = cache.pages.get(located.pageIndex)!
    if (placement) {
      stalePage.splice(located.idx, 1)
    } else {
      stalePage[located.idx] = item
    }
  }

  if (!placement) {
    // Sorts outside the cached rows — the server places it.
    cache.knownIds.set(id, PAGE_UNPLACED)
    markDirtyFrom(cache, 0)
    if (isNew) {
      if (cache.fetchCount) {
        // Whether this is a new row or one from a never-fetched page is the
        // server's call; until it answers, only remember that there may be
        // one more row than `totalCount` says.
        cache.uncounted += 1
      } else {
        cache.totalCount += 1
      }
    }
    return {
      scrollRows: 0,
      recount: isNew,
      from: 0,
      // Only a copy kept on a stale page shows anything new.
      changed: located
        ? oneRow(located.pageIndex * pageSize + located.idx)
        : null,
    }
  }

  const insertedAt = insertRow(cache, placement, item, pageSize)
  // "New" is the cache's best knowledge, not a fact: an ID it has never seen
  // may be a row from a never-fetched page, and then a page in flight above
  // the insert can still answer with the row where it used to be.
  markDirtyFrom(cache, 0)
  if (isNew) {
    cache.totalCount += 1
  }

  // Scroll correction: an insert at or above the first visible row shifts the
  // visible content down by one. For a row that moved in from elsewhere that
  // only holds while the viewport is inside the unbroken run — past it, the
  // row may have come from above the viewport, and the refetch settles it.
  const shiftsViewport =
    insertedAt <= firstVisibleRow && (isNew || firstVisibleRow < prefixRows)

  // The count is asked for either way: drift correction after an insert, and
  // a check on "known" for a row that entered the cached rows.
  return {
    scrollRows: shiftsViewport ? 1 : 0,
    recount: true,
    // Only a cache that holds every row knows the row came from nowhere else.
    from: holdsAll && placement.exact ? placement.pageIndex : 0,
    changed: {
      start: located
        ? Math.min(insertedAt, located.pageIndex * pageSize + located.idx)
        : insertedAt,
      end: Infinity,
    },
  }
}

function applyRemove<T>(
  cache: CacheState<T>,
  id: string,
  pageSize: number,
  firstVisibleRow: number,
  now: number,
  lag: number,
): MutationOutcome | null {
  const lastKnownPage = cache.knownIds.get(id)

  // Already gone. A second removal of the same ID would shrink the table
  // by one more row than actually left it — the rows are still cached, so
  // the count is what decides how many of them the table renders.
  if (lastKnownPage === PAGE_REMOVED) {
    return null
  }

  cache.knownIds.set(id, PAGE_REMOVED)

  const fresh = distrustFresh(cache, now, lag)
  const removed = detachRow(cache, id, pageSize)
  const removedAt = removed ? removed.index : null
  if (!removed?.trusted) {
    // Not on a page that knows its position. If it was in the result set at
    // all, the rows of every cached page past the first gap may have moved up
    // by one.
    markStaleBeyondPrefix(cache, pageSize)
  }

  // A count the server gave moments ago may already be without this row, the
  // same way a fresh page may be. Taking the row off it again would put the
  // count below the rows that exist — and a count that is too low makes the
  // cache believe it holds every row. Too high only costs a placeholder.
  const countIsFresh = lag > 0 && cache.countSettledAt > now - lag

  let recount = false
  if (countIsFresh) {
    recount = true
  } else if (lastKnownPage === PAGE_UNPLACED && cache.fetchCount) {
    // Pushed, but never placed: its arrival was left to `fetchCount`, so the
    // count may not include it yet. Decrementing then puts the count below the
    // rows that exist, and a count that is too low makes the cache take its
    // last cached row for the end of the dataset and append rows behind it.
    recount = true
  } else if (lastKnownPage !== undefined) {
    // Seen in this result set → the count is definitively one lower.
    cache.totalCount = Math.max(0, cache.totalCount - 1)
    // Drift correction, as after a definitive insert in upsert().
    recount = true
  } else if (cache.fetchCount) {
    // Never seen: either an item on a never-fetched page (the count really
    // did drop) or an ID that was never in this filtered result set — a
    // subscription pushing changes the filter would have excluded. The
    // cache cannot tell them apart, and decrementing on the second case
    // hides a row it still holds, so let the server settle it.
    recount = true
  } else {
    cache.totalCount = Math.max(0, cache.totalCount - 1)
  }

  // ── Scroll correction: was the item at or above the viewport?
  let scrollRows = 0
  if (removedAt !== null) {
    // Item was on a cached page — use exact position
    if (removedAt <= firstVisibleRow) {
      scrollRows = -1
    }
  } else if (lastKnownPage !== undefined && lastKnownPage >= 0) {
    // Item was known but not on a cached page — use last-known page
    const firstVisiblePage = Math.floor(firstVisibleRow / pageSize)
    if (lastKnownPage < firstVisiblePage) {
      scrollRows = -1
    }
  }

  const from = removed?.trusted ? removed.pageIndex : 0
  trustUntouched(cache, fresh, from)
  return {
    scrollRows,
    recount,
    from,
    changed: removedAt === null ? null : { start: removedAt, end: Infinity },
  }
}

/** What a count request has to remember to judge its own answer. */
interface CountTicket {
  generation: number
  /** Rows left to this count when it was asked for */
  covered: number
}

function beginCount<T>(cache: CacheState<T>): CountTicket {
  return { generation: cache.countGeneration, covered: cache.uncounted }
}

/**
 * Take a count response into the cache. Returns false, and leaves the count
 * alone, when a mutation has asked for the count since the request was sent:
 * the answer may be from before that mutation, and the request it scheduled
 * is the one to wait for.
 */
function settleCount<T>(
  cache: CacheState<T>,
  ticket: CountTicket,
  total: number,
  now: number,
) {
  if (cache.countGeneration !== ticket.generation) {
    return false
  }
  cache.totalCount = total
  cache.countSettledAt = now
  // Rows that arrived while the request was in flight would have advanced
  // the generation, so everything left to the server is covered.
  cache.uncounted = Math.max(0, cache.uncounted - ticket.covered)
  return true
}

function oneRow(index: number) {
  return { start: index, end: index + 1 }
}

/**
 * Take the row count a pushed change brought along. It is the server's count
 * after that change, so it stands in for the count request the change asked
 * for — and whatever count or page request is in flight is from before it.
 *
 * Returns false, and leaves the count alone, while the count the cache has
 * came with a response moments ago: that response may already include this
 * change and later ones, which would make the pushed count the older of the
 * two (see `eventLag`). The change is then handled as if it carried none.
 */
function takeTotal<T>(
  cache: CacheState<T>,
  total: number,
  now: number,
  lag: number,
) {
  if (lag > 0 && cache.countSettledAt > now - lag) {
    return false
  }
  cache.totalCount = total
  cache.uncounted = 0
  cache.countGeneration++
  cache.eventTotals++
  return true
}

/**
 * Release the pages furthest from the visible ones until at most `maxPages`
 * are left. Page 0 stays (rows are placed from it on), as do the visible pages
 * and their neighbours. What is released is a gap like any page never fetched.
 */
function evictPages<T>(
  cache: CacheState<T>,
  firstVisiblePage: number,
  lastVisiblePage: number,
  maxPages: number,
) {
  let excess = cache.pages.size - maxPages
  if (excess <= 0) {
    return
  }
  const distance = (pageIndex: number) =>
    pageIndex < firstVisiblePage
      ? firstVisiblePage - pageIndex
      : pageIndex - lastVisiblePage
  const candidates = [...cache.pages.keys()]
    .filter((pageIndex) => pageIndex !== 0 && distance(pageIndex) > 1)
    .sort((a, b) => distance(b) - distance(a))
  for (const pageIndex of candidates) {
    if (excess <= 0) {
      return
    }
    dropPage(cache, pageIndex)
    excess--
  }
}

/**
 * Abort the page requests outside the given pages: the rows they are for
 * have been scrolled away. The request stays registered until it settles —
 * a `fetchItems` that ignores the signal still delivers a usable page.
 */
function abortOutside<T>(
  cache: CacheState<T>,
  firstPage: number,
  lastPage: number,
) {
  for (const [pageIndex, controller] of cache.requests) {
    if (pageIndex < firstPage || pageIndex > lastPage) {
      controller.abort()
    }
  }
}

/**
 * Whether the visible rows are passing so fast that a page asked for now
 * would be off screen before it could arrive: at the current speed, more than
 * a viewport of rows goes by within `settleMs`.
 */
function isFastScroll(
  previous: { start: number; at: number } | null,
  next: { start: number; end: number },
  now: number,
  settleMs: number,
) {
  if (!previous) {
    return false
  }
  const elapsed = now - previous.at
  if (elapsed >= settleMs) {
    return false
  }
  const moved = Math.abs(next.start - previous.start)
  const visible = Math.max(1, next.end - next.start)
  return moved * settleMs >= visible * Math.max(1, elapsed)
}

/** Whether a mutation changed anything the last render showed. */
function showsChange<T>(
  cache: CacheState<T>,
  changed: MutationOutcome['changed'],
) {
  if (!changed) {
    return false
  }
  const range = cache.lastVisibleRange
  return !range || (changed.start < range.end && changed.end > range.start)
}

/**
 * A page request ended without a response. The page is free to be asked for
 * again; what the cache holds of it, and whether it is stale, stays as it was.
 */
function failPage<T>(cache: CacheState<T>, pageIndex: number) {
  cache.inflight.delete(pageIndex)
  cache.dirtyInflight.delete(pageIndex)
}

/**
 * Take a page response into the cache. Returns true when a mutation overtook
 * the request: the page then stays stale and has to be fetched again.
 */
function settlePage<T>(
  cache: CacheState<T>,
  pageIndex: number,
  result: { items: T[]; total: number },
  pageSize: number,
  now: number,
  /** `eventTotals` when the request was sent; omitted, the count is taken */
  totalsSeen?: number,
) {
  cache.inflight.delete(pageIndex)
  const overtaken = cache.dirtyInflight.delete(pageIndex)
  warnIfUnsorted(cache, result.items)

  if (overtaken) {
    // The rows moved while this was in flight, so the response is off by
    // however many did. A page the cache holds in full was kept right by the
    // mutations themselves and stays; anything less is better filled with
    // nearly-right rows than left as placeholders until the retry lands.
    const held = cache.pages.get(pageIndex)
    if (!held || held.length < pageSize) {
      cache.pages.set(pageIndex, result.items)
      for (const item of result.items) {
        cache.knownIds.set(cache.getItemId(item), pageIndex)
      }
    }
    cache.stale.add(pageIndex)
    return true
  }

  cache.pages.set(pageIndex, result.items)
  if (totalsSeen === undefined || totalsSeen === cache.eventTotals) {
    cache.totalCount = result.total
    cache.countSettledAt = now
    // Nothing overtook this request, so the total covers every row so far.
    cache.uncounted = 0
  }
  // Otherwise a pushed change has brought a count since the request was sent,
  // and that one is the newer of the two.
  cache.stale.delete(pageIndex)
  cache.settledAt.set(pageIndex, now)
  for (const item of result.items) {
    cache.knownIds.set(cache.getItemId(item), pageIndex)
  }
  return false
}

/**
 * After inserting an item into a page (which now has pageSize + 1 items),
 * cascade the overflow through subsequent contiguous cached pages.
 * Each page pops its last item and unshifts it onto the next page.
 *
 * If a gap is encountered (next page index not cached), all cached
 * pages after the gap are invalidated (they can't be surgically fixed).
 * The same goes for the pages after one that had room for the overflow.
 */
function surgicalShift<T>(
  cache: CacheState<T>,
  pageIndex: number,
  pageSize: number,
) {
  let currentPage = cache.pages.get(pageIndex)
  if (!currentPage) {
    return
  }

  let currentIndex = pageIndex
  // A stale page may hold a row placed by guess. Once it overflows, that row
  // can be the one handed on, so the doubt travels with the cascade.
  let doubtful = cache.stale.has(pageIndex)
  while (currentPage.length > pageSize) {
    const overflow = currentPage.pop()!
    const nextIndex = currentIndex + 1

    const nextPage = cache.pages.get(nextIndex)
    if (!nextPage) {
      // No next page cached — seed one with the overflow item so
      // getItem() can address it immediately (avoids skeleton flash).
      // fetchPage() will re-fetch the full page when scrolling reaches it.
      cache.pages.set(nextIndex, [overflow])
      cache.knownIds.set(cache.getItemId(overflow), nextIndex)
      if (doubtful) {
        cache.stale.add(nextIndex)
      }
      // Invalidate any cached pages beyond the seeded page (they're shifted)
      for (const key of [...cache.pages.keys()]) {
        if (key > nextIndex) {
          dropPage(cache, key)
        }
      }
      return
    }

    nextPage.unshift(overflow)
    // Update the knownIds page index for the shifted item
    cache.knownIds.set(cache.getItemId(overflow), nextIndex)
    if (doubtful) {
      cache.stale.add(nextIndex)
    }
    doubtful = cache.stale.has(nextIndex)

    currentPage = nextPage
    currentIndex = nextIndex
  }

  // The cascade ended in a page with room for one more row. Unless that page
  // is the end of the dataset, it had room only because the cache is missing
  // rows of it — and the last of those is the row that moved on to the next
  // page. The pages behind it are therefore off by a row the cache never held.
  for (const key of cache.pages.keys()) {
    if (key > currentIndex) {
      cache.stale.add(key)
    }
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
  // Only a page that was full has its last slot free for the row behind it.
  // One that was short already is missing rows the cache never held; the row
  // pulled across belongs behind those, not behind the last one it has.
  let takesRow = currentPage.length === pageSize - 1
  while (currentPage.length < pageSize) {
    const nextIndex = currentIndex + 1
    const nextPage = cache.pages.get(nextIndex)
    if (!nextPage || nextPage.length === 0) {
      // Gap or empty page: invalidate all cached pages after this point
      for (const key of [...cache.pages.keys()]) {
        if (key > currentIndex) {
          dropPage(cache, key)
        }
      }
      return
    }

    const nextWasFull = nextPage.length >= pageSize
    const pulled = nextPage.shift()!
    if (takesRow) {
      currentPage.push(pulled)
      if (cache.stale.has(nextIndex)) {
        // The row pulled across may be the one that page holds by guess.
        cache.stale.add(currentIndex)
      }
    }
    // Update the knownIds page index for the pulled item
    cache.knownIds.set(cache.getItemId(pulled), currentIndex)

    takesRow = nextWasFull
    currentPage = nextPage
    currentIndex = nextIndex
  }
}

/**
 * The cache without React around it, for the tests. Not part of the package's
 * interface: `index.ts` does not re-export it.
 */
export const internals = {
  createCacheState,
  withTieBreak,
  needsFetch,
  applyUpsert,
  applyRemove,
  settlePage,
  failPage,
  beginCount,
  settleCount,
  takeTotal,
  evictPages,
  abortOutside,
  isFastScroll,
  showsChange,
}
export type { CacheState }
