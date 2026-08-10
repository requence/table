---
'@requence/table': minor
---

Give every mounted `useTableCache` its own cache.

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
