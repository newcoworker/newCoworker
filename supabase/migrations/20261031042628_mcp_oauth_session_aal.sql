-- Stamp the browser session's authenticator assurance level on an MCP
-- connector grant. The admin UI requires aal2 (hasAdminMfa). A cross-business
-- connector call requires the same level, frozen at approval time because
-- refresh has no browser session. Null is an older grant: unknown, not aal2.
-- grants: none (session_aal columns): existing tables already grant service_role.

alter table public.mcp_oauth_authorizations
  add column if not exists session_aal text
    check (session_aal is null or session_aal in ('aal1', 'aal2'));

alter table public.mcp_oauth_grants
  add column if not exists session_aal text
    check (session_aal is null or session_aal in ('aal1', 'aal2'));
