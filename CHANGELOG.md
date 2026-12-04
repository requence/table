# @requence/table

## 1.3.0

### Minor Changes

- 9e8f715: Make long, live tables cheaper to scroll and to keep up to date.

  **Rendering**

  - Rows are memoized. A scroll renders the rows that come into view, not the
    ones that stay; the render function of `VirtualTable.Body` runs again for a
    visible row only when `VirtualTable` is rendered by its parent.
  - Rows can be keyed by item. The new `getRowKey` prop of `VirtualTable` gives a
    row a stable key, so it keeps its DOM node and local state when rows are
    inserted or removed above it. `useTableCache` returns one, and `{...cache}`
    wires it up.
  - `upsert()` and `remove()` render once per animation frame instead of once per
    call, and not at all when neither a visible row, `totalCount` nor `loading`
    changed.
  - `upsert()` and `remove()` look a row up on the page it was last placed on
    instead of searching every cached page.

  **Fetching**

  - `fetchItems` receives `{ signal }` as a third argument. The signal is aborted
    when the page was scrolled away before the response arrived, on `reset()` and
    on unmount. Using it is optional.
  - While the rows pass faster than a viewport-load per 100 ms, no page is
    requested; the visible pages are requested once the scrolling settles.
  - A page request that fails no longer leaves the page marked as loading for
    good. The page is requested again the next time it is on screen during a
    scroll or a pushed change. The rejection still surfaces as an unhandled
    rejection.
  - `upsert(item, { total })` and `remove(id, { total })` take the row count from
    the event and skip the `fetchCount` request. `MutationOptions` is exported.
  - The new `maxPages` option releases the pages furthest from the viewport once
    more than that many are cached. It defaults to `Infinity`: released pages
    leave gaps, and visible pages behind a gap are refetched rather than shifted
    when a row is pushed.

  **Very long tables**

  - The body of `VirtualTable` is at most 15 million pixels tall. Beyond that the
    scroll position is scaled, so every row can be reached where browsers used to
    cut the table off. Scrolling is proportionally coarser there, and scroll
    correction approximate. `scrollTop`, `scrollTo`, `scrollBy` and `onScroll`
    keep working in the dataset's pixels.

  **Worth knowing when upgrading**

  - A test that asserts on the DOM right after `upsert()` or `remove()` has to
    wait for the next animation frame.
  - Code that builds a `TableCache` object by hand, such as a mock, needs a
    `getRowKey`.
  - A render function that reads from a mutable store of its own has to make sure
    a change re-renders the component that renders `VirtualTable`.

- d9ab2b9: Fix the ways `useTableCache` could show pushed rows in the wrong position.

  The cache keeps rows in page slots addressed by offset, and every pushed change
  moves offsets. Several of those moves were not followed through, so a list kept
  live by a subscription could show a row in the wrong place, twice, or not at all
  until the next `reset()`.

  - **A changed row is moved.** `upsert()` replaced a cached row in place whatever
    its new sort key was. It now stays in place only while it still sorts between
    its neighbours; otherwise it is taken out and placed again, with the same
    scroll correction as a removal followed by an insert.
  - **A change to a row on a page that is not cached is no longer dropped.** It
    was ignored outright, so a row that now sorts into the cached rows never
    appeared there. It is placed if it sorts within them, and because the row
    left a position the cache cannot see, cached pages beyond the first gap are
    refetched rather than trusted. The same holds for a removal of such a row.
  - **A row that sorts into a gap between cached pages is no longer taken for the
    first row of the next page.** It was inserted there as if that were its
    position, and showed up a second time once the pages in between were loaded.
    It is still shown there, so the rows behind it keep their new offsets, but the
    page is marked stale and refetched.
  - **A page response that a mutation overtook no longer overwrites the cache.**
    A fetch started before an `upsert()`/`remove()` used to replace a page the
    cache had already corrected, with the rows from before the change. Such a
    response is now only used to fill a page the cache does not hold in full, and
    the page is fetched again either way.
  - **A short page in the middle of the cache no longer hides a shift.** An insert
    that ended in a page with room left the pages behind it untouched, although
    the row that moved on was one the cache never held; a removal appended the
    next page's first row to a page that was already missing rows.
  - **The end of the dataset is recognised by rows, not by page index.** A last
    page that was short of rows counted as complete and was never refilled, and a
    `totalCount` that did not yet include rows left to `fetchCount` let the cache
    append behind a row that was not the last one.

  Pages whose rows can no longer be vouched for are kept and rendered, but marked
  stale: nothing is derived from them, and they are refetched while visible.

  **Changes that race with a fetch.** A pushed change and a page or count response
  travel separately, so a response can already contain a change that is pushed
  only afterwards. Applying it a second time showed a row twice, or counted a
  removal twice. The new `eventLag` option (milliseconds, default `250`) is the
  longest a pushed change may trail a response that already contains it:

  - A page that settled within that window is not used to derive positions when a
    change arrives that moves rows or touches one of its rows. It keeps rendering
    and is refetched.
  - A `totalCount` that settled within that window is not adjusted again by a
    removal.
  - A count response that a later count request overtook is discarded.
  - Rows the cache cannot place yet are left to `fetchCount` instead of being
    counted twice.

  Set `eventLag` to `0` if changes are never pushed after a response that contains
  them. A larger value costs refetches, never correctness.

  `useTableCache` now has a test suite (`bun test`): one scenario per error above,
  the races, and random histories checked against a simulated server.

  `compare` has to order rows exactly as `fetchItems` returns them, tiebreaker
  included — that part the cache cannot repair. In development it now checks every
  fetched page against the comparator and warns once if a page is out of order, and
  once if two different rows compare as equal.

  **Tiebreaker.** The new `tieBreak` option orders the rows `compare` treats as
  equal: `'asc'` or `'desc'` by `getItemId`, or a comparator of its own. It has to
  match the last `ORDER BY` term of the server, so there is no default.

  The scroll correction for rows that sorted above every cached page is gone with
  the branch it belonged to: page 0 is always cached, so it could not be reached.

