import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import { type CacheState, internals } from '../src/useTableCache.ts'

const {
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
} = internals

/* ── A server, a subscription and a viewport around the cache ──── */
// The hook is a thin shell: it reads the scroll position, calls into the
// functions under test and issues the requests they ask for. `World` is that
// shell without React, with a server whose answers and pushed changes arrive
// when the test says so. Everything that decides where a row goes runs for
// real.

interface Row {
  id: string
  key: number
  /** Bumped on every change, so a stale copy of a row is told from a fresh one */
  v: number
}

const compare = (a: Row, b: Row) =>
  a.key - b.key || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

interface Page {
  items: Row[]
  total: number
}

interface PendingFetch {
  pageIndex: number
  /** What the server read; null until it has */
  read: Page | null
  /** The cache's `eventTotals` when the request was sent */
  totalsSeen: number
}

interface WorldOptions {
  rows: Row[]
  pageSize: number
  /** Rows the viewport shows */
  view: number
  /** The cache's `eventLag`, in ticks of the world's clock */
  eventLag: number
  /** The cache's `maxPages` (default: every page is kept) */
  maxPages?: number
  /** Whether pushed changes carry the server's row count */
  totals?: boolean
}

class World {
  readonly pageSize: number
  readonly view: number
  readonly eventLag: number
  readonly maxPages: number
  readonly totals: boolean
  readonly server: Row[]
  readonly cache: CacheState<Row>
  now = 0
  firstVisibleRow = 0
  /** Requests on their way; answered in any order */
  fetches: PendingFetch[] = []
  /** Changes the server has made but not pushed yet; pushed in order */
  events: (() => void)[] = []
  /** The count request on its way, if any */
  private count: {
    ticket: ReturnType<typeof beginCount>
    read: number | null
  } | null = null
  /** A count was asked for while one was on its way (the hook's debounce) */
  private countDue = false

  constructor(options: WorldOptions) {
    this.pageSize = options.pageSize
    this.view = options.view
    this.eventLag = options.eventLag
    this.maxPages = options.maxPages ?? Infinity
    this.totals = options.totals ?? false
    this.server = [...options.rows].sort(compare)
    this.cache = createCacheState<Row>(
      {
        compare,
        getItemId: (row) => row.id,
        fetchItems: () => Promise.reject(new Error('not used')),
        fetchCount: () => Promise.reject(new Error('not used')),
      },
      this.read(0),
      this.now,
    )
    this.cache.lastVisibleRange = this.range()
  }

  /* ── Server ── */

  private read(pageIndex: number): Page {
    const offset = pageIndex * this.pageSize
    return {
      items: this.server
        .slice(offset, offset + this.pageSize)
        .map((row) => ({ ...row })),
      total: this.server.length,
    }
  }

  insert(row: Row) {
    this.server.push(row)
    this.server.sort(compare)
    const pushed = { ...row }
    const total = this.pushedTotal()
    this.events.push(() => this.afterMutation(this.upsert(pushed), total))
  }

  /** The count a change made now carries when it is pushed. */
  private pushedTotal() {
    return this.totals ? this.server.length : undefined
  }

  update(id: string, key?: number) {
    const row = this.server.find((candidate) => candidate.id === id)!
    row.v++
    if (key !== undefined) {
      row.key = key
      this.server.sort(compare)
    }
    const pushed = { ...row }
    const total = this.pushedTotal()
    this.events.push(() => this.afterMutation(this.upsert(pushed), total))
  }

  remove(id: string) {
    this.server.splice(
      this.server.findIndex((row) => row.id === id),
      1,
    )
    const total = this.pushedTotal()
    this.events.push(() =>
      this.afterMutation(
        applyRemove(
          this.cache,
          id,
          this.pageSize,
          this.firstVisibleRow,
          this.now,
          this.eventLag,
        ),
        total,
      ),
    )
  }

  private upsert(row: Row) {
    return applyUpsert(
      this.cache,
      row,
      this.pageSize,
      this.firstVisibleRow,
      this.now,
      this.eventLag,
    )
  }

  /* ── Subscription ── */

  /** Push the oldest change the server has not pushed yet. */
  deliver() {
    this.events.shift()?.()
  }

  deliverAll() {
    while (this.events.length > 0) {
      this.deliver()
    }
  }

  /* ── The hook's part ── */

  private range() {
    return {
      start: this.firstVisibleRow,
      end: this.firstVisibleRow + this.view,
    }
  }

  private afterMutation(
    outcome: { scrollRows: number; recount: boolean } | null,
    total?: number,
  ) {
    if (!outcome) {
      return
    }
    if (outcome.scrollRows !== 0) {
      this.firstVisibleRow = Math.max(
        0,
        this.firstVisibleRow + outcome.scrollRows,
      )
      this.cache.lastVisibleRange = this.range()
    }
    const taken =
      total !== undefined &&
      takeTotal(this.cache, total, this.now, this.eventLag)
    if (!taken && outcome.recount) {
      this.requestCount()
    }
    this.fetchVisible()
  }

  scrollTo(row: number) {
    this.firstVisibleRow = row
    this.cache.lastVisibleRange = this.range()
    this.evict()
    this.fetchVisible()
  }

  private evict() {
    const { start, end } = this.range()
    evictPages(
      this.cache,
      Math.floor(start / this.pageSize),
      Math.floor(end / this.pageSize),
      this.maxPages,
    )
  }

  fetchVisible() {
    const { cache, pageSize } = this
    if (cache.totalCount === 0) {
      return
    }
    const { start, end } = this.range()
    const startPage = Math.floor(start / pageSize)
    const endPage = Math.floor(Math.min(end, cache.totalCount - 1) / pageSize)
    for (let pageIndex = startPage; pageIndex <= endPage; pageIndex++) {
      if (needsFetch(cache, pageIndex, pageSize)) {
        cache.inflight.add(pageIndex)
        this.fetches.push({
          pageIndex,
          read: null,
          totalsSeen: cache.eventTotals,
        })
      }
    }
  }

