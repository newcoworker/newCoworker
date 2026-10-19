-- Per-invoice promo discounts.
--
-- promotion_redemptions stores the checkout session's amount_discount, which
-- is the first invoice. A repeating coupon (3 months at 20% off) kept
-- reporting that first slice. Each later paid invoice writes one row here,
-- keyed by the Stripe invoice id so a redelivered invoice.paid cannot
-- double-count. The webhook does not file billing_reason
-- subscription_create, because that invoice is the checkout amount already
-- stored on the redemption. The admin total adds every checkout amount to
-- every invoice row. A single later invoice must not hide the first one.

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
-- signups. total_discounted_cents is every redemption's checkout amount plus
-- every invoice row. Invoice rows are later cycles only, so the first invoice
-- stays on the redemption even when one later invoice.paid has already landed,
-- and a second redemption by the same business keeps its own checkout amount.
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
  with redemption_totals as (
    select
      promotion_id,
      count(*)::bigint as redemption_count,
      max(created_at) as last_redeemed_at,
      coalesce(sum(amount_discounted_cents), 0)::bigint as checkout_cents
    from public.promotion_redemptions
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
    (coalesce(it.invoice_cents, 0) + coalesce(rt.checkout_cents, 0))::bigint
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
  'Per-promotion redemption count, last signup, and discounted cents. Discounted cents add every promotion_redemptions checkout amount to every promotion_invoice_discounts row.';