## 1.2.0

### Minor Changes

- 3c41a7b: Give every mounted `useTableCache` its own cache.

  The cache used to live in a module-level map keyed on the caller's key string, so
  two components mounted at the same time with the same key shared one `CacheState`
  — one `pages`, one `totalCount`, one `knownIds` — while `fetchItems` /
  `fetchCount` were re-pointed at whichever instance rendered most recently. One
  instance's rows then sat under the other instance's count: a filtered table
  rendered its real rows followed by placeholders that no scroll or resize could
  repair, because `getItem()` had nothing to return for them. Caches are now owned
  by the hook instance, so a duplicate key cannot corrupt either table, and the
  unmount sweep (a prefix match that also deleted `tasks-list` when `tasks`
  unmounted) is gone along with the cleanup timer they shared.

  A key names one dataset for one mounted instance. The initial page-0 fetch is
  still shared per key — nothing survives a Suspense throw to tell two instances
  apart — so an instance that mounts into a key another one already holds refetches
  page 0 through its own `fetchItems`, replacing a page, and a `total`, that came
  from a different filter or sort. It also warns in development.

  A failed initial fetch now reaches the nearest error boundary. Throwing the
  rejected promise left the Suspense boundary in its fallback indefinitely; the
  failure is recorded and re-thrown by the retry instead. Retries within a short
  grace window re-throw it rather than refetching, and once that window passes the
  key is clean, so resetting the boundary or remounting tries again instead of
  re-throwing forever. The same window retires a page-0 fetch whose tree was
  abandoned mid-load, so a later mount on that key no longer seeds itself from an
  arbitrarily old snapshot.

  Two behaviours change for callers: components that deliberately shared a cache by
  sharing a key now each fetch their own data, and a real unmount releases the
  cache, so a later remount fetches fresh instead of reusing what was left behind.

## 1.1.9

### Patch Changes

- 61b5899: Stop `useTableCache.remove()` from shrinking the table for an ID it never had.
  The count was decremented unconditionally, so a duplicate removal — a
  re-delivered event, or two producers reporting the same change — or a removal
  for an ID outside the current filter dropped `totalCount` below the number of
  rows actually held, silently hiding cached rows until the next full fetch.
  Removed IDs are now tombstoned in `knownIds` (cleared by `upsert` when the item
  re-enters the set) so repeated removals are no-ops, and an unknown ID defers to
  `fetchCount` instead of guessing — the cache cannot tell an item on a
  never-fetched page from one that was never in the result set. A removal of a
  known ID also schedules the debounced `fetchCount`, correcting any drift that
  has already accumulated.

## 1.1.8

### Patch Changes

- b7a1b50: Fix `useTableCache` leaving a visible page permanently short in static
  viewports. `remove()` relies on `fetchPage` to refill a page when
  `surgicalPull` hits an uncached neighbor, but that refill was only triggered
  by `onRangeChange` — which never re-fires when the visible range doesn't
  change (no scroll/resize, e.g. top-N previews). `upsert()`/`remove()` now
  re-run the fetches for the last visible range themselves; `fetchPage`'s
  guards keep this a no-op when nothing needs repair.

