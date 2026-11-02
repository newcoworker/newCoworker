---
name: mcp-platform-admin-cross-business
description: Connector platform admin can pass business_id for any tenant; everyone else stays on membership
metadata:
  node_type: memory
  type: project
  originSessionId: mcp-admin-cross-business
  modified: 2026-10-31T03:30:00.000Z
---

The MCP connector grants cross-business access only to the platform admin
who signed the connector in from an MFA session. That is `hasAdminMfa`
(`ADMIN_EMAIL` and `aal2`), the same check as the admin UI. Email alone is
not enough. The level is read from the browser session at authorize and
again at approve (`signedInMcpUser`), stored on `mcp_oauth_grants.session_aal`,
and copied into each access token's `aal` claim. A missing claim, `aal1`,
or a grant from before this column is not MFA. Refresh keeps the level
frozen on the grant. A client flag, header, or `adminViewAsBusinessId` is
not copied. `authFromContext` copies `aal` only when it is exactly `aal1`
or `aal2`.

The grant also requires `auth.client`, which the MCP route sets after it
verifies the bearer. The dashboard-chat bridge leaves `client` unset, so a
pinned chat turn does not gain the fleet. View-as stays the bridge pin.

`toAuthUser` still sets `isAdmin: false`. Omitting `business_id` resolves
through `listAccessibleBusinesses` (membership only). An explicit id is
role-checked in `mcpBusinessRoleOutcome`. When membership does not already
allow the action and the caller is a connector platform admin, the business
row must exist and the call is granted owner. The admin's connector is not
stamped onto that tenant.

Every such call is `logAdminAction` (`admin.mcp_cross_business` in
`system_logs`: actor email, user id, tool, redacted args, business, time).
The tool text names the business. Structured output is unchanged.
`search_platform_businesses` is the admin directory (id and name). It is
excluded from the dashboard-chat bridge.

HQ owner fleet `list_system_logs` is unchanged. When that caller is also the
platform admin, a fleet read or a read of a tenant they do not belong to is
audited on the HQ path, because the role check there is against HQ.

Actions still run through the normal tool code (no service-role tool, no
SQL). Billing pause and other per-business rules stay inside those paths.

The drip-queue web routes (`/api/aiflows/[id]/repace` and `cancel-queued`)
opt into the same bar: `requireBusinessRole(..., { adminRequiresMfa: true })`.
Other dashboard routes still bypass on email alone. A password-only admin
session is a member of those two routes, nothing more.

**How to apply:** do not add a second admin list. Do not treat email alone
as the admin. Do not set `isAdmin` on `toAuthUser`. A new plan tier belongs
in `PLAN_TIERS`; the cross-business refusal matrix iterates that list plus
`BUSINESS_ROLES`, and every MCP tool whose input schema has `business_id`
(from `allMcpTools`, not a hand list). `search` answers a foreign business
with an empty list. `fetch` has no `business_id` field: the business is
inside the id, and the matrix still refuses an id for another business
before the contact, thread, or call read. `search_platform_businesses`
is admin-only and has no `business_id`; `aal1` and a missing level are
refused before the query, and `aal2` is allowed. Every other business-scoped
tool throws. An existing connector must be connected again after MFA
before cross-business calls work.

`get_flow_run_captures` reads the private `aiflow-screenshots` bucket for one
run. Legacy files are `{business_id}/{run_id}/step-N.jpg` and `.html` (and
`step-N-before`). Debug max (PR #2182) adds
`step-N/attempt-K/action-M-before|after.jpg|.html` plus
`step-N/attempt-K/manifest.json` (text/plain). Only a connector platform
admin at aal2 receives those nested objects. Everyone else does not open
the step-N or attempt-K folders, so a skipped-name count cannot reveal
them. An admin email at aal1, or with no connector client, is in that
everyone-else group even on a business they own. The folder walk stops
after 64 storage list calls. With no step, step folders are opened from
the lowest number, so a cut keeps those. Passing step opens only that
step folder and its attempts, which is how step 23 of a long HomeLight
run is read. Owners and managers still get the legacy files for their
own business. Signing uses
`signAiFlowCapturePaths` (10-minute TTL), the same helper as the dashboard
investigate view. The service-role key stays on the server. Staff is refused
(`manage_aiflows`). A run whose row is for a different business than the one
the call was authorized for is "Run not found" and storage is not listed.
Inlined page source is capped at 4 files and labeled untrusted third-party
content. The tool is connector-only (`MCP_BRIDGE_EXCLUDED`).
