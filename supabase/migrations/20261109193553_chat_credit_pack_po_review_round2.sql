-- AI chat credit packs: PO round-2 review fixes (PR #2204).
--
-- Five items, all against 20261106210352_chat_credit_packs_drain_rollover:
--   (1) Lock order: the refund RPC took the grant row lock BEFORE the
--       per-business advisory lock, while spend takes the advisory lock
--       first and the grant rows after, so a concurrent spend and refund
--       could deadlock. One order now: advisory lock, then grant row,
--       then spend rows. The refund reads the business id unlocked, takes
--       the advisory lock, then re-reads the grant FOR UPDATE.
--   (2) Refund watermark vs void: a partial refund larger than the
--       remaining balance used to void the grant, so later refund
--       clawbacks were skipped as already voided. The watermark (cumulative
--       micros refunded) is now tracked separately from balance
--       exhaustion: a grant voids only when the cumulative refund reaches
--       the full purchase price.
--   (3) Refund attribution: the old code shrank only the CURRENT period
--       bonus, pooling every refund into one period. The new
--       chat_credit_grant_drain_ledger records every FIFO drain per
--       grant per period, and a refund walks that grant's ledger rows
--       newest period first, shrinking each period's bonus where the
--       money was actually spent. A legacy fallback shrinks the current
--       period bonus for any excess the ledger cannot account for.
--   (4) Expiry: ONLY purchased packs never expire. Bundled membership
--       grants (stripe_checkout_session_id starting 'inv_') keep their
--       term expiry: chat_credit_grant_is_live is the one predicate every
--       balance query uses. Purchased grants count regardless of
--       expires_at; bundled grants count only while unexpired. The
--       already-drained bonus pile is spent money and is unaffected by
--       a later expiry.
--   (5) Backfill split: the DO block that rewrote prod balances inside
--       the DDL migration is gone (see 20261106210352, section 13 now
--       points here). backfill_chat_credit_pack_drain runs the same FIFO
--       replay on demand, bounded by batch size with a business-id
--       cursor, dry-run by default (drain then exact restore, ledger
--       rows still written), with a per-run snapshot that
--       rollback_chat_credit_pack_backfill restores. NOTHING here applies
--       anything to prod: an operator runs the function with
--       p_dry_run => false after review, and Brian's OK is required
--       before the prod run.
--       Expected end states (verified by the itest against seeded
--       fixtures): BA Fitness grants 0 / 2,818,767, 2026-09-18 bonus
--       12,181,233, 2026-10-18 bonus 0; Amy Laidlaw grant 5,000,000.

-- ---------------------------------------------------------------------------
-- 1) One live-grant predicate for every balance query.
--    Purchased packs (any session id NOT starting 'inv_') never expire:
--    they count even with a stale legacy expires_at. Bundled membership
--    grants ('inv_' sessions) keep their term expiry and stop counting
--    once it passes. A bundled grant with no expires_at recorded has no
--    term to enforce and counts.
-- ---------------------------------------------------------------------------
create or replace function public.chat_credit_grant_is_live(
  p_stripe_checkout_session_id text,
  p_expires_at timestamptz
) returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select not (
    left(coalesce(p_stripe_checkout_session_id, ''), 4) = 'inv_'
    and p_expires_at is not null
    and p_expires_at <= now()
  );
$$;

comment on function public.chat_credit_grant_is_live(text, timestamptz) is
  'Whether a chat_spend_credit_grants row still counts toward balances. Purchased packs never expire (any non inv_ session counts regardless of expires_at); bundled membership grants (inv_ sessions) count only while their term expiry is in the future or unset. TS mirror: isLiveChatCreditGrant in src/lib/billing/chat-credit-packs.ts.';

revoke execute on function public.chat_credit_grant_is_live(text, timestamptz) from public;
grant execute on function public.chat_credit_grant_is_live(text, timestamptz) to service_role;

-- ---------------------------------------------------------------------------
-- 2) Per-grant, per-period drain attribution ledger.
--    Every FIFO drain writes (or bumps) one row, so a refund can claw back
--    exactly the periods this grant funded. Rows are never deleted by the
--    drain path; a refund decrements them toward 0.
-- ---------------------------------------------------------------------------
create table if not exists public.chat_credit_grant_drain_ledger (
  grant_id uuid not null references public.chat_spend_credit_grants(id) on delete cascade,
  business_id uuid not null references public.businesses(id) on delete cascade,
  period_start timestamptz not null,
  drained_micros bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (grant_id, period_start),
  constraint chat_credit_grant_drain_ledger_drained_nonneg check (drained_micros >= 0)
);

comment on table public.chat_credit_grant_drain_ledger is
  'Per-grant, per-period FIFO drain attribution for chat credit packs: drained_micros is how much of this grant funded spend in this period (bonus_spend_micros). Refunds walk it newest period first. Billing bookkeeping, no end-customer identifiers; cascades with the business and the grant.';

create index if not exists idx_chat_credit_grant_drain_ledger_business
  on public.chat_credit_grant_drain_ledger (business_id, period_start);

alter table public.chat_credit_grant_drain_ledger enable row level security;

drop policy if exists "Service role manages chat_credit_grant_drain_ledger"
  on public.chat_credit_grant_drain_ledger;
create policy "Service role manages chat_credit_grant_drain_ledger"
  on public.chat_credit_grant_drain_ledger for all
  using (auth.role() = 'service_role');

grant select, insert, update, delete on table public.chat_credit_grant_drain_ledger to service_role;

