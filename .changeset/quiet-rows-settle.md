---
'@requence/table': minor
---

Fix the ways `useTableCache` could show pushed rows in the wrong position.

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
