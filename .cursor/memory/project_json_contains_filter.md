---
name: json-contains-filter
description: ".contains() on a JSON array of objects is sent as {[object Object]} and matches nothing. Use containsJson()."
metadata:
  node_type: memory
  type: project
  originSessionId: json-contains-filter
---

supabase-js `.contains()` formats a JavaScript array with `Array.join`. An
object element becomes the text `[object Object]`, so the query string is
`cs.{[object Object]}`. `.filter(column, "cs", value)` and `.not(column,
"cs", value)` do the same when `value` is a raw object or array, because
the client interpolates it with a template string. A jsonb `@>` filter then
matches nothing and the API may reject the literal. No error at the call
site. A mocked query builder records the array you passed and stays green.

Shipped in PR #2183 (merged 2026-10-31) on the emailed-screenshot scan.
The nightly screenshot prune failed every night from 2026-11-01 through
2026-11-10 and deleted nothing. The same shape had been in
`src/lib/ai-flows/doc-source.ts` since July 2026, so an emailed PDF or DOCX
never passed the ownership gate.

A plain object passed to `.contains()` is JSON.stringified and is fine
(system_logs `payload` lookups). A primitive array is the SQL array
literal and is correct for `text[]` columns (`tags`, `alias_e164s`,
`labels`, `recipients`). Do not route those through the JSON helper.

**How to apply:** jsonb / json containment uses `containsJson()` from
`src/lib/supabase/json-contains.ts`. It sends `JSON.stringify(value)` on
the `cs` operator. The lint rule `ncw/no-json-contains-object`
fails the broken shape and names that helper. Edge functions that already
pass `JSON.stringify(...)` to `.filter(..., "cs", ...)` are the same
encoding. Prove a new filter with a real supabase-js query string
(`tests/json-contains.test.ts`) or the local stack
(`tests/worker-integration/json-contains.itest.ts`), not a mock that
swallows `.contains()`.