-- ---------------------------------------------------------------------------
-- 3) Backfill run ledger and rollback snapshot.
--    The backfill function writes one 'grant' row per unvoided grant and
--    one 'period' row per spend row per business per run, with before and
--    after values, in dry-run and apply alike. The snapshot holds the
--    pre-run values the rollback function restores. Both are billing
--    bookkeeping with no end-customer identifiers.
-- ---------------------------------------------------------------------------
create table if not exists public.chat_credit_pack_backfill_ledger (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null,
  business_id uuid not null references public.businesses(id) on delete cascade,
  kind text not null check (kind in ('grant', 'period')),
  grant_id uuid references public.chat_spend_credit_grants(id) on delete cascade,
  period_start timestamptz,
  credit_before_micros bigint,
  credit_after_micros bigint,
  bonus_before_micros bigint,
  bonus_after_micros bigint,
  dry_run boolean not null,
  created_at timestamptz not null default now(),
  constraint chat_credit_pack_backfill_ledger_shape check (
    (kind = 'grant' and grant_id is not null and period_start is null
     and credit_before_micros is not null and credit_after_micros is not null)
    or
    (kind = 'period' and grant_id is null and period_start is not null
     and bonus_before_micros is not null and bonus_after_micros is not null)
  )
);

comment on table public.chat_credit_pack_backfill_ledger is
  'Dry-run and apply ledger for backfill_chat_credit_pack_drain: one row per grant and per spend period per business per run, with before/after micros. The dry-run rows are the prediction the operator reviews before applying.';

create index if not exists idx_chat_credit_pack_backfill_ledger_run
  on public.chat_credit_pack_backfill_ledger (run_id, business_id);

alter table public.chat_credit_pack_backfill_ledger enable row level security;

drop policy if exists "Service role manages chat_credit_pack_backfill_ledger"
  on public.chat_credit_pack_backfill_ledger;
create policy "Service role manages chat_credit_pack_backfill_ledger"
  on public.chat_credit_pack_backfill_ledger for all
  using (auth.role() = 'service_role');

grant select, insert, update, delete on table public.chat_credit_pack_backfill_ledger to service_role;

create table if not exists public.chat_credit_pack_backfill_snapshot (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null,
  business_id uuid not null references public.businesses(id) on delete cascade,
  grant_id uuid references public.chat_spend_credit_grants(id) on delete cascade,
  period_start timestamptz,
  credit_micros bigint,
  bonus_spend_micros bigint,
  captured_at timestamptz not null default now(),
  constraint chat_credit_pack_backfill_snapshot_shape check (
    (grant_id is not null and period_start is null and credit_micros is not null)
    or
    (grant_id is null and period_start is not null and bonus_spend_micros is not null)
  )
);

comment on table public.chat_credit_pack_backfill_snapshot is
  'Pre-run rollback baseline for backfill_chat_credit_pack_drain: the grant credit and period bonus values a run started from, so rollback_chat_credit_pack_backfill can restore them exactly.';

create index if not exists idx_chat_credit_pack_backfill_snapshot_run
  on public.chat_credit_pack_backfill_snapshot (run_id, business_id);

alter table public.chat_credit_pack_backfill_snapshot enable row level security;

drop policy if exists "Service role manages chat_credit_pack_backfill_snapshot"
  on public.chat_credit_pack_backfill_snapshot;
create policy "Service role manages chat_credit_pack_backfill_snapshot"
  on public.chat_credit_pack_backfill_snapshot for all
  using (auth.role() = 'service_role');

grant select, insert, update, delete on table public.chat_credit_pack_backfill_snapshot to service_role;

-- ---------------------------------------------------------------------------
-- 4) FIFO drain helper: same drain as 20261106210352, plus two changes.
--    Only live grants drain (expired bundled grants are dead credit), and
--    every take writes the per-grant, per-period attribution ledger, so a
--    later refund knows exactly which periods this grant funded. Takes the
--    per-business advisory lock itself (re-entrant in the same
--    transaction, so record/settle/grant callers need no lock of their own).
-- ---------------------------------------------------------------------------
-- grants: none (owner_chat_drain_credit_grants): security-definer helper, called only from the chat spend RPCs
create or replace function public.owner_chat_drain_credit_grants(
  p_business_id uuid,
  p_period_start timestamptz,
  p_base_cap_micros bigint
) returns bigint
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  r record;
  v_spend bigint;
  v_bonus bigint;
  v_base bigint;
  v_needed bigint;
  v_drained bigint := 0;
  v_take bigint;
begin
  if p_business_id is null or p_period_start is null then
    return 0;
  end if;

  perform pg_advisory_xact_lock(hashtext(p_business_id::text));

  select s.spend_micros, s.bonus_spend_micros into v_spend, v_bonus
  from public.owner_chat_model_spend s
  where s.business_id = p_business_id
    and s.period_start = p_period_start
  for update;
  if not found then
    return 0;
  end if;

  if p_base_cap_micros is not null then
    v_base := p_base_cap_micros;
  else
    -- Lockstep with STARTER_CHAT_SPEND_CAP_MICROS (5000000) and
    -- DEFAULT_CHAT_SPEND_CAP_MICROS (10000000) in src/lib/db/chat-usage.ts.
    select case when b.tier = 'starter' then 5000000 else 10000000 end
      into v_base
      from public.businesses b
      where b.id = p_business_id;
    v_base := coalesce(v_base, 10000000);
  end if;

  -- Only the part of spend above the base cap AND above what this period
  -- already drained is still uncovered. Subtracting the current bonus is
  -- what avoids double-draining the same overflow on the next turn.
  v_needed := greatest(0, v_spend - v_base - coalesce(v_bonus, 0));
  if v_needed <= 0 then
    return 0;
  end if;

  for r in
    select g.id, g.credit_micros
    from public.chat_spend_credit_grants g
    where g.business_id = p_business_id
      and g.voided_at is null
      and g.credit_micros > 0
      and public.chat_credit_grant_is_live(g.stripe_checkout_session_id, g.expires_at)
    order by g.purchased_at asc, g.id asc
    for update
  loop
    exit when v_needed <= 0;
    v_take := least(v_needed, r.credit_micros);
    update public.chat_spend_credit_grants
      set credit_micros = credit_micros - v_take
      where id = r.id;
    insert into public.chat_credit_grant_drain_ledger
      (grant_id, business_id, period_start, drained_micros, updated_at)
    values (r.id, p_business_id, p_period_start, v_take, now())
    on conflict (grant_id, period_start) do update
      set drained_micros = public.chat_credit_grant_drain_ledger.drained_micros + excluded.drained_micros,
          updated_at = now();
    v_drained := v_drained + v_take;
    v_needed := v_needed - v_take;
  end loop;

  if v_drained > 0 then
    update public.owner_chat_model_spend
      set bonus_spend_micros = bonus_spend_micros + v_drained
      where business_id = p_business_id
        and period_start = p_period_start;
  end if;
  return v_drained;