  /** The server reads the page for a pending request now. */
  serverReads(fetch: PendingFetch) {
    fetch.read ??= this.read(fetch.pageIndex)
  }

  /** A pending request is answered (the server reads now if it has not). */
  respond(fetch: PendingFetch) {
    this.fetches.splice(this.fetches.indexOf(fetch), 1)
    this.serverReads(fetch)
    const overtaken = settlePage(
      this.cache,
      fetch.pageIndex,
      fetch.read!,
      this.pageSize,
      this.now,
      fetch.totalsSeen,
    )
    this.evict()
    if (overtaken) {
      this.fetchVisible()
    }
  }

  private requestCount() {
    this.cache.countGeneration++
    if (this.count) {
      this.countDue = true
      return
    }
    this.count = { ticket: beginCount(this.cache), read: null }
  }

  get countPending() {
    return this.count !== null
  }

  /** The server counts for the pending request now. */
  serverReadsCount() {
    if (this.count) {
      this.count.read ??= this.server.length
    }
  }

  /** The pending count request is answered. */
  respondCount() {
    const count = this.count
    if (!count) {
      return
    }
    this.serverReadsCount()
    this.count = null
    const taken = settleCount(this.cache, count.ticket, count.read!, this.now)
    if (this.countDue) {
      this.countDue = false
      this.count = { ticket: beginCount(this.cache), read: null }
    }
    if (taken) {
      this.fetchVisible()
    }
  }

  /** Let every change be pushed and every request be answered. */
  settle() {
    this.deliverAll()
    for (let guard = 0; guard < 10_000; guard++) {
      this.now++
      this.respondCount()
      this.fetchVisible()
      const next = this.fetches[0]
      if (!next) {
        if (!this.countPending) {
          return
        }
        continue
      }
      this.respond(next)
    }
    throw new Error('the cache never settles')
  }

  /* ── What the table shows ── */

  ids(pageIndex: number) {
    return this.cache.pages.get(pageIndex)?.map((row) => row.id)
  }

  serverIds(pageIndex: number) {
    return this.read(pageIndex).items.map((row) => row.id)
  }

  isTrusted(pageIndex: number) {
    return this.cache.pages.has(pageIndex) && !this.cache.stale.has(pageIndex)
  }

  /**
   * Every page the cache vouches for holds exactly the rows the server has at
   * its offsets, in their latest version — and no row twice.
   */
  problem(): string | null {
    const seen = new Set<string>()
    for (const [pageIndex, page] of this.cache.pages) {
      if (this.cache.stale.has(pageIndex)) {
        continue
      }
      const offset = pageIndex * this.pageSize
      for (let idx = 0; idx < page.length; idx++) {
        const held = page[idx]!
        const actual = this.server[offset + idx]
        if (!actual || actual.id !== held.id || actual.v !== held.v) {
          return (
            `page ${pageIndex} row ${idx} is ${held.id}@${held.v}, ` +
            `the server has ${actual?.id}@${actual?.v}`
          )
        }
        if (seen.has(held.id)) {
          return `${held.id} is shown twice`
        }
        seen.add(held.id)
      }
    }
    return null
  }

  /** `problem()`, plus: what is on screen is complete and the count is right. */
  settledProblem(): string | null {
    const problem = this.problem()
    if (problem) {
      return problem
    }
    if (this.cache.totalCount !== this.server.length) {
      return `count is ${this.cache.totalCount}, the server has ${this.server.length}`
    }
    if (this.server.length === 0) {
      return null
    }
    const { start, end } = this.range()
    const startPage = Math.floor(start / this.pageSize)
    const endPage = Math.floor(
      Math.min(end, this.server.length - 1) / this.pageSize,
    )
    for (let pageIndex = startPage; pageIndex <= endPage; pageIndex++) {
      const held = this.ids(pageIndex)
      if (!this.isTrusted(pageIndex) || !held) {
        return `visible page ${pageIndex} is not settled`
      }
      if (held.length !== this.serverIds(pageIndex).length) {
        return `visible page ${pageIndex} is short of rows`
      }
    }
    return null
  }
}

/** Rows `a`, `b`, `c`, … with keys 10, 20, 30, … */
function rows(count: number): Row[] {
  return Array.from({ length: count }, (_, index) => ({
    id: String.fromCharCode(97 + index),
    key: (index + 1) * 10,
    v: 0,
  }))
}

/** A world whose pushed changes arrive at once and whose pages are old. */
function world(count: number, options: Partial<WorldOptions> = {}) {
  const created = new World({
    rows: rows(count),
    pageSize: 4,
    // Rows 0–3 are page 0; a viewport at row 0 touches page 0 alone
    view: 3,
    eventLag: 0,
    ...options,
  })
  return created
}

/** Load the pages around `row` and come to rest there. */
function show(w: World, row: number) {
  w.scrollTo(row)
  w.settle()
}

/** Make a change and push it straight away. */
function push(w: World, change: () => void) {
  change()
  w.deliverAll()
}

/* ── Sort errors, one scenario each ──────────────────────────── */

