-- Per-business Setmore Pro connection.
--
-- Setmore issues a refresh token after API access is approved. There is no
-- sandbox. The app stores the refresh token encrypted and exchanges it for a
-- short-lived access token in process memory. This table stays empty until
-- SETMORE_PRO_ENABLED is true and an owner pastes a token. This file does
-- not write any live tenant row.

create table if not exists public.setmore_connections (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null unique references public.businesses(id) on delete cascade,
  refresh_token_encrypted text not null check (char_length(refresh_token_encrypted) > 0),
  default_service_key text check (
    default_service_key is null or char_length(btrim(default_service_key)) between 1 and 200
  ),
  default_staff_key text check (
    default_staff_key is null or char_length(btrim(default_staff_key)) between 1 and 200
  ),
  account_label text check (
    account_label is null or char_length(btrim(account_label)) between 1 and 200
  ),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.setmore_connections is
  'Setmore Pro refresh token and booking defaults. Service role only. No end-customer columns.';

alter table public.setmore_connections enable row level security;

grant select, insert, update, delete on table public.setmore_connections to service_role;