end;
$$;

-- ---------------------------------------------------------------------------
-- 5) Period effective cap: base + drained bonus for the period + unspent
--    LIVE credit. Expired bundled grants no longer inflate the cap.
-- ---------------------------------------------------------------------------
-- grants: none (owner_chat_effective_cap_micros): security-definer helper, called only from the chat spend RPCs
create or replace function public.owner_chat_effective_cap_micros(
  p_business_id uuid,
  p_period_start timestamptz,
  p_base_cap_micros bigint default null
) returns bigint
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_base bigint;
  v_bonus bigint;
  v_unspent bigint;
begin
  if p_base_cap_micros is not null then
    v_base := p_base_cap_micros;
  else
    select case when b.tier = 'starter' then 5000000 else 10000000 end
      into v_base
      from public.businesses b
      where b.id = p_business_id;
    v_base := coalesce(v_base, 10000000);
  end if;

  select coalesce(s.bonus_spend_micros, 0) into v_bonus
  from public.owner_chat_model_spend s
  where s.business_id = p_business_id
    and s.period_start = p_period_start;
  v_bonus := coalesce(v_bonus, 0);

  select coalesce(sum(g.credit_micros), 0) into v_unspent
  from public.chat_spend_credit_grants g
  where g.business_id = p_business_id
    and g.voided_at is null
    and public.chat_credit_grant_is_live(g.stripe_checkout_session_id, g.expires_at);

  return v_base + v_bonus + v_unspent;
end;
$$;

-- ---------------------------------------------------------------------------
-- 6) Active chat credit for a period: drained bonus + unspent LIVE credit.
--    Same overload contract as 20261106210352 (the 2-arg form takes NO
--    default, so the 1-arg PostgREST calls stay unambiguous). Only the
--    unspent sum changes: expired bundled grants are excluded, purchased
--    packs count regardless of expires_at.
-- ---------------------------------------------------------------------------
create or replace function public.chat_active_credit_micros(
  p_business_id uuid,
  p_period_start timestamptz
)
returns bigint
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_period timestamptz;
  v_bonus bigint;
  v_unspent bigint;
begin
  v_period := coalesce(p_period_start, public.chat_active_period_start(p_business_id));

  select coalesce(s.bonus_spend_micros, 0) into v_bonus
  from public.owner_chat_model_spend s
  where s.business_id = p_business_id
    and s.period_start = v_period;
  v_bonus := coalesce(v_bonus, 0);

  select coalesce(sum(g.credit_micros), 0) into v_unspent
  from public.chat_spend_credit_grants g
  where g.business_id = p_business_id
    and g.voided_at is null
    and public.chat_credit_grant_is_live(g.stripe_checkout_session_id, g.expires_at);

  return v_bonus + v_unspent;
end;
$$;

comment on function public.chat_active_credit_micros(uuid, timestamptz) is
  'Active AI credit for a business: bonus_spend_micros already drained into the period plus unvoided unspent LIVE credit_micros (purchased packs never expire; bundled membership grants count only while unexpired). The two piles sum to the same total before and after a drain, so base + this value is the period effective cap and never shrinks as spend drains grants. p_period_start is required (no default): with the 1-arg overload present, a default would make 1-arg PostgREST calls ambiguous ("Could not choose the best candidate function") and break every 1-arg caller. The 1-arg form resolves the period from the active month-window in subscriptions.stripe_current_period_start and delegates here with null.';

revoke execute on function public.chat_active_credit_micros(uuid, timestamptz) from public;
grant execute on function public.chat_active_credit_micros(uuid, timestamptz) to service_role;

-- Unspent balance only (billing page, offsets): what is left to roll over.
-- Live credit only: expired bundled grants hold dead credit.
create or replace function public.chat_unspent_credit_micros(p_business_id uuid)
returns bigint
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select coalesce(sum(g.credit_micros), 0)::bigint
  from public.chat_spend_credit_grants g
  where g.business_id = p_business_id
    and g.voided_at is null
    and public.chat_credit_grant_is_live(g.stripe_checkout_session_id, g.expires_at);
$$;

comment on function public.chat_unspent_credit_micros(uuid) is
  'Unspent LIVE AI credit for a business: sum of credit_micros over unvoided chat_spend_credit_grants that still count (purchased packs always; bundled membership grants only while unexpired). Rolls over across billing periods indefinitely for purchased packs; only spend (FIFO drain) or a refund/dispute clawback reduces it.';

revoke execute on function public.chat_unspent_credit_micros(uuid) from public;
grant execute on function public.chat_unspent_credit_micros(uuid) to service_role;