describe('upsert of a cached row', () => {
  test('keeps its place when the sort key is unchanged', () => {
    const w = world(8)
    show(w, 0)

    push(w, () => w.update('b'))

    expect(w.ids(0)).toEqual(['a', 'b', 'c', 'd'])
    expect(w.cache.pages.get(0)![1]!.v).toBe(1)
    expect(w.problem()).toBeNull()
  })

  test('keeps its place when the new sort key still fits', () => {
    const w = world(8)
    show(w, 0)

    push(w, () => w.update('b', 25))

    expect(w.ids(0)).toEqual(['a', 'b', 'c', 'd'])
    expect(w.problem()).toBeNull()
  })

  test('moves down within the cached rows', () => {
    const w = world(8)
    show(w, 2)

    push(w, () => w.update('b', 65))

    expect(w.ids(0)).toEqual(['a', 'c', 'd', 'e'])
    expect(w.ids(1)).toEqual(['f', 'b', 'g', 'h'])
    expect(w.problem()).toBeNull()
  })

  test('moves up within the cached rows', () => {
    const w = world(8)
    show(w, 2)

    push(w, () => w.update('g', 5))

    expect(w.ids(0)).toEqual(['g', 'a', 'b', 'c'])
    expect(w.ids(1)).toEqual(['d', 'e', 'f', 'h'])
    expect(w.problem()).toBeNull()
  })

  test('leaves the cached rows when it now sorts past them', () => {
    const w = world(12)
    show(w, 0)

    push(w, () => w.update('b', 115))
    expect(w.ids(0)).toEqual(['a', 'c', 'd'])
    expect(w.problem()).toBeNull()

    // The row behind it is one the cache never held: it has to be fetched
    w.settle()
    expect(w.ids(0)).toEqual(['a', 'c', 'd', 'e'])
    expect(w.cache.totalCount).toBe(12)
    expect(w.settledProblem()).toBeNull()
  })

  test('keeps the count when it moves', () => {
    const w = world(8)
    show(w, 2)

    push(w, () => w.update('b', 65))

    expect(w.cache.totalCount).toBe(8)
  })

  test('stays the last row of the dataset when it grows', () => {
    const w = world(6)
    show(w, 2)

    push(w, () => w.update('f', 99))

    expect(w.ids(1)).toEqual(['e', 'f'])
    expect(w.problem()).toBeNull()
  })

  test('is appended when it becomes the last row of the dataset', () => {
    const w = world(6)
    show(w, 2)

    push(w, () => w.update('a', 99))

    expect(w.ids(0)).toEqual(['b', 'c', 'd', 'e'])
    expect(w.ids(1)).toEqual(['f', 'a'])
    expect(w.problem()).toBeNull()
  })
})

describe('upsert of a row the cache does not hold', () => {
  test('places a never-seen row that now sorts into the cached rows', () => {
    const w = world(12)
    show(w, 0)

    // `k` is on page 2, which was never fetched
    push(w, () => w.update('k', 15))

    expect(w.ids(0)).toEqual(['a', 'k', 'b', 'c'])
    expect(w.problem()).toBeNull()
    w.settle()
    expect(w.settledProblem()).toBeNull()
  })

  test('places a known row whose page is no longer cached', () => {
    const w = world(12)
    show(w, 8)
    show(w, 0)
    // An insert at the top shifts page 2 out of the cache; `k` stays known
    push(w, () => w.insert({ id: 'top', key: 1, v: 0 }))
    expect(w.cache.pages.has(2)).toBe(false)

    push(w, () => w.update('k', 15))

    expect(w.ids(0)).toEqual(['top', 'a', 'k', 'b'])
    w.settle()
    expect(w.settledProblem()).toBeNull()
  })

  test('refetches the pages past a gap it may have come from', () => {
    const w = world(16)
    show(w, 12)
    expect(w.ids(3)).toEqual(['m', 'n', 'o', 'p'])

    // `f` is on page 1, between page 0 and the page on screen. It moves to
    // page 0, so every row on page 3 stays where it is — but had it come from
    // page 3 or beyond, they would not. The cache cannot know.
    push(w, () => w.update('f', 15))

    expect(w.ids(0)).toEqual(['a', 'f', 'b', 'c'])
    expect(w.isTrusted(3)).toBe(false)
    w.settle()
    expect(w.ids(3)).toEqual(['m', 'n', 'o', 'p'])
    expect(w.settledProblem()).toBeNull()
  })

  test('counts a new row once', () => {
    const w = world(8)
    show(w, 2)

    push(w, () => w.insert({ id: 'new', key: 35, v: 0 }))

    expect(w.cache.totalCount).toBe(9)
    expect(w.ids(0)).toEqual(['a', 'b', 'c', 'new'])
    expect(w.ids(1)).toEqual(['d', 'e', 'f', 'g'])
    expect(w.ids(2)).toEqual(['h'])
    expect(w.problem()).toBeNull()
  })

  test('takes the first row of an empty table', () => {
    const w = world(0)

    push(w, () => w.insert({ id: 'first', key: 1, v: 0 }))

    expect(w.ids(0)).toEqual(['first'])
    expect(w.cache.totalCount).toBe(1)
    expect(w.problem()).toBeNull()
  })

  test('leaves a row that sorts past the cached rows to the server', () => {
    const w = world(12)
    show(w, 0)

    push(w, () => w.insert({ id: 'new', key: 95, v: 0 }))

    expect(w.ids(0)).toEqual(['a', 'b', 'c', 'd'])
    expect(w.problem()).toBeNull()
    w.settle()
    expect(w.cache.totalCount).toBe(13)
  })
})

describe('a row that sorts into a gap between cached pages', () => {
  test('is not taken for the first row of the next page', () => {
    const w = world(16)
    show(w, 12)

    // Sorts between page 0 and page 3, both cached. Where exactly is unknown:
    // pages 1 and 2 are not.
    push(w, () => w.insert({ id: 'new', key: 75, v: 0 }))

    // Page 3 has moved down by a row the cache never held
    expect(w.ids(3)).not.toContain('new')
    expect(w.isTrusted(3)).toBe(false)
    expect(w.problem()).toBeNull()

    w.settle()
    expect(w.ids(3)).toEqual(['l', 'm', 'n', 'o'])
    expect(w.settledProblem()).toBeNull()
  })

  test('is shown at the head of the next page when it moved up into it', () => {
    const w = world(16)
    show(w, 12)

    // `o` leaves page 3 for somewhere between page 0 and page 3
    push(w, () => w.update('o', 75))

    // Every row behind it is at its new offset; only this slot is a guess
    expect(w.ids(3)).toEqual(['o', 'm', 'n', 'p'])
    expect(w.isTrusted(3)).toBe(false)
    expect(w.problem()).toBeNull()

    w.settle()
    expect(w.ids(3)).toEqual(['l', 'm', 'n', 'p'])
    expect(w.settledProblem()).toBeNull()
  })

  test('is shown once when the pages in between are loaded', () => {
    const w = world(16)
    show(w, 12)
    push(w, () => w.insert({ id: 'new', key: 75, v: 0 }))

    show(w, 6)
    show(w, 12)

    const shown = [0, 1, 2, 3, 4].flatMap((page) => w.ids(page) ?? [])
    expect(shown.filter((id) => id === 'new')).toEqual(['new'])
    expect(w.settledProblem()).toBeNull()
  })

  test('is exact when the page before is cached in full', () => {
    const w = world(12)
    show(w, 2)

    // Between the last row of page 0 and the first row of page 1
    push(w, () => w.insert({ id: 'new', key: 45, v: 0 }))

    expect(w.ids(1)).toEqual(['new', 'e', 'f', 'g'])
    expect(w.isTrusted(1)).toBe(true)
    expect(w.problem()).toBeNull()
  })
})

