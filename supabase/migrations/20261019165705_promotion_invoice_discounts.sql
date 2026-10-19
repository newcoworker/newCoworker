-- Per-invoice promo discounts.
--
-- promotion_redemptions stores the checkout session's amount_discount, which
-- is only the first invoice. A repeating coupon (3 months at 20% off) kept
-- reporting that first slice. Each paid invoice writes one row here, keyed by
-- the Stripe invoice id so a redelivered invoice.paid cannot double-count.
-- The admin total is the sum of these rows, plus a checkout amount only for
-- a redemption that has no invoice rows yet (history from before this table).

create table if not exists public.promotion_invoice_discounts (
  stripe_invoice_id text primary key,
  promotion_id uuid not null references public.promotions(id) on delete restrict,
  business_id uuid not null references public.businesses(id) on delete cascade,
  amount_discounted_cents integer not null check (amount_discounted_cents > 0),
  created_at timestamptz not null default now()
);

create index if not exists promotion_invoice_discounts_promotion_idx
  on public.promotion_invoice_discounts (promotion_id, created_at desc);

create index if not exists promotion_invoice_discounts_business_idx
  on public.promotion_invoice_discounts (promotion_id, business_id);

alter table public.promotion_invoice_discounts enable row level security;
-- No policies: service_role only, same posture as promotion_redemptions.
grant select, insert, update, delete on table public.promotion_invoice_discounts to service_role;

comment on table public.promotion_invoice_discounts is
  'One row per Stripe invoice that a signup promo discounted. Unique on the invoice id so invoice.paid retries cannot double-count. The admin discounted total sums this table.';

-- Totals for the admin table. redemption_count and last_redeemed_at come from
-- signups. total_discounted_cents sums invoice rows, and adds a redemption's
-- checkout amount only when that business has no invoice rows yet, so a
-- deploy before the backfill does not drop historical first invoices and a
-- later invoice.paid does not count the same dollars twice.
create or replace function public.promotion_discount_totals()
returns table (
  promotion_id uuid,
  redemption_count bigint,
  total_discounted_cents bigint,
  last_redeemed_at timestamptz
)
language sql
stable
security invoker
set search_path = public
as $$
  with redemption_flags as (
    select
      r.promotion_id,
      r.amount_discounted_cents,
      r.created_at,
      exists (
        select 1
        from public.promotion_invoice_discounts d
        where d.promotion_id = r.promotion_id
          and d.business_id = r.business_id
      ) as has_invoices
    from public.promotion_redemptions r
  ),
  redemption_totals as (
    select
      promotion_id,
      count(*)::bigint as redemption_count,
      max(created_at) as last_redeemed_at,
      coalesce(
        sum(amount_discounted_cents) filter (where not has_invoices),
        0
      )::bigint as unbacked_cents
    from redemption_flags
    group by promotion_id
  ),
  invoice_totals as (
    select
      promotion_id,
      coalesce(sum(amount_discounted_cents), 0)::bigint as invoice_cents
    from public.promotion_invoice_discounts
    group by promotion_id
  )
  select
    p.id as promotion_id,
    coalesce(rt.redemption_count, 0)::bigint as redemption_count,
    (coalesce(it.invoice_cents, 0) + coalesce(rt.unbacked_cents, 0))::bigint
      as total_discounted_cents,
    rt.last_redeemed_at
  from public.promotions p
  left join redemption_totals rt on rt.promotion_id = p.id
  left join invoice_totals it on it.promotion_id = p.id
  where coalesce(rt.redemption_count, 0) > 0
     or coalesce(it.invoice_cents, 0) > 0;
$$;

grant execute on function public.promotion_discount_totals() to service_role;

comment on function public.promotion_discount_totals() is
  'Per-promotion redemption count, last signup, and discounted cents. Discounted cents sum promotion_invoice_discounts, plus checkout amounts for redemptions that have no invoice rows yet.';