-- ---------------------------------------------------------------------------
-- 7) owner_chat_release_fuse_after_credit_pack: unchanged drain behavior,
--    but the per-period cap now adds only unspent LIVE credit, so an
--    expired bundled grant cannot hold a fuse open.
-- ---------------------------------------------------------------------------
-- grants: none (owner_chat_release_fuse_after_credit_pack): security-definer helper, called only from apply_chat_credit_grant_from_checkout
create or replace function public.owner_chat_release_fuse_after_credit_pack(
  p_business_id uuid
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tier text;
  v_base bigint;
  v_unspent bigint;
  v_cap bigint;
  r record;
begin
  select b.tier into v_tier from public.businesses b where b.id = p_business_id;
  -- Lockstep with STARTER_CHAT_SPEND_CAP_MICROS (5000000) and
  -- DEFAULT_CHAT_SPEND_CAP_MICROS (10000000) in src/lib/db/chat-usage.ts.
  v_base := case when v_tier = 'starter' then 5000000 else 10000000 end;

  -- A pack landing mid-period absorbs overshoot the turns above the old cap
  -- already ran up, so the fuse decision below sees the post-pack cap.
  -- Drain every spend row in period order, not just the active window:
  -- the rows are normally keyed by the active window, but a pack must still
  -- absorb overshoot sitting in any period (a backfilled row, a prepaid
  -- term whose anchor moved) rather than only the newest one.
  for r in
    select s.period_start
    from public.owner_chat_model_spend s
    where s.business_id = p_business_id
    order by s.period_start asc
  loop
    perform public.owner_chat_drain_credit_grants(p_business_id, r.period_start, v_base);
  end loop;

  select coalesce(sum(g.credit_micros), 0) into v_unspent
  from public.chat_spend_credit_grants g
  where g.business_id = p_business_id
    and g.voided_at is null
    and public.chat_credit_grant_is_live(g.stripe_checkout_session_id, g.expires_at);

  for r in
    select s.period_start, s.spend_micros, s.bonus_spend_micros,
           (s.fuse_tripped_at is not null) as was_tripped
    from public.owner_chat_model_spend s
    where s.business_id = p_business_id
  loop
    v_cap := v_base + coalesce(r.bonus_spend_micros, 0) + v_unspent;
    perform public.owner_chat_sync_spend_fuse(
      p_business_id,
      r.period_start,
      r.spend_micros,
      r.spend_micros,
      v_cap,
      r.was_tripped
    );
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- 8) void_chat_credit_grant_by_checkout_session: three PO fixes.
--    (1) ONE lock order: advisory lock on the business FIRST, then the
--        grant row, then spend rows. The old code took the grant row
--        before the advisory lock, opposite to spend, so a concurrent
--        spend and refund could deadlock. The business id is read
--        unlocked, the advisory lock is taken, then the grant is re-read
--        FOR UPDATE under it.
--    (2) Watermark vs void: a grant voids ONLY when the cumulative
--        refund reaches the full purchase price. A partial refund past
--        the remaining balance zeroes the balance but leaves the grant
--        unvoided, so a later refund can still claw back the spent part.
--        The watermark is the high-water mark; a repeat at or below it
--        claws nothing.
--    (3) Attribution: the refunded-spent excess is taken out of the
--        periods THIS grant funded, newest period first, via the drain
--        ledger, and each touched period re-syncs its fuse. A legacy
--        fallback shrinks the current period bonus for any excess the
--        ledger cannot account for (bonus drained before the ledger
--        existed), so a refund never leaves phantom headroom.
--    Watermark contract unchanged: p_clawback_micros is the cumulative
--    micros this grant should have lost; NULL is a full void.
-- ---------------------------------------------------------------------------
create or replace function public.void_chat_credit_grant_by_checkout_session(
  p_checkout_session_id text,
  p_reason text default 'refund',
  p_clawback_micros bigint default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  r public.chat_spend_credit_grants%rowtype;
  v_business_id uuid;
  v_claw bigint;
  v_new_active bigint;
  v_full boolean;
  v_watermark bigint;
  v_delta bigint;
  v_refund_delta bigint;
  v_excess bigint;
  v_excess_remaining bigint;
  v_period timestamptz;
  v_base bigint;
  v_unspent bigint;
  v_cap bigint;
  v_bonus_before bigint;
  v_bonus_after bigint;
  v_bonus_reduced bigint := 0;
  v_attribution jsonb := '[]'::jsonb;
  v_take bigint;
  v_actual bigint;
  v_p_spend bigint;
  v_p_tripped boolean;
  v_p_cap bigint;
  v_spend bigint;
  v_was_tripped boolean;
  lr record;
begin
  if p_checkout_session_id is null or length(trim(p_checkout_session_id)) = 0 then
    return jsonb_build_object('ok', false, 'reason', 'missing_session_id');
  end if;

  -- (1) Business id first, advisory lock second, grant row third.
  select business_id into v_business_id
  from public.chat_spend_credit_grants
  where stripe_checkout_session_id = trim(p_checkout_session_id);

  if v_business_id is null then
    return jsonb_build_object('ok', false, 'reason', 'grant_not_found');
  end if;

  perform pg_advisory_xact_lock(hashtext(v_business_id::text));

  select * into r from public.chat_spend_credit_grants
  where stripe_checkout_session_id = trim(p_checkout_session_id)
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'grant_not_found');
  end if;

  if r.voided_at is not null then
    return jsonb_build_object(
      'ok', true,
      'already_voided', true,
      'grant_id', r.id,
      'business_id', r.business_id,
      'credit_micros_at_void', r.credit_micros,
      'clawback_watermark', r.clawback_micros_watermark
    );
  end if;

  if p_clawback_micros is not null and p_clawback_micros <= 0 then
    return jsonb_build_object(
      'ok', true,
      'already_voided', false,
      'no_op', true,
      'grant_id', r.id,
      'business_id', r.business_id,
      'credit_micros_at_void', r.credit_micros,
      'clawback_watermark', r.clawback_micros_watermark,
      'reason', coalesce(nullif(trim(p_reason), ''), 'refund')
    );
  end if;

  if p_clawback_micros is not null
     and p_clawback_micros <= r.clawback_micros_watermark then
    return jsonb_build_object(
      'ok', true,
      'already_voided', false,
      'already_applied', true,
      'no_op', true,
      'grant_id', r.id,
      'business_id', r.business_id,
      'credit_micros_at_void', r.credit_micros,
      'credit_micros_clawed_back', 0,
      'credit_micros_after', r.credit_micros,
      'clawback_watermark', r.clawback_micros_watermark,
      'partial', true,
      'reason', coalesce(nullif(trim(p_reason), ''), 'refund')
    );
  end if;

  -- (2) Void only on a full purchase refund. A partial refund past the
  -- remaining balance zeroes the balance (v_claw is capped at it) but
  -- the grant stays live until the cumulative refund reaches the price.
  if p_clawback_micros is null then
    v_claw := r.credit_micros;
    v_new_active := 0;
    v_full := true;
    v_watermark := greatest(r.clawback_micros_watermark, r.credit_micros_purchased);
    -- Full void refunds the whole purchase, including whatever already
    -- drained into bonus_spend_micros.
    v_refund_delta := r.credit_micros_purchased - r.clawback_micros_watermark;
  else
    v_watermark := least(p_clawback_micros, r.credit_micros_purchased);
    v_delta := v_watermark - r.clawback_micros_watermark;
    v_refund_delta := v_delta;
    v_full := v_watermark >= r.credit_micros_purchased;
    if v_full then
      v_claw := r.credit_micros;
      v_new_active := 0;
    else
      v_claw := least(v_delta, r.credit_micros);
      v_new_active := r.credit_micros - v_claw;
    end if;
  end if;

  update public.chat_spend_credit_grants
  set
    credit_micros = v_new_active,
    clawback_micros_watermark = v_watermark,
    voided_at = case when v_full then now() else voided_at end
  where id = r.id;

  -- Base + live unspent, computed once for every fuse re-sync below.
  select case when b.tier = 'starter' then 5000000 else 10000000 end
    into v_base
    from public.businesses b
    where b.id = r.business_id;
  v_base := coalesce(v_base, 10000000);
  select coalesce(sum(g.credit_micros), 0) into v_unspent
  from public.chat_spend_credit_grants g
  where g.business_id = r.business_id
    and g.voided_at is null
    and public.chat_credit_grant_is_live(g.stripe_checkout_session_id, g.expires_at);

  -- (3) The refunded part that was already spent lives in the bonus piles
  -- of the periods this grant funded. Walk the grant's drain ledger
  -- newest period first, shrinking each period's bonus where the money
  -- was actually spent, and re-sync that period's fuse.
  v_excess := greatest(0, v_refund_delta - r.credit_micros);
  v_excess_remaining := v_excess;
  if v_excess_remaining > 0 then
    for lr in
      select l.period_start, l.drained_micros
      from public.chat_credit_grant_drain_ledger l
      where l.grant_id = r.id
        and l.drained_micros > 0
      order by l.period_start desc
    loop
      exit when v_excess_remaining <= 0;
      v_take := least(v_excess_remaining, lr.drained_micros);
      select s.spend_micros, coalesce(s.bonus_spend_micros, 0),
             (s.fuse_tripped_at is not null)
        into v_p_spend, v_bonus_before, v_p_tripped
        from public.owner_chat_model_spend s
        where s.business_id = r.business_id
          and s.period_start = lr.period_start
        for update;
      if found then
        update public.owner_chat_model_spend
        set bonus_spend_micros = greatest(0, bonus_spend_micros - v_take)
        where business_id = r.business_id
          and period_start = lr.period_start
        returning bonus_spend_micros into v_bonus_after;
        v_actual := v_bonus_before - coalesce(v_bonus_after, v_bonus_before);
        if v_actual > 0 then
          update public.chat_credit_grant_drain_ledger
          set drained_micros = greatest(0, drained_micros - v_actual),
              updated_at = now()
          where grant_id = r.id
            and period_start = lr.period_start;
          v_bonus_reduced := v_bonus_reduced + v_actual;
          v_attribution := v_attribution || jsonb_build_object(
            'period_start', lr.period_start, 'micros', v_actual);
          v_p_cap := v_base + coalesce(v_bonus_after, 0) + v_unspent;
          perform public.owner_chat_sync_spend_fuse(
            r.business_id,
            lr.period_start,
            v_p_spend,
            v_p_spend,
            v_p_cap,
            coalesce(v_p_tripped, false)
          );
        end if;
        v_excess_remaining := v_excess_remaining - v_actual;
      end if;
    end loop;

    -- Legacy fallback: bonus the ledger cannot account for (spend drained
    -- before the ledger existed) still shrinks in the current period, the
    -- old behavior, so a refund never leaves phantom headroom.
    if v_excess_remaining > 0 then
      v_period := public.chat_active_period_start(r.business_id);
      select coalesce(s.bonus_spend_micros, 0)
        into v_bonus_before
        from public.owner_chat_model_spend s
        where s.business_id = r.business_id
          and s.period_start = v_period
        for update;
      if found then
        update public.owner_chat_model_spend
        set bonus_spend_micros = greatest(0, bonus_spend_micros - v_excess_remaining)
        where business_id = r.business_id
          and period_start = v_period
        returning bonus_spend_micros into v_bonus_after;
        v_actual := v_bonus_before - coalesce(v_bonus_after, v_bonus_before);
        if v_actual > 0 then
          v_bonus_reduced := v_bonus_reduced + v_actual;
          v_attribution := v_attribution || jsonb_build_object(
            'period_start', v_period, 'micros', v_actual);
        end if;
      end if;
    end if;
  end if;

  -- Re-sync the fuse against the post-clawback effective cap. The shrink
  -- can only lower the cap; if spend is back under it (a stale tripped
  -- fuse from an earlier cap) the sync clears it, and if spend is now over
  -- it the fuse state is left for the next metered write, which trips on
  -- the crossing like every other over-cap write.
  v_period := public.chat_active_period_start(r.business_id);
  v_bonus_after := null;
  select s.spend_micros, coalesce(s.bonus_spend_micros, 0), (s.fuse_tripped_at is not null)
    into v_spend, v_bonus_after, v_was_tripped
    from public.owner_chat_model_spend s
    where s.business_id = r.business_id
      and s.period_start = v_period;
  if found then
    v_cap := v_base + coalesce(v_bonus_after, 0) + v_unspent;
    perform public.owner_chat_sync_spend_fuse(
      r.business_id,
      v_period,
      v_spend,
      v_spend,
      v_cap,
      coalesce(v_was_tripped, false)
    );
  end if;

  return jsonb_build_object(
    'ok', true,
    'already_voided', false,
    'already_applied', false,
    'grant_id', r.id,
    'business_id', r.business_id,
    'credit_micros_at_void', r.credit_micros,
    'credit_micros_clawed_back', v_claw,
    'credit_micros_after', v_new_active,
    'clawback_watermark', v_watermark,
    'partial', not v_full,
    'bonus_micros_reduced', v_bonus_reduced,
    'bonus_reduced_by_period', v_attribution,
    'current_period_bonus_micros', v_bonus_after,
    'reason', coalesce(nullif(trim(p_reason), ''), 'refund')
  );