describe('a page response a mutation overtook', () => {
  test('does not overwrite the page the cache has corrected', () => {
    const w = world(12)
    show(w, 2)
    // Page 1 is refetched for an unrelated reason
    w.cache.stale.add(1)
    w.fetchVisible()
    const fetch = w.fetches[0]!
    w.serverReads(fetch)

    // …and while that is in flight, a row is inserted above it
    push(w, () => w.insert({ id: 'new', key: 5, v: 0 }))
    expect(w.ids(1)).toEqual(['d', 'e', 'f', 'g'])

    // The response still shows the page as it was before the insert
    w.respond(fetch)
    expect(w.ids(1)).toEqual(['d', 'e', 'f', 'g'])
    expect(w.isTrusted(1)).toBe(false)

    w.settle()
    expect(w.settledProblem()).toBeNull()
  })

  test('fills a page the cache does not hold, and asks again', () => {
    const w = world(12)
    show(w, 0)
    w.scrollTo(4)
    const fetch = w.fetches.find((pending) => pending.pageIndex === 1)!
    w.serverReads(fetch)

    push(w, () => w.insert({ id: 'new', key: 5, v: 0 }))
    w.respond(fetch)

    // Better than placeholders, but not vouched for
    expect(w.ids(1)).toHaveLength(4)
    expect(w.isTrusted(1)).toBe(false)
    expect(w.fetches.some((pending) => pending.pageIndex === 1)).toBe(true)

    w.settle()
    expect(w.ids(1)).toEqual(['d', 'e', 'f', 'g'])
    expect(w.settledProblem()).toBeNull()
  })

  test('is taken as it is when nothing happened in between', () => {
    const w = world(12)
    show(w, 0)
    w.scrollTo(4)

    w.respond(w.fetches.find((pending) => pending.pageIndex === 1)!)

    expect(w.ids(1)).toEqual(['e', 'f', 'g', 'h'])
    expect(w.isTrusted(1)).toBe(true)
  })
})

describe('a page that is short of rows', () => {
  test('in the middle of the cache does not hide an insert', () => {
    const w = world(16)
    show(w, 0)
    // An insert at the top seeds page 1 with the row that overflows page 0;
    // page 2 is fetched afterwards. Page 1 stays short.
    push(w, () => w.insert({ id: 'top', key: 1, v: 0 }))
    expect(w.ids(1)).toEqual(['d'])
    w.scrollTo(9)
    w.respond(w.fetches.find((pending) => pending.pageIndex === 2)!)
    w.firstVisibleRow = 0
    w.cache.lastVisibleRange = { start: 0, end: 3 }

    push(w, () => w.insert({ id: 'new', key: 15, v: 0 }))

    // The row that moved on to page 2 is one the cache never held
    expect(w.problem()).toBeNull()
    show(w, 9)
    expect(w.settledProblem()).toBeNull()
  })

  test('in the middle of the cache does not take a row on a removal', () => {
    const w = world(16)
    show(w, 0)
    push(w, () => w.insert({ id: 'top', key: 1, v: 0 }))
    w.scrollTo(9)
    w.respond(w.fetches.find((pending) => pending.pageIndex === 2)!)
    w.firstVisibleRow = 0
    w.cache.lastVisibleRange = { start: 0, end: 3 }

    push(w, () => w.remove('b'))

    expect(w.problem()).toBeNull()
    show(w, 9)
    expect(w.settledProblem()).toBeNull()
  })

  test('at the end of the dataset is refilled', () => {
    const w = world(7)
    show(w, 0)
    // Seeds page 1 with one row; the dataset has four on it
    push(w, () => w.insert({ id: 'top', key: 1, v: 0 }))
    expect(w.ids(1)).toEqual(['d'])

    show(w, 4)

    expect(w.ids(1)).toEqual(['d', 'e', 'f', 'g'])
    expect(w.settledProblem()).toBeNull()
  })
})

describe('the end of the dataset', () => {
  test('is not assumed while the count is still out', () => {
    const w = world(12)
    show(w, 0)
    // Sorts past the cached rows: left to the server, count not yet answered
    push(w, () => w.insert({ id: 'x', key: 95, v: 0 }))
    push(w, () => w.remove('x'))
    expect(w.countPending).toBe(true)

    // The cache holds 4 of 12 rows; a second row past them is not the 5th
    push(w, () => w.insert({ id: 'y', key: 96, v: 0 }))

    expect(w.ids(0)).toEqual(['a', 'b', 'c', 'd'])
    w.settle()
    expect(w.settledProblem()).toBeNull()
  })

  test('takes a row behind the last one once every row is cached', () => {
    const w = world(6)
    show(w, 2)

    push(w, () => w.insert({ id: 'last', key: 99, v: 0 }))

    expect(w.ids(1)).toEqual(['e', 'f', 'last'])
    expect(w.cache.totalCount).toBe(7)
    expect(w.problem()).toBeNull()
  })
})

