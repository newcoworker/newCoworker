-- Per-business Square connections and the online checkout rows that tie a
-- Square payment to a booking.
--
-- A business is "on" once it has a live token pair. There is no platform
-- feature flag. Sandbox versus production is stored on the row from the
-- application id that minted the grant, so a later credential change cannot
-- send a sandbox token to production.
--
-- square_booking_payments is the hold: a pending row blocks the slot until
-- it expires, and the webhook turns a completed Square payment into the
-- calendar booking. Disconnecting Square cancels pending rows and leaves
-- already-booked ones in place.

create table public.square_connections (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null unique references public.businesses (id) on delete cascade,
  merchant_id text not null,
  merchant_name text,
  location_id text,
  location_name text,
  currency text not null default 'USD',
  access_token_encrypted text not null default '',
  refresh_token_encrypted text not null default '',
  token_expires_at timestamptz,
  scopes text,
  environment text not null default 'production',
  is_active boolean not null default true,
  needs_reauth boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint square_connections_environment_chk
    check (environment in ('production', 'sandbox'))
);

create index square_connections_merchant_idx
  on public.square_connections (merchant_id);

alter table public.square_connections enable row level security;

grant select, insert, update, delete on table public.square_connections to service_role;

create table public.square_booking_payments (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses (id) on delete cascade,
  resume_token text not null,
  meeting_type_id uuid references public.booking_meeting_types (id) on delete set null,
  kind text not null,
  amount_cents integer not null,
  currency text not null,
  status text not null,
  start_at timestamptz not null,
  start_local text,
  attendee_email text not null,
  square_payment_id text,
  square_order_id text,
  square_payment_link_id text,
  checkout_url text,
  square_customer_id text,
  catalog_object_id text,
  intent jsonb not null,
  expires_at timestamptz not null,
  paid_at timestamptz,
  booked_event_id text,
  manage_link text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint square_booking_payments_kind_chk
    check (kind in ('full', 'deposit')),
  constraint square_booking_payments_status_chk
    check (status in (
      'pending', 'fulfilling', 'booked', 'failed', 'canceled', 'needs_refund', 'refunded'
    )),
  constraint square_booking_payments_amount_chk
    check (amount_cents between 50 and 5000000)
);

create unique index uq_square_booking_payments_resume
  on public.square_booking_payments (resume_token);

-- One open checkout per person per slot. A second submit reuses the row.
create unique index uq_square_booking_payments_open_slot
  on public.square_booking_payments (business_id, attendee_email, start_at)
  where status in ('pending', 'fulfilling');

create index idx_square_booking_payments_hold
  on public.square_booking_payments (business_id, status, start_at);

create index idx_square_booking_payments_order
  on public.square_booking_payments (square_order_id)
  where square_order_id is not null;

alter table public.square_booking_payments enable row level security;

grant select, insert, update, delete on table public.square_booking_payments to service_role;

-- Full charge versus deposit. The amount column is what Square collects
-- online. A deposit leaves the rest to be taken in person on Square.
alter table public.booking_meeting_types
  add column if not exists payment_kind text not null default 'full',
  add column if not exists square_catalog_object_id text,
  add column if not exists square_catalog_object_name text;

alter table public.booking_meeting_types
  add constraint booking_meeting_types_payment_kind_chk
    check (payment_kind in ('full', 'deposit'));

alter table public.booking_pages
  add column if not exists payment_kind text not null default 'full';

alter table public.booking_pages
  add constraint booking_pages_payment_kind_chk
    check (payment_kind in ('full', 'deposit'));