end;
$$;

revoke execute on function public.void_chat_credit_grant_by_checkout_session(text, text, bigint) from public;
grant execute on function public.void_chat_credit_grant_by_checkout_session(text, text, bigint) to service_role;

-- ---------------------------------------------------------------------------
-- 9) Split-out backfill: replay existing spend rows chronologically per
--    business through the same FIFO drain the live RPCs use, so
--    already-spent bonus is recorded once and never counted a second time
--    at rollover. This is the DO block that used to run inside the DDL
--    migration, now an operator-run function instead.
--
--    Safety shape:
--      * Dry-run by default (p_dry_run defaults true). A dry run drains
--        with the REAL drain helper, captures the after-state, then
--        restores grants, period bonuses, and the attribution ledger to
--        the captured before-state exactly, so no grant or spend row
--        moves; the ledger and snapshot rows ARE written, so the dry run
--        predicts the exact end states with no simulation to drift from
--        the live code. (A SAVEPOINT cannot do this: ROLLBACK TO
--        SAVEPOINT is not allowed inside a plpgsql function.) The
--        business advisory lock is taken before any capture, so no live
--        spend or refund can interleave with the drain-and-restore.
--      * Bounded: at most p_batch_size businesses per call (1..1000,
--        default 100), ordered by business id, with p_after_business_id
--        as the cursor for the next batch. Returns
--        next_after_business_id null when the batch did not fill up.
--      * Ledger: one 'grant' row per unvoided grant and one 'period' row
--        per spend row per business, with before/after micros, in both
--        modes. The dry-run ledger is the artifact the operator reviews.
--      * Snapshot: the pre-run grant credit and period bonus per
--        business, the rollback baseline.
--      * Idempotent: the drain subtracts the current bonus, so a second
--        apply drains nothing.
--    Expected end states (verified by the itest against seeded fixtures):
--      BA Fitness: grant bc834957... 0, grant 920aba16... 2,818,767,
--        2026-09-18 bonus 12,181,233, 2026-10-18 bonus 0.
--      Amy Laidlaw: grant dcfa24f5... 5,000,000.
--    This function is NEVER called by a migration and NEVER runs on its
--    own: an operator runs it with p_dry_run => false after reviewing
--    the dry-run ledger, and only with Brian's OK for prod.
-- ---------------------------------------------------------------------------
create or replace function public.backfill_chat_credit_pack_drain(
  p_dry_run boolean default true,
  p_batch_size int default 100,
  p_after_business_id uuid default null
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_run_id uuid := gen_random_uuid();
  v_batch_size int := greatest(1, least(coalesce(p_batch_size, 100), 1000));
  v_dry_run boolean := coalesce(p_dry_run, true);
  b record;
  s record;
  v_base bigint;
  v_businesses int := 0;
  v_grants_updated int := 0;
  v_periods_updated int := 0;
  v_total_drained bigint := 0;
  v_last_business_id uuid := null;
  v_more boolean := false;
  v_grant_ids uuid[];
  v_credit_before bigint[];
  v_credit_after bigint[];
  v_periods timestamptz[];
  v_bonus_before bigint[];
  v_bonus_after bigint[];
  v_ledger_grant uuid[];
  v_ledger_period timestamptz[];
  v_ledger_drained bigint[];
  i int;
begin
  for b in
    select distinct business_id
    from public.owner_chat_model_spend
    where (p_after_business_id is null or business_id > p_after_business_id)
    order by business_id
    limit v_batch_size
  loop
    v_businesses := v_businesses + 1;
    v_last_business_id := b.business_id;

    -- Lock the business BEFORE capturing anything: the drain below takes
    -- this same advisory lock, and live spend/refund take it first too,
    -- so nothing can interleave with the capture, drain, and (in dry-run
    -- mode) restore of this business.
    perform pg_advisory_xact_lock(hashtext(b.business_id::text));

    select case when tier = 'starter' then 5000000 else 10000000 end
      into v_base
      from public.businesses
      where id = b.business_id;
    v_base := coalesce(v_base, 10000000);

    -- Before-state, captured into arrays for the ledger, the snapshot,
    -- and the dry-run restore.
    select
      coalesce(array_agg(g.id order by g.purchased_at asc, g.id asc), '{}'::uuid[]),
      coalesce(array_agg(g.credit_micros order by g.purchased_at asc, g.id asc), '{}'::bigint[])
      into v_grant_ids, v_credit_before
      from public.chat_spend_credit_grants g
      where g.business_id = b.business_id
        and g.voided_at is null;

    select
      coalesce(array_agg(sp.period_start order by sp.period_start asc), '{}'::timestamptz[]),
      coalesce(array_agg(coalesce(sp.bonus_spend_micros, 0) order by sp.period_start asc), '{}'::bigint[])
      into v_periods, v_bonus_before
      from public.owner_chat_model_spend sp
      where sp.business_id = b.business_id;

    select
      coalesce(array_agg(l.grant_id order by l.grant_id, l.period_start), '{}'::uuid[]),
      coalesce(array_agg(l.period_start order by l.grant_id, l.period_start), '{}'::timestamptz[]),
      coalesce(array_agg(l.drained_micros order by l.grant_id, l.period_start), '{}'::bigint[])
      into v_ledger_grant, v_ledger_period, v_ledger_drained
      from public.chat_credit_grant_drain_ledger l
      where l.business_id = b.business_id;

    -- Snapshot the pre-state first: the rollback baseline for this run.
    for i in 1 .. coalesce(array_length(v_grant_ids, 1), 0) loop
      insert into public.chat_credit_pack_backfill_snapshot
        (run_id, business_id, grant_id, credit_micros)
      values (v_run_id, b.business_id, v_grant_ids[i], v_credit_before[i]);
    end loop;
    for i in 1 .. coalesce(array_length(v_periods, 1), 0) loop
      insert into public.chat_credit_pack_backfill_snapshot
        (run_id, business_id, period_start, bonus_spend_micros)
      values (v_run_id, b.business_id, v_periods[i], v_bonus_before[i]);
    end loop;

    for s in
      select period_start
      from public.owner_chat_model_spend
      where business_id = b.business_id
      order by period_start asc
    loop
      perform public.owner_chat_drain_credit_grants(b.business_id, s.period_start, v_base);
    end loop;

    -- After-state, aligned to the before-state by grant id and period, so
    -- a grant landing concurrently cannot shift the pairing.
    select
      coalesce(array_agg(g.credit_micros order by array_position(v_grant_ids, g.id)), '{}'::bigint[])
      into v_credit_after
      from public.chat_spend_credit_grants g
      where g.id = any(v_grant_ids);

    select
      coalesce(array_agg(coalesce(sp.bonus_spend_micros, 0) order by sp.period_start asc), '{}'::bigint[])
      into v_bonus_after
      from public.owner_chat_model_spend sp
      where sp.business_id = b.business_id
        and sp.period_start = any(v_periods);

    if v_dry_run then
      -- Undo the drain exactly: grants, period bonuses, and the
      -- attribution ledger all go back to the captured before-state.
      -- The advisory lock taken above is held to the end of this
      -- transaction, so no concurrent spend or refund can interleave
      -- with the restore.
      for i in 1 .. coalesce(array_length(v_grant_ids, 1), 0) loop
        update public.chat_spend_credit_grants
        set credit_micros = v_credit_before[i]
        where id = v_grant_ids[i];
      end loop;
      for i in 1 .. coalesce(array_length(v_periods, 1), 0) loop
        update public.owner_chat_model_spend
        set bonus_spend_micros = v_bonus_before[i]
        where business_id = b.business_id
          and period_start = v_periods[i];
      end loop;
      delete from public.chat_credit_grant_drain_ledger
      where business_id = b.business_id;
      for i in 1 .. coalesce(array_length(v_ledger_grant, 1), 0) loop
        insert into public.chat_credit_grant_drain_ledger
          (grant_id, business_id, period_start, drained_micros, updated_at)
        values (v_ledger_grant[i], b.business_id, v_ledger_period[i], v_ledger_drained[i], now());
      end loop;
    end if;

    -- Ledger rows are written from the captured before/after, so they
    -- describe this run in both modes.
    for i in 1 .. coalesce(array_length(v_grant_ids, 1), 0) loop
      insert into public.chat_credit_pack_backfill_ledger
        (run_id, business_id, kind, grant_id, credit_before_micros, credit_after_micros, dry_run)
      values (v_run_id, b.business_id, 'grant', v_grant_ids[i], v_credit_before[i], v_credit_after[i], v_dry_run);
      if v_credit_after[i] <> v_credit_before[i] then
        v_grants_updated := v_grants_updated + 1;
      end if;
    end loop;
    for i in 1 .. coalesce(array_length(v_periods, 1), 0) loop
      insert into public.chat_credit_pack_backfill_ledger
        (run_id, business_id, kind, period_start, bonus_before_micros, bonus_after_micros, dry_run)
      values (v_run_id, b.business_id, 'period', v_periods[i], v_bonus_before[i], v_bonus_after[i], v_dry_run);
      if v_bonus_after[i] <> v_bonus_before[i] then
        v_periods_updated := v_periods_updated + 1;
        v_total_drained := v_total_drained + (v_bonus_after[i] - v_bonus_before[i]);
      end if;
    end loop;
  end loop;

  -- Another batch remains only when this batch filled up.
  v_more := v_businesses >= v_batch_size;

  return jsonb_build_object(
    'ok', true,
    'dry_run', v_dry_run,
    'run_id', v_run_id,
    'businesses_processed', v_businesses,
    'grants_updated', v_grants_updated,
    'periods_updated', v_periods_updated,
    'total_drained_micros', v_total_drained,
    'next_after_business_id', case when v_more then v_last_business_id else null end
  );
end;
$$;

comment on function public.backfill_chat_credit_pack_drain(boolean, integer, uuid) is
  'Operator-run split-out backfill for the chat credit pack drain (was a DO block inside the DDL migration). Replays each business spend rows chronologically through owner_chat_drain_credit_grants. Dry-run by default (drain with the real helper, then an exact restore of grants, bonuses, and the attribution ledger; ledger still written); bounded batches via p_batch_size and the p_after_business_id cursor; per-run ledger and snapshot; idempotent. Never called by a migration; prod apply needs Brian OK.';

revoke execute on function public.backfill_chat_credit_pack_drain(boolean, integer, uuid) from public;
grant execute on function public.backfill_chat_credit_pack_drain(boolean, integer, uuid) to service_role;

-- ---------------------------------------------------------------------------
-- 10) Rollback for a backfill run: restores the snapshot pre-state per
--     business (grant credit, period bonus) under that business advisory
--     lock, and reverses the drain-ledger attribution the run recorded,
--     per grant newest period first. Refuses dry-run ids (a dry run moved
--     nothing) and unknown ids. The snapshot and ledger rows are kept as
--     the audit trail; a second rollback of the same run is a no-op
--     restore of the same values.
-- ---------------------------------------------------------------------------
create or replace function public.rollback_chat_credit_pack_backfill(
  p_run_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_grants_restored int := 0;
  v_periods_restored int := 0;
  v_ledger_reversed bigint := 0;
  b record;
  s record;
  l record;
  v_remaining bigint;
  v_take bigint;
begin
  if p_run_id is null then
    return jsonb_build_object('ok', false, 'reason', 'missing_run_id');
  end if;

  if not exists (
    select 1
    from public.chat_credit_pack_backfill_snapshot
    where run_id = p_run_id
  ) then
    return jsonb_build_object('ok', false, 'reason', 'run_not_found');
  end if;

  if exists (
    select 1
    from public.chat_credit_pack_backfill_ledger
    where run_id = p_run_id
      and dry_run
  ) then
    return jsonb_build_object('ok', false, 'reason', 'dry_run_has_nothing_to_roll_back');
  end if;

  for b in
    select distinct business_id
    from public.chat_credit_pack_backfill_snapshot
    where run_id = p_run_id
    order by business_id
  loop
    perform pg_advisory_xact_lock(hashtext(b.business_id::text));

    for s in
      select grant_id, credit_micros
      from public.chat_credit_pack_backfill_snapshot
      where run_id = p_run_id
        and business_id = b.business_id
        and grant_id is not null
    loop
      update public.chat_spend_credit_grants
      set credit_micros = s.credit_micros
      where id = s.grant_id;
      if found then
        v_grants_restored := v_grants_restored + 1;
      end if;
    end loop;

    for s in
      select period_start, bonus_spend_micros
      from public.chat_credit_pack_backfill_snapshot
      where run_id = p_run_id
        and business_id = b.business_id
        and period_start is not null
    loop
      update public.owner_chat_model_spend
      set bonus_spend_micros = s.bonus_spend_micros
      where business_id = b.business_id
        and period_start = s.period_start;
      if found then
        v_periods_restored := v_periods_restored + 1;
      end if;
    end loop;

    -- Reverse the attribution the run recorded, per grant, newest period
    -- first (mirror of the refund walk). The totals per grant are exact;
    -- the per-period split matches the run when no live drain interleaved.
    for s in
      select grant_id, (credit_before_micros - credit_after_micros) as drained
      from public.chat_credit_pack_backfill_ledger
      where run_id = p_run_id
        and business_id = b.business_id
        and kind = 'grant'
        and credit_before_micros > credit_after_micros
    loop
      v_remaining := s.drained;
      for l in
        select period_start, drained_micros
        from public.chat_credit_grant_drain_ledger
        where grant_id = s.grant_id
          and drained_micros > 0
        order by period_start desc
      loop
        exit when v_remaining <= 0;
        v_take := least(v_remaining, l.drained_micros);
        update public.chat_credit_grant_drain_ledger
        set drained_micros = drained_micros - v_take,
            updated_at = now()
        where grant_id = s.grant_id
          and period_start = l.period_start;
        v_remaining := v_remaining - v_take;
        v_ledger_reversed := v_ledger_reversed + v_take;
      end loop;
    end loop;
  end loop;

  return jsonb_build_object(
    'ok', true,
    'run_id', p_run_id,
    'grants_restored', v_grants_restored,
    'periods_restored', v_periods_restored,
    'drain_ledger_micros_reversed', v_ledger_reversed
  );
end;
$$;

comment on function public.rollback_chat_credit_pack_backfill(uuid) is
  'Restores the pre-run snapshot for a backfill_chat_credit_pack_drain apply run (grant credit, period bonus, drain-ledger attribution). Refuses dry-run and unknown run ids. Snapshot and ledger rows are kept as the audit trail.';

revoke execute on function public.rollback_chat_credit_pack_backfill(uuid) from public;
grant execute on function public.rollback_chat_credit_pack_backfill(uuid) to service_role;
