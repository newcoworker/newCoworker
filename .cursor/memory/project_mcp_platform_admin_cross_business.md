---
name: mcp-platform-admin-cross-business
description: Connector platform admin can pass business_id for any tenant; everyone else stays on membership
metadata:
  node_type: memory
  type: project
  originSessionId: mcp-admin-cross-business
  modified: 2026-10-31T01:30:00.000Z
---

The MCP connector grants cross-business access only to the platform admin.
That is the existing `ADMIN_EMAIL` check (`isAdminEmail` in
`src/lib/auth/admin-aal.ts`), the same one `getAuthUser().isAdmin` uses.
It is computed from the verified token email. A client flag, header, body
field, or `adminViewAsBusinessId` stuffed into the bearer extra does not
count: `authFromContext` copies only userId, email, client, and oauthClientId.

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

**How to apply:** do not add a second admin list. Do not set `isAdmin` on
`toAuthUser`. Do not copy unknown extra fields in `authFromContext`. A new
plan tier belongs in `PLAN_TIERS`; the cross-business refusal matrix iterates
that list plus `BUSINESS_ROLES`.