## 1.1.7

### Patch Changes

- ef18681: Fix upsert into an empty cache (0→1 item transition). When the initial fetch
  returned zero items, subsequent subscription upserts skipped the empty page and
  never stored the item, causing the table to render an empty row.

## 1.1.6

### Patch Changes

- 3b20f1f: Replace useEffectEvent with useRef+useCallback for stableGetItemId and
  stableCompare in useTableCache. useEffectEvent-wrapped functions throw
  when called during the React render phase, which happens when urql's
  useSubscription invokes the handler inside a useState updater.

## 1.1.5

### Patch Changes

- affa832: Fix upsert not rendering items that sort after the last cached page when it is
  the terminal page. Previously, new items appended at the end always deferred to
  fetchCount — incrementing totalCount (creating empty space) without placing the
  item on any page. Now the item is inserted directly when the last cached page
  covers the tail of the dataset. Also stabilise callback identities with
  useEffectEvent and memoise the returned cache object.

## 1.1.4

### Patch Changes

- 2c091ec: Fix DOM element reuse in VirtualTable empty state which could leak background skeleton rows. Enable vertical and horizontal centering of empty state contents by adding the `grow` style to its flex wrapper.

## 1.1.3

### Patch Changes

- 8062947: Allow `useTableCache` key to be a `string`, `number`, or an array of both. Array keys are joined with `'-'` internally, avoiding manual string concatenation when combining dynamic parameters like sort field, direction, and filters. The `CacheKey` type is now exported.

## 1.1.2

### Patch Changes

- [`2cdb14a`](https://github.com/requence/table/commit/2cdb14a37712605b31900766b5957fce3c249488) Thanks [@Torsten85](https://github.com/Torsten85)! - code cleanup

## 1.1.1

### Patch Changes

- [`12b22f7`](https://github.com/requence/table/commit/12b22f7300ec4cbc28bd85dea71478f812919d99) Thanks [@Torsten85](https://github.com/Torsten85)! - Fix header row inheriting data row height in empty state

- [`6e2d6c7`](https://github.com/requence/table/commit/6e2d6c77b5d3dec0f05865fd8ecf6ef19345704b) Thanks [@Torsten85](https://github.com/Torsten85)! - Fix laggy column resizing when React re-renders during drag

## 1.1.0

### Minor Changes

- [`6348596`](https://github.com/requence/table/commit/6348596e66058f3e9f23e6fbcecc96baf9254ded) Thanks [@Torsten85](https://github.com/Torsten85)! - VirtualTable: expose imperative ref handle (`scrollTop`, `scrollBy`), add `onScroll` and `adjustScrollPosition` props, support callback-form `className`/`style` receiving parsed column definitions, export `VirtualTableColumnDef` type, allow extra column props via `TExtras` generic, render skeleton rows as tiled SVG background image.

  useTableCache: rename `handleRangeChange` to `onRangeChange`, require `rowHeight` option for scroll correction, return `ref` and `getTotalCount`, correct scroll position on insert/remove above viewport, replace page invalidation with surgical shift/pull, defer cleanup for StrictMode compatibility.

- [`1d3ee15`](https://github.com/requence/table/commit/1d3ee15d0b9bf0ae824c3457d567c7c437b0150c) Thanks [@Torsten85](https://github.com/Torsten85)! - Add `safariOnly` option to smooth scrolling config (default `true`), so the rAF lerp only activates in Safari where it is needed.

## 1.0.1

### Patch Changes

- [`2896633`](https://github.com/requence/table/commit/289663366ef0bf8a24c192a763afd68c1104e3d1) Thanks [@Torsten85](https://github.com/Torsten85)! - Fix broken bundle output caused by Bun bundler barrel re-export bug

## 1.0.0

### Major Changes

- [`9cd60f0`](https://github.com/requence/table/commit/9cd60f045ac8a0332a283f70e0962250c8502264) Thanks [@Torsten85](https://github.com/Torsten85)! - Initial release of `@requence/table` — a headless virtualized table for React.

  - `VirtualTable` compound component with slot-based API (Header, Column, Body, Row, Cell, SkeletonRow, Empty, Footer)
  - CSS Grid layout with resizable columns (drag handles, min/max width, fr value tracking)
  - Virtual scrolling with configurable overscan and `flushSync` for flicker-free rendering
  - `useTableCache` — Suspense-compatible paginated data cache with sort-aware upsert/remove mutations
  - `useTableColumnWidths` — column width persistence via localStorage
  - Factory functions (`createTableHeader`, `createTableColumn`, etc.) for baking in default props
