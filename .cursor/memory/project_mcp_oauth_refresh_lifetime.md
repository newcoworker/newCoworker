---
name: project-mcp-oauth-refresh-lifetime
description: "MCP OAuth is this app, not Supabase. Refresh tokens are HMAC counters with a 90-day slide. Older counters replay and do not revoke. Existing clients re-authorize once."
metadata:
  node_type: memory
  type: project
  originSessionId: 6aeb
---

Supabase Auth was the MCP authorization server. Its refresh tokens rotate, and a second presenter outside about 10 seconds (another Cursor agent, or a retry that never stored the new token) revokes the session. Production auth logs showed `refresh_token_not_found` after a day of successful refreshes from several AWS IPs, then a brand-new dynamic registration. `grant_types_supported` already included `refresh_token`. Sessions were not timeboxed (`not_after` was null).

This app is now the issuer (`src/lib/mcp/oauth-flow.ts`). Access tokens last one hour (`typ: mcp_access`). Refresh tokens are not stored: each grant holds an encrypted HMAC key and a counter, and the client token is `ncwrt.<grant uuid>.<counter>.<mac>`. Presenting the current counter rotates it. Presenting any older counter returns the current token and slides a 90-day expiry. It does not revoke the grant. A counter that was never issued is rejected and the grant is left alone. Explicit revoke (RFC 7009, or Disconnect for Claude/ChatGPT) sets `revoked_at`.

The resource server still accepts Supabase Auth JWTs, so a connector that is mid-session keeps working until that refresh fails. The next sign-in is against this app. That is the one time an existing client must re-authorize. Metadata is `/.well-known/oauth-authorization-server`. CSRF does not apply to `/api/oauth/token`, `/register`, or `/revoke`. The consent decision stays cookie-authenticated.
