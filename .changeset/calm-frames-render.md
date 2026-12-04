---
'@requence/table': minor
---

Make long, live tables cheaper to scroll and to keep up to date.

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
