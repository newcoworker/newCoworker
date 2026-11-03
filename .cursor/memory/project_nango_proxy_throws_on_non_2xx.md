---
name: project_nango_proxy_throws_on_non_2xx
description: "The workspace proxy throws on any non-2xx; branch on status via workspaceProxyStatusForBusiness. A transport=nango row is dead."
metadata: 
  node_type: memory
  type: project
  originSessionId: a33400a3-40c6-4248-a4e5-c352d47a66d4
  modified: 2026-10-07T06:50:00.000Z
---

The OAuth broker is gone. Do not look for `src/lib/nango`, `@nangohq/node`,
`nangoProxyForBusiness`, or `NANGO_*` env vars. Direct Google and Microsoft
OAuth are the only workspace transports.

Calendar event search (`fetchOneCalendarLive` in
`src/lib/calendar-tools/event-search.ts`) calls `workspaceProxyForBusiness`.
That is a direct Google or Graph request with the stored OAuth token, not
Nango. An analysis that still says the precheck goes through Nango is stale.

`workspaceProxyForBusiness` (`src/lib/workspace/proxy.ts`) **throws** on any
non-2xx. `directProviderRequest` throws `DirectTransportError` with
`.response.status` and `.response.data`. A Gmail 403 or Graph 429 arrives as
a rejection, never as a returned `{ status }`.

To branch on a status code, use `workspaceProxyStatusForBusiness`. It returns
`{ status, data }` for a provider error and rethrows a transport failure that
carries no status. `null` means no usable connection: missing row, a leftover
`transport = 'nango'` row (even when `is_active` is true), or a direct row
whose grant is dead.

**Why not normalize inside the base function:** callers null-check the link
and then read `res.data`, relying on the throw for everything else. Returning
error responses globally would make a refused send look successful.

**How to apply:** reach for the status variant only where the code actually
branches on the number. A stray `transport = 'nango'` row is unusable. Do not
call out, do not offer it to the AI or to pickers, and Remove deletes the
database row only. The `transport` column stays. There is no migration that
rewrites those rows. Production had the last one deleted; the guard stays.

The old HTTP pass-through route `POST /api/integrations/nango/proxy` was
deleted in PR #1365. Do not resurrect it.

Related: [[feedback_assert_the_producer_not_the_fixture]] (a fixture that
returns `{ status: 403 }` from the throwing proxy proves nothing),
[[feedback_verify_the_column_is_written]].
