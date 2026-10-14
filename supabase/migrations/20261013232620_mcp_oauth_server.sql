-- MCP OAuth 2.1 authorization server (our own, not Supabase Auth).
--
-- Supabase Auth was the issuer for /api/mcp. Its refresh tokens rotate, and
-- a second presenter outside a few seconds (another Cursor agent, or a retry
-- that did not store the new token) revokes the whole session. Clients then
-- sit in authentication_required until a person signs in again.
--
-- These tables are the replacement issuer. Refresh tokens are not stored:
-- each grant holds an encrypted HMAC key and a counter, and the token the
-- client holds is HMAC(key, grant id, counter). A database read cannot be
-- replayed. Access is service_role only.

create table if not exists public.mcp_oauth_clients (
  id uuid primary key default gen_random_uuid(),
  client_name text,
  client_uri text,
  logo_uri text,
  redirect_uris text[] not null,
  grant_types text[] not null,
  -- none: public client (Cursor, ChatGPT). The other two are confidential
  -- (Claude sends client_secret_post).
  token_endpoint_auth_method text not null
    check (token_endpoint_auth_method in ('none', 'client_secret_post', 'client_secret_basic')),
  -- sha256 hex of the secret. Null for public clients. The secret itself is
  -- returned once at registration and never stored.
  client_secret_hash text,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table if not exists public.mcp_oauth_authorizations (
  id text primary key,
  client_id uuid not null references public.mcp_oauth_clients(id),
  user_id uuid not null,
  email text not null,
  redirect_uri text not null,
  scope text not null,
  resource text,
  state text,
  code_challenge text not null,
  code_challenge_method text not null,
  -- sha256 hex of the authorization code. Null until the user approves.
  -- The code itself is returned once in the redirect and never stored.
  code_hash text,
  status text not null
    check (status in ('pending', 'approved', 'denied', 'consumed')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists mcp_oauth_authorizations_client_idx
  on public.mcp_oauth_authorizations (client_id);

-- The token endpoint looks a code up by its hash. Unique so two approvals
-- cannot share one, and so maybeSingle is a single row.
create unique index if not exists mcp_oauth_authorizations_code_hash_idx
  on public.mcp_oauth_authorizations (code_hash)
  where code_hash is not null;

create table if not exists public.mcp_oauth_grants (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.mcp_oauth_clients(id),
  user_id uuid not null,
  email text not null,
  scope text not null,
  resource text,
  -- AES-GCM envelope of the per-grant HMAC key (encryptIntegrationSecret).
  hmac_key_encrypted text not null,
  -- Highest refresh-token counter issued. Older counters stay valid until
  -- revoke or expiry so a concurrent refresh does not kill the grant.
  counter bigint not null,
  rotated_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists mcp_oauth_grants_user_idx
  on public.mcp_oauth_grants (user_id)
  where revoked_at is null;

alter table public.mcp_oauth_clients enable row level security;
alter table public.mcp_oauth_authorizations enable row level security;
alter table public.mcp_oauth_grants enable row level security;

-- No policies: service_role bypasses RLS. anon and authenticated are denied.
grant select, insert, update, delete on table public.mcp_oauth_clients to service_role;
grant select, insert, update, delete on table public.mcp_oauth_authorizations to service_role;
grant select, insert, update, delete on table public.mcp_oauth_grants to service_role;
