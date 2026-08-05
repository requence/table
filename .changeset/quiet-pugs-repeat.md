---
'@requence/table': patch
---

Stop `useTableCache.remove()` from shrinking the table for an ID it never had.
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
