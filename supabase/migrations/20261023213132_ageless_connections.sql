-- Per-business Ageless AI connection.
--
-- Ageless has not published a REST base URL, an auth header, or a
-- list-contacts path. This table stores the key and optional base URL the
-- owner pastes from the developer portal, plus a webhook token we mint so
-- Ageless (or a bridge) can POST new selfie leads at our receiver. One row
-- per business. No end-customer columns: leads land on contacts.
-- Polling does not call the network while the path catalog is unpublished.

create table if not exists public.ageless_connections (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null unique references public.businesses(id) on delete cascade,
  api_key_encrypted text not null default '',
  api_base_url text,
  webhook_token text not null check (char_length(webhook_token) between 24 and 200),
  is_active boolean not null default true,
  last_webhook_at timestamptz,
  last_poll_at timestamptz,
  last_poll_status text check (
    last_poll_status is null or last_poll_status in (
      'ok',
      'api_unpublished',
      'missing_credentials',
      'missing_base_url',
      'http_error',
      'invalid_response',
      'base_url_rejected',
      'skipped'
    )
  ),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint ageless_connections_base_url_chk check (
    api_base_url is null or (
      char_length(api_base_url) <= 300
      and api_base_url ~ '^https://[a-zA-Z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~/-]*)?$'
    )
  )
);

comment on table public.ageless_connections is
  'Ageless AI API key (encrypted) and inbound webhook token. Service role only. No end-customer columns.';

alter table public.ageless_connections enable row level security;

grant select, insert, update, delete on table public.ageless_connections to service_role;
