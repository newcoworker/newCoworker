-- Square payment ledger for revenue reporting (analytics PR 2).
--
-- square_booking_payments only knows online booking checkouts. In-person
-- (POS) sales never touched us, so the revenue card had nothing to sum.
-- square_payments is the synced copy of every payment on the merchant
-- account (GET /v2/payments, hourly), online checkout and POS alike.
-- A row whose booking_payment_id is set is an online booking checkout;
-- every other row is in-person / other. booking_payment_id is a soft
-- reference (no FK) so a pruned checkout row cannot cascade into the
-- revenue ledger; the sync re-derives it from square_payment_id /
-- square_order_id on every pass.
--
-- Amounts mirror Square's Payment object: amount_cents is amount_money
-- (excluding tip), tip_cents is tip_money, refunded_cents is
-- refunded_money. Gross collected is amount + tip; net subtracts refunds.
--
-- square_connections gains the sync bookkeeping: payments_synced_at is
-- the last completed listing (null = first run takes a 90-day window),
-- payments_sync_cursor resumes a listing that hit the per-run page cap
-- (JSON: {cursor, beginTime}), and payments_sync_error records why the
-- last run could not list payments. 'insufficient_scopes' is the 403
-- case (grant predates PAYMENTS_READ): the analytics card turns it into
-- a reconnect hint instead of an error. It must persist because the
-- card renders long after the sync run that learned it.

create table public.square_payments (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses (id) on delete cascade,
  square_payment_id text not null,
  square_order_id text,
  location_id text,
  status text not null,
  source_type text,
  amount_cents integer not null default 0,
  tip_cents integer not null default 0,
  refunded_cents integer not null default 0,
  currency text not null default 'USD',
  customer_id text,
  buyer_email text,
  buyer_phone text,
  -- Set by privacy erasure: buyer identity is stripped and the sync
  -- must not re-populate it from Square on the next listing.
  buyer_redacted boolean not null default false,
  booking_payment_id uuid,
  created_at_square timestamptz not null,
  updated_at_square timestamptz,
  synced_at timestamptz not null default now(),
  constraint square_payments_amounts_chk
    check (amount_cents >= 0 and tip_cents >= 0 and refunded_cents >= 0)
);

create unique index uq_square_payments_business_payment
  on public.square_payments (business_id, square_payment_id);

create index idx_square_payments_business_created
  on public.square_payments (business_id, created_at_square desc);

create index idx_square_payments_booking_payment
  on public.square_payments (booking_payment_id)
  where booking_payment_id is not null;

alter table public.square_payments enable row level security;

grant select, insert, update, delete on table public.square_payments to service_role;

alter table public.square_connections
  add column if not exists payments_synced_at timestamptz,
  add column if not exists payments_sync_cursor text,
  add column if not exists payments_sync_error text;

-- Hourly payments sync. Call chain mirrors the other sweeps:
--   pg_cron -> net.http_post -> Edge `square-payments-sync`
--                            -> Next.js POST /api/internal/square-payments-sync
-- Bearer and Edge base URL come from Vault via public._cron_vault_read.
-- Hourly at :17 so POS sales land on the revenue card within the hour
-- without colliding with the on-the-hour jobs.

do $unschedule$
begin
  perform cron.unschedule('edge-square-payments-sync')
  where exists (
    select 1 from cron.job where jobname = 'edge-square-payments-sync'
  );
end
$unschedule$;

select cron.schedule(
  'edge-square-payments-sync',
  '17 * * * *',
  $$
  select net.http_post(
    url := public._cron_vault_read('edge_base_url') || '/functions/v1/square-payments-sync',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || public._cron_vault_read('internal_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 160000
  );
  $$
);