describe('remove', () => {
  test('pulls the rows behind it up', () => {
    const w = world(8)
    show(w, 2)

    push(w, () => w.remove('b'))

    expect(w.ids(0)).toEqual(['a', 'c', 'd', 'e'])
    expect(w.ids(1)).toEqual(['f', 'g', 'h'])
    expect(w.cache.totalCount).toBe(7)
    expect(w.problem()).toBeNull()
  })

  test('of a row on a page that is not cached refetches past the gap', () => {
    const w = world(16)
    show(w, 12)

    // On page 1, above the page on screen
    push(w, () => w.remove('f'))

    expect(w.isTrusted(3)).toBe(false)
    w.settle()
    expect(w.ids(3)).toEqual(['n', 'o', 'p'])
    expect(w.settledProblem()).toBeNull()
  })

  test('twice shrinks the table once', () => {
    const w = world(8)
    show(w, 2)
    push(w, () => w.remove('b'))

    const again = applyRemove(w.cache, 'b', w.pageSize, 0, w.now, 0)

    expect(again).toBeNull()
    expect(w.cache.totalCount).toBe(7)
  })
})

/* ── Pushed changes and page responses racing each other ─────── */
// A page is read by the server at one moment and a change is pushed at
// another, so a page that arrived just before a change may already contain
// it. Nothing in the page says so.

describe('a change pushed after a page that already contains it', () => {
  /**
   * Page 0 is old. A change is made on the server, page 1 is fetched after
   * it, and only then is the change pushed.
   */
  function raced(eventLag: number, change: (w: World) => void) {
    const w = world(12, { eventLag })
    show(w, 0)
    w.now += 1000

    change(w)
    w.scrollTo(2)
    for (const fetch of [...w.fetches]) {
      w.respond(fetch)
    }
    w.now += 1
    w.deliverAll()
    return w
  }

  test('removal: the page is not pulled up a second time', () => {
    const w = raced(100, (world) => world.remove('b'))

    // Page 1 arrived moments before the removal was pushed
    expect(w.isTrusted(1)).toBe(false)
    expect(w.problem()).toBeNull()
    // Its total was already one lower; the removal is not counted again
    expect(w.cache.totalCount).toBe(11)
    w.settle()
    expect(w.ids(0)).toEqual(['a', 'c', 'd', 'e'])
    expect(w.ids(1)).toEqual(['f', 'g', 'h', 'i'])
    expect(w.settledProblem()).toBeNull()
  })

  test('insert: the page is not pushed down a second time', () => {
    const w = raced(100, (world) => world.insert({ id: 'new', key: 5, v: 0 }))

    expect(w.problem()).toBeNull()
    w.settle()
    expect(w.ids(0)).toEqual(['new', 'a', 'b', 'c'])
    expect(w.ids(1)).toEqual(['d', 'e', 'f', 'g'])
    expect(w.settledProblem()).toBeNull()
  })

  test('move: the row is not shown at both positions', () => {
    const w = raced(100, (world) => world.update('f', 15))

    expect(w.problem()).toBeNull()
    w.settle()
    expect(w.ids(0)).toEqual(['a', 'f', 'b', 'c'])
    expect(w.ids(1)).toEqual(['d', 'e', 'g', 'h'])
    expect(w.settledProblem()).toBeNull()
  })

  test('without `eventLag` the removal is applied twice', () => {
    // What the check is there for: the same sequence, trusting the fresh page
    const w = raced(0, (world) => world.remove('b'))

    expect(w.problem()).not.toBeNull()
  })

  test('a page that settled long before is trusted', () => {
    const w = world(8, { eventLag: 100 })
    show(w, 2)
    w.now += 1000

    push(w, () => w.remove('b'))

    expect(w.isTrusted(0)).toBe(true)
    expect(w.isTrusted(1)).toBe(true)
    expect(w.fetches).toHaveLength(0)
    expect(w.ids(0)).toEqual(['a', 'c', 'd', 'e'])
    expect(w.problem()).toBeNull()
  })

  test('a fresh page above the change keeps its trust', () => {
    const w = world(8, { eventLag: 100 })
    show(w, 2)
    w.now += 1000
    // Page 0 is fetched again and is fresh; page 1 is old
    w.cache.stale.add(0)
    show(w, 0)
    expect(w.isTrusted(0)).toBe(true)

    // On page 1: the rows of page 0 are the same before and after
    push(w, () => w.remove('f'))

    expect(w.isTrusted(0)).toBe(true)
    expect(w.ids(1)).toEqual(['e', 'g', 'h'])
    expect(w.fetches).toHaveLength(0)
    expect(w.problem()).toBeNull()
  })

  test('a change of content alone needs no refetch on an old page', () => {
    const w = world(12, { eventLag: 100 })
    show(w, 2)
    w.now += 1000

    push(w, () => w.update('f'))

    expect(w.isTrusted(1)).toBe(true)
    expect(w.fetches).toHaveLength(0)
    expect(w.cache.pages.get(1)![1]!.v).toBe(1)
    expect(w.problem()).toBeNull()
  })

  test('a change to a row on a fresh page has the page fetched again', () => {
    const w = world(12, { eventLag: 100 })
    show(w, 2)

    // The page may show the row where this change moved it to; whether the
    // sort key is the same as before is not something the page can tell
    push(w, () => w.update('f'))

    expect(w.isTrusted(1)).toBe(false)
    w.settle()
    expect(w.settledProblem()).toBeNull()
  })
})

/* ── A request that fails ────────────────────────────────────── */

describe('a page request that fails', () => {
  test('leaves the page free to be asked for again', () => {
    const w = world(12)
    w.scrollTo(8)
    expect(needsFetch(w.cache, 2, w.pageSize)).toBe(false)

    failPage(w.cache, 2)

    expect(w.cache.inflight.has(2)).toBe(false)
    expect(needsFetch(w.cache, 2, w.pageSize)).toBe(true)
  })

  test('keeps a page that was being refetched, still marked stale', () => {
    const w = world(12)
    show(w, 8)
    w.cache.stale.add(2)
    w.fetchVisible()

    failPage(w.cache, 2)

    expect(w.ids(2)).toEqual(['i', 'j', 'k', 'l'])
    expect(w.cache.stale.has(2)).toBe(true)
    expect(needsFetch(w.cache, 2, w.pageSize)).toBe(true)
  })

  test('forgets that a change overtook the request', () => {
    const w = world(12)
    w.scrollTo(8)
    push(w, () => w.insert({ id: 'new', key: 15, v: 0 }))
    expect(w.cache.dirtyInflight.has(2)).toBe(true)

    failPage(w.cache, 2)

    expect(w.cache.dirtyInflight.has(2)).toBe(false)
  })
})

/* ── Doing less work ─────────────────────────────────────────── */

describe('finding a row', () => {
  test('looks on the page the row was last placed on, not through all of them', () => {
    const w = world(40, { view: 40 })
    w.settle()
    let lookups = 0
    const getItemId = w.cache.getItemId
    w.cache.getItemId = (row) => {
      lookups++
      return getItemId(row)
    }

    // Row `z` is the second on page 6 of 10
    push(w, () => w.update('z'))

    expect(w.problem()).toBeNull()
    expect(lookups).toBeLessThanOrEqual(w.pageSize + 1)
  })
})

describe('what a change shows', () => {
  /** Twelve rows on three pages, rows 4–6 on screen. */
  function scrolled() {
    const w = world(12)
    show(w, 8)
    show(w, 4)
    return w
  }
  const upsert = (w: World, row: Row) =>
    applyUpsert(w.cache, row, w.pageSize, w.firstVisibleRow, w.now, 0)

  test('a row replaced on screen is shown', () => {
    const w = scrolled()

    const outcome = upsert(w, { id: 'f', key: 60, v: 1 })

    expect(outcome.changed).toEqual({ start: 5, end: 6 })
    expect(showsChange(w.cache, outcome.changed)).toBe(true)
  })

  test('a row replaced off screen is not', () => {
    const w = scrolled()

    const below = upsert(w, { id: 'k', key: 110, v: 1 })
    const above = upsert(w, { id: 'a', key: 10, v: 1 })

    expect(showsChange(w.cache, below.changed)).toBe(false)
    expect(showsChange(w.cache, above.changed)).toBe(false)
  })

  test('a row inserted above the screen moves what is on it', () => {
    const w = scrolled()

    const outcome = upsert(w, { id: 'new', key: 15, v: 0 })

    expect(outcome.changed).toEqual({ start: 1, end: Infinity })
    expect(showsChange(w.cache, outcome.changed)).toBe(true)
  })

  test('a row inserted below the screen does not', () => {
    const w = scrolled()

    const outcome = upsert(w, { id: 'new', key: 115, v: 0 })

    expect(showsChange(w.cache, outcome.changed)).toBe(false)
  })

  test('a row the cache cannot place changes nothing on any page', () => {
    const w = world(40)

    const outcome = upsert(w, { id: 'new', key: 395, v: 0 })

    expect(outcome.changed).toBeNull()
  })

  test('a removal moves the rows behind it', () => {
    const w = scrolled()

    const outcome = applyRemove(w.cache, 'c', w.pageSize, 4, w.now, 0)

    expect(outcome!.changed).toEqual({ start: 2, end: Infinity })
  })
})

describe('a row count pushed with a change', () => {
  test('replaces the count without a request', () => {
    const w = world(40, { totals: true })

    push(w, () => w.insert({ id: 'new', key: 395, v: 0 }))

    expect(w.cache.totalCount).toBe(41)
    expect(w.countPending).toBe(false)
  })

  test('is not taken while a count from a response is fresh', () => {
    const w = world(8, { eventLag: 5 })
    w.now = 100
    show(w, 4)

    // The page that just arrived may already be newer than this count.
    expect(takeTotal(w.cache, 7, w.now, w.eventLag)).toBe(false)
    expect(w.cache.totalCount).toBe(8)

    w.now += 10
    expect(takeTotal(w.cache, 7, w.now, w.eventLag)).toBe(true)
    expect(w.cache.totalCount).toBe(7)
  })

  test('outlasts a page that was asked for before it', () => {
    const w = world(40, { totals: true })
    w.scrollTo(20)
    const request = w.fetches[0]!
    w.serverReads(request)

    push(w, () => w.insert({ id: 'new', key: 395, v: 0 }))
    w.respond(request)

    // The page read 40 rows; the pushed 41 is the newer count.
    expect(w.cache.totalCount).toBe(41)
  })
})

describe('releasing pages', () => {
  /** A cache with pages 0–9 of 4 rows each. */
  function tenPages() {
    const w = world(40, { view: 40 })
    w.settle()
    return w.cache
  }

  test('nothing is released below the limit', () => {
    const cache = tenPages()

    evictPages(cache, 5, 5, 10)

    expect(cache.pages.size).toBe(10)
  })

  test('the pages furthest from the screen go first', () => {
    const cache = tenPages()

    evictPages(cache, 7, 7, 6)

    expect([...cache.pages.keys()].sort((a, b) => a - b)).toEqual([
      0, 5, 6, 7, 8, 9,
    ])
  })

  test('the first page, the visible ones and their neighbours stay', () => {
    const cache = tenPages()

    evictPages(cache, 4, 5, 1)

    expect([...cache.pages.keys()].sort((a, b) => a - b)).toEqual([
      0, 3, 4, 5, 6,
    ])
  })

  test('a released page is fetched again when it is scrolled to', () => {
    const w = world(40, { maxPages: 4 })
    // Pages 0, 9, 7 and 5 are the four it may keep; page 3 is one too many.
    show(w, 36)
    show(w, 28)
    show(w, 20)
    expect(w.cache.pages.has(9)).toBe(true)
    show(w, 12)
    expect(w.cache.pages.has(9)).toBe(false)

    show(w, 36)

    expect(w.settledProblem()).toBeNull()
  })
})

describe('scrolling fast', () => {
  const range = (start: number) => ({ start, end: start + 30 })

  test('the first report is never fast', () => {
    expect(isFastScroll(null, range(5000), 0, 100)).toBe(false)
  })

  test('rows that pass by the viewport-load are', () => {
    expect(isFastScroll({ start: 0, at: 0 }, range(20), 16, 100)).toBe(true)
  })

  test('a slow scroll is not', () => {
    expect(isFastScroll({ start: 0, at: 0 }, range(3), 16, 100)).toBe(false)
  })

  test('a jump after a pause is not, however far', () => {
    expect(isFastScroll({ start: 0, at: 0 }, range(9000), 400, 100)).toBe(false)
  })

  test('requests for pages left behind are aborted, the others are not', () => {
    const cache = world(40).cache
    const far = new AbortController()
    const near = new AbortController()
    cache.requests.set(2, far)
    cache.requests.set(7, near)

    abortOutside(cache, 6, 8)

    expect(far.signal.aborted).toBe(true)
    expect(near.signal.aborted).toBe(false)
    // Still registered: a response that arrives anyway is used.
    expect(cache.requests.has(2)).toBe(true)
  })
})

/* ── Rows that `compare` treats as equal ─────────────────────── */

describe('tieBreak', () => {
  const byKey = (a: Row, b: Row) => a.key - b.key
  const getItemId = (row: Row) => row.id
  const row = (id: string, key: number): Row => ({ id, key, v: 0 })

  test('`compare` decides wherever it tells two rows apart', () => {
    const comparator = withTieBreak(byKey, getItemId, 'desc')

    expect(comparator(row('a', 10), row('b', 20))).toBeLessThan(0)
    expect(comparator(row('b', 20), row('a', 10))).toBeGreaterThan(0)
  })

  test('`asc` orders equal rows by ascending ID', () => {
    const comparator = withTieBreak(byKey, getItemId, 'asc')

    expect(comparator(row('a', 10), row('b', 10))).toBeLessThan(0)
    expect(comparator(row('b', 10), row('a', 10))).toBeGreaterThan(0)
  })

  test('`desc` orders equal rows by descending ID', () => {
    const comparator = withTieBreak(byKey, getItemId, 'desc')

    expect(comparator(row('a', 10), row('b', 10))).toBeGreaterThan(0)
    expect(comparator(row('b', 10), row('a', 10))).toBeLessThan(0)
  })

  test('a function orders equal rows its own way', () => {
    const comparator = withTieBreak(byKey, getItemId, (a, b) => b.v - a.v)

    expect(comparator({ ...row('a', 10), v: 2 }, row('b', 10))).toBeLessThan(0)
  })

  test('a row compares as equal to itself only', () => {
    const comparator = withTieBreak(byKey, getItemId, 'asc')

    expect(comparator(row('a', 10), row('a', 10))).toBe(0)
  })

  test('a pushed row is placed among its equals where the server has it', () => {
    const items = [row('d', 10), row('c', 10), row('a', 10)]
    const cache = createCacheState<Row>(
      {
        compare: withTieBreak(byKey, getItemId, 'desc'),
        getItemId,
        fetchItems: () => Promise.reject(new Error('not used')),
        fetchCount: undefined,
      },
      { items, total: items.length },
      0,
    )

    applyUpsert(cache, row('b', 10), 4, 0, 1000, 0)

    expect(cache.pages.get(0)!.map(getItemId)).toEqual(['d', 'c', 'b', 'a'])
    expect(cache.stale.has(0)).toBe(false)
  })
})

/* ── `compare` against the server's order ────────────────────── */

describe('in development', () => {
  let warn: ReturnType<typeof spyOn<Console, 'warn'>>

  beforeEach(() => {
    warn = spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warn.mockRestore()
  })

  function cacheOf(
    items: Row[],
    comparator: (a: Row, b: Row) => number = compare,
  ) {
    return createCacheState<Row>(
      {
        compare: comparator,
        getItemId: (row) => row.id,
        fetchItems: () => Promise.reject(new Error('not used')),
        fetchCount: undefined,
      },
      { items, total: items.length },
      0,
    )
  }

  test('a page in `compare` order passes without a word', () => {
    cacheOf(rows(4))

    expect(warn).not.toHaveBeenCalled()
  })

  test('a page out of `compare` order is reported', () => {
    cacheOf([...rows(4)].reverse())

    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]![0])).toContain('not in `compare` order')
  })

  test('two rows that compare as equal are reported', () => {
    cacheOf(rows(4), (a, b) => Math.sign(a.key - b.key) * 0)

    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]![0])).toContain('returned 0')
  })

  test('a `tieBreak` settles the equal rows, so nothing is reported', () => {
    const byKeyOnly = (a: Row, b: Row) => Math.sign(a.key - b.key) * 0

    cacheOf(
      rows(4),
      withTieBreak(byKeyOnly, (row) => row.id, 'asc'),
    )

    expect(warn).not.toHaveBeenCalled()
  })

  test('each is reported once per cache, later pages included', () => {
    const cache = cacheOf([...rows(4)].reverse())
    cache.inflight.add(1)

    settlePage(cache, 1, { items: [...rows(4)].reverse(), total: 8 }, 4, 0)

    expect(warn).toHaveBeenCalledTimes(1)
  })
})

/* ── Random histories ────────────────────────────────────────── */
// Everything above is a sequence someone thought of. These are not: inserts,
// removals, moves, scrolling, and responses arriving in any order, against a
// server that knows what the table should show.

function random(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

interface History {
  seed: number
  steps: number
  pageSize: number
  view: number
  initial: number
  /** Distinct sort keys; few of them means many ties broken by ID */
  keys: number
  /** Ticks a pushed change may trail the server by; 0 pushes at once */
  delay: number
  /** The cache's `maxPages`; left out, every page is kept */
  maxPages?: number
  /** Whether pushed changes carry the server's row count */
  totals?: boolean
}

function play(history: History) {
  const { seed, steps, pageSize, view, keys, delay } = history
  const next = random(seed)
  const int = (below: number) => Math.floor(next() * below)
  let created = 0
  const fresh = (): Row => ({
    id: `r${String(created++).padStart(5, '0')}`,
    key: int(keys),
    v: 0,
  })

  const w = new World({
    rows: Array.from({ length: history.initial }, fresh),
    pageSize,
    view,
    // A change pushed `delay` ticks late can trail a page by that much
    eventLag: delay === 0 ? 0 : delay + 1,
    maxPages: history.maxPages,
    totals: history.totals,
  })
  /** When each unpushed change was made, oldest first */
  const made: number[] = []
  const log: string[] = []

  const fail = (problem: string, where: string): never => {
    throw new Error(
      `${problem} (${where}, ${JSON.stringify(history)})\n` +
        log.slice(-15).join('\n'),
    )
  }
  const check = (where: string) => {
    const problem = w.problem()
    if (problem) {
      fail(problem, where)
    }
  }
  const deliverDue = (all: boolean) => {
    while (made.length > 0 && (all || w.now - made[0]! >= delay)) {
      made.shift()
      w.deliver()
    }
  }
  const settle = (where: string) => {
    deliverDue(true)
    w.settle()
    const problem = w.settledProblem()
    if (problem) {
      fail(problem, where)
    }
  }

  for (let step = 0; step < steps; step++) {
    w.now++
    deliverDue(false)
    const dice = next()

    if (dice < 0.2) {
      const row = fresh()
      w.insert(row)
      made.push(w.now)
      log.push(`insert ${row.id} at ${w.server.indexOf(row)}`)
    } else if (dice < 0.35 && w.server.length > 0) {
      const index = int(w.server.length)
      log.push(`remove ${w.server[index]!.id} at ${index}`)
      w.remove(w.server[index]!.id)
      made.push(w.now)
    } else if (dice < 0.6 && w.server.length > 0) {
      const index = int(w.server.length)
      const row = w.server[index]!
      w.update(row.id, next() < 0.6 ? int(keys) : undefined)
      made.push(w.now)
      log.push(`update ${row.id} ${index} -> ${w.server.indexOf(row)}`)
    } else if (dice < 0.72) {
      const row = int(Math.max(1, w.server.length))
      log.push(`scroll ${row}`)
      w.scrollTo(row)
    } else if (dice < 0.8 && w.fetches.length > 0) {
      const fetch = w.fetches[int(w.fetches.length)]!
      log.push(`server reads page ${fetch.pageIndex}`)
      w.serverReads(fetch)
    } else if (dice < 0.93 && w.fetches.length > 0) {
      const fetch = w.fetches[int(w.fetches.length)]!
      log.push(`response for page ${fetch.pageIndex}`)
      w.respond(fetch)
    } else if (dice < 0.96) {
      w.serverReadsCount()
    } else if (w.countPending) {
      log.push('count')
      w.respondCount()
    }

    if (delay === 0) {
      // Pushed at once, so the cache is never behind: it has to be right
      // after every single step.
      deliverDue(true)
      check(`step ${step}`)
    } else if (step % 60 === 59) {
      // The cache may trail the server; it has to be right once it caught up.
      settle(`step ${step}`)
      log.push('settled')
    }
  }

  settle('end')
}

describe('random histories', () => {
  const shapes = [
    { pageSize: 10, view: 14, keys: 1000 },
    { pageSize: 10, view: 14, keys: 8 },
    { pageSize: 3, view: 4, keys: 1000 },
    { pageSize: 5, view: 17, keys: 6 },
    { pageSize: 2, view: 2, keys: 50 },
    { pageSize: 25, view: 30, keys: 1000 },
  ]

  for (const shape of shapes) {
    const name = `pages of ${shape.pageSize}, ${shape.view} rows on screen, ${shape.keys} sort keys`

    test(`changes pushed at once — ${name}`, () => {
      for (let seed = 1; seed <= 250; seed++) {
        play({
          ...shape,
          seed,
          steps: 300,
          initial: seed % (shape.pageSize * 9),
          delay: 0,
        })
      }
    })

    test(`pages released, counts pushed — ${name}`, () => {
      for (let seed = 1; seed <= 250; seed++) {
        play({
          ...shape,
          seed,
          steps: 300,
          initial: seed % (shape.pageSize * 9),
          delay: seed % 2 === 0 ? 0 : 1 + (seed % 6),
          maxPages: 3 + (seed % 3),
          totals: seed % 3 !== 0,
        })
      }
    })

    test(`changes pushed late — ${name}`, () => {
      for (let seed = 1; seed <= 250; seed++) {
        play({
          ...shape,
          seed,
          steps: 300,
          initial: seed % (shape.pageSize * 9),
          delay: 1 + (seed % 6),
        })
      }
    })
  }

  test('without `eventLag`, late changes corrupt the cache', () => {
    // Guards the test above: if these histories stopped racing, it would pass
    // for the wrong reason.
    let corrupted = 0
    for (let seed = 1; seed <= 100; seed++) {
      const w = lateWithoutLag(seed)
      if (w.settledProblem()) {
        corrupted++
      }
    }
    expect(corrupted).toBeGreaterThan(0)
  })
})

/** A short history with late changes and the freshness check turned off. */
function lateWithoutLag(seed: number) {
  const next = random(seed)
  const int = (below: number) => Math.floor(next() * below)
  const w = new World({ rows: rows(26), pageSize: 4, view: 6, eventLag: 0 })
  let created = 0

  for (let step = 0; step < 120; step++) {
    w.now++
    const dice = next()
    if (dice < 0.25) {
      w.insert({ id: `n${created++}`, key: int(300), v: 0 })
    } else if (dice < 0.45 && w.server.length > 0) {
      w.remove(w.server[int(w.server.length)]!.id)
    } else if (dice < 0.6) {
      w.scrollTo(int(Math.max(1, w.server.length)))
    } else if (dice < 0.8 && w.fetches.length > 0) {
      w.respond(w.fetches[int(w.fetches.length)]!)
    } else {
      w.deliver()
    }
  }
  w.settle()
  return w
}
