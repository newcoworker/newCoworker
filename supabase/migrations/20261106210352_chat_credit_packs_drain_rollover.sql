-- AI chat (Gemini) credit packs: deduct spent overflow FIFO, never expire
-- unused balance (Stream 3, Nov 6 2026).
--
-- Live bug on BA Fitness: $15.00 of packs bought in the Sep 18 to Oct 18
-- 2026 period, $22.18 spent, but credit_micros never drained on spend, so
-- the Oct 18 rollover handed BA Fitness all $15.00 a second time
-- ($9.10 / $25.00 instead of $9.10 / $12.82).
--
-- The fix, in one place:
--   * owner_chat_model_spend.bonus_spend_micros records how many micros of a
--     period's spend were funded by draining chat_spend_credit_grants.
--     Effective cap for a period P is
--       base_cap + bonus_spend_micros(P) + sum(unvoided credit_micros),
--     so draining a grant moves micros from the unspent pile into the
--     period's bonus pile WITHOUT shrinking the period's cap (the
--     within-period double-subtraction trap: spend $10.50 with $2.82 credit
--     draining to $2.32 keeps the cap at $12.82, it does not drop to $12.32).
--   * The drain is FIFO (purchased_at ASC, id ASC) over unvoided grants with
--     credit_micros > 0, under pg_advisory_xact_lock on the business, inside
--     owner_chat_record_spend, owner_chat_ai_settle, and
--     apply_chat_credit_grant_from_checkout (via
--     owner_chat_release_fuse_after_credit_pack, so a pack landing mid-period
--     absorbs any prior turn overshoot above the old cap immediately).
--   * AI credit grants no longer expire: every expires_at > now() check on
--     chat_spend_credit_grants is dropped, and one-time purchases now store
--     expires_at NULL. Voice/SMS packs keep their 30-day expiry untouched.
--     Bundled membership chat grants (stripe_checkout_session_id starting
--     'inv_') still carry a term expiry, and the pause freeze/thaw helpers
--     still shift it; the freeze simply skips NULL-expiry chat grants.
--   * The backfill is SPLIT OUT of this migration (PO round-2 review,
--     PR #2204): backfill_chat_credit_pack_drain in
--     20261109193553_chat_credit_pack_po_review_round2.sql replays
--     existing owner_chat_model_spend rows chronologically per business
--     through the same drain helper, dry-run by default with a ledger
--     and a rollback snapshot, bounded batches. It is never applied by
--     a migration and never applied to prod without Brian's OK. Verified
--     by math review (no live DB run in this environment): BA Fitness ends
--     with grant
--     bc834957-ff59-4f5c-96e4-c670ceec168d at 0, grant
--     920aba16-6c37-4441-9f27-69ee3dad9152 at 2,818,767 ($2.82),
--     2026-09-18 bonus_spend_micros 12,181,233, 2026-10-18 bonus 0; Amy
--     Laidlaw keeps grant dcfa24f5-2343-44bd-8262-f59b434bccb9 at 5,000,000
--     ($5.00). See the PR body for the line-by-line verification.

-- ---------------------------------------------------------------------------
-- 1) bonus_spend_micros on the period meter
-- ---------------------------------------------------------------------------
alter table public.owner_chat_model_spend
  add column if not exists bonus_spend_micros bigint not null default 0;

alter table public.owner_chat_model_spend
  add constraint owner_chat_model_spend_bonus_spend_micros_nonneg
  check (bonus_spend_micros >= 0);

comment on column public.owner_chat_model_spend.bonus_spend_micros is
  'Micros of this period_start spend funded by draining chat_spend_credit_grants (overflow over the tier base cap, FIFO). Part of the period effective cap: base + bonus_spend_micros + sum(unvoided credit_micros). Never double-counted across periods.';

-- grants: none (bonus_spend_micros): column on an existing table

-- ---------------------------------------------------------------------------
-- 2) AI credit grants no longer expire (one-time purchases store NULL)
-- ---------------------------------------------------------------------------
alter table public.chat_spend_credit_grants
  alter column expires_at drop not null;

comment on column public.chat_spend_credit_grants.expires_at is
  'Term expiry for bundled membership grants (stripe_checkout_session_id starting inv_, shifted by billing pause freeze/thaw). NULL for one-time purchased AI credit: unused AI credit rolls over indefinitely and never expires. Voice/SMS packs keep their 30-day expiry; this column is not a balance gate for chat grants.';

-- grants: none (expires_at nullable): column on an existing table

-- ---------------------------------------------------------------------------
-- 3) Current month-window start for a business (SQL mirror of
--    deriveMonthlyQuotaWindow in supabase/functions/_shared/billing_period_window.ts)
-- ---------------------------------------------------------------------------
-- grants: none (chat_active_period_start): security-definer helper, called only from the chat spend RPCs
create or replace function public.chat_active_period_start(p_business_id uuid)
returns timestamptz
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_anchor timestamptz;
  v_anchor_utc timestamp;
  v_now_utc timestamp := now() at time zone 'utc';
  v_n int;
begin
  select s.stripe_current_period_start into v_anchor
  from public.subscriptions s
  where s.business_id = p_business_id
  order by s.created_at desc
  limit 1;

  if v_anchor is null then
    -- No subscription anchor (trial, pre-checkout): the UTC calendar month,
    -- the same fallback the TS callers use.
    return date_trunc('month', v_now_utc) at time zone 'utc';
  end if;

  v_anchor_utc := v_anchor at time zone 'utc';

  if v_now_utc <= v_anchor_utc then
    -- Anchor in the future (scheduled change, webhook race, clock skew):
    -- window 0 echoes the anchor verbatim, exactly like the TS helper.
    return v_anchor;
  end if;

  -- Whole months elapsed. The estimate can only OVERSHOOT around clamped
  -- month ends (Jan 31 anchor, now Mar 1 estimates 2 but window 2 is Mar 31),
  -- so settle downward onto window[n] <= now < window[n+1]. `+ interval`
  -- clamps the day of month exactly like addUtcMonthsClamped (Jan 31 +
  -- 1 month = Feb 28), and the UTC-wall-clock arithmetic keeps the result
  -- identical to the TS version.
  v_n := greatest(
    0,
    ((date_part('year', v_now_utc) - date_part('year', v_anchor_utc)) * 12
      + (date_part('month', v_now_utc) - date_part('month', v_anchor_utc)))::int
  );
  while v_n > 0 and (v_anchor_utc + make_interval(months => v_n)) > v_now_utc loop
    v_n := v_n - 1;
  end loop;
  return (v_anchor_utc + make_interval(months => v_n)) at time zone 'utc';
end;
$$;

-- ---------------------------------------------------------------------------
-- 4) FIFO drain helper: move period overflow out of unvoided grants into
--    the period's bonus_spend_micros. Returns micros actually drained.
--    Takes the per-business advisory lock itself (re-entrant in the same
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
    order by g.purchased_at asc, g.id asc
    for update
  loop
    exit when v_needed <= 0;
    v_take := least(v_needed, r.credit_micros);
    update public.chat_spend_credit_grants
      set credit_micros = credit_micros - v_take
      where id = r.id;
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
-- 5) Period effective cap: base + drained bonus for the period + unspent.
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
    and g.voided_at is null;

  return v_base + v_bonus + v_unspent;
end;
$$;

-- ---------------------------------------------------------------------------
-- 6) Active chat credit for a period: drained bonus + unspent.
--    The 1-arg form keeps working for already-deployed vps/chat-worker and
--    Deno edge functions (it delegates to the 2-arg form with a null period,
--    which resolves the active window from the subscription). The 2-arg form
--    takes NO default: with both overloads present, a default makes 1-arg
--    calls ambiguous in PostgREST ("Could not choose the best candidate
--    function") and breaks every 1-arg caller. No expires_at
--    filter: AI credit never expires. Kept as an overload rather than a DROP
--    because owner_chat_release_fuse_after_credit_pack depends on the 1-arg
--    signature; dropping it would need CASCADE through the grant RPC.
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
    and g.voided_at is null;

  return v_bonus + v_unspent;
end;
$$;

comment on function public.chat_active_credit_micros(uuid, timestamptz) is
  'Active AI credit for a business: bonus_spend_micros already drained into the period plus unvoided unspent credit_micros. The two piles sum to the same total before and after a drain, so base + this value is the period effective cap and never shrinks as spend drains grants. No expiry filter: unused AI credit rolls over indefinitely. p_period_start is required (no default): with the 1-arg overload present, a default would make 1-arg PostgREST calls ambiguous ("Could not choose the best candidate function") and break every 1-arg caller. The 1-arg form resolves the period from the active month-window in subscriptions.stripe_current_period_start and delegates here with null.';

revoke execute on function public.chat_active_credit_micros(uuid, timestamptz) from public;
grant execute on function public.chat_active_credit_micros(uuid, timestamptz) to service_role;

-- 1-arg form: same function, period defaulted. Delegates so deployed
-- workers calling with one argument get the new semantics without a
-- lockstep redeploy.
create or replace function public.chat_active_credit_micros(p_business_id uuid)
returns bigint
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select public.chat_active_credit_micros(p_business_id, null);
$$;

comment on function public.chat_active_credit_micros(uuid) is
  '1-arg form of chat_active_credit_micros: active AI credit (drained bonus for the current period + unspent) with the period resolved from the subscription. Kept for already-deployed callers.';

revoke execute on function public.chat_active_credit_micros(uuid) from public;
grant execute on function public.chat_active_credit_micros(uuid) to service_role;

-- Unspent balance only (billing page, offsets): what is left to roll over.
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
    and g.voided_at is null;
$$;

comment on function public.chat_unspent_credit_micros(uuid) is
  'Unspent AI credit for a business: sum of credit_micros over unvoided chat_spend_credit_grants. Rolls over across billing periods indefinitely; only spend (FIFO drain) or a refund/dispute clawback reduces it.';

revoke execute on function public.chat_unspent_credit_micros(uuid) from public;
grant execute on function public.chat_unspent_credit_micros(uuid) to service_role;

-- ---------------------------------------------------------------------------
-- 7) owner_chat_record_spend: drain overflow FIFO, then trip the fuse
--    against the exact post-drain effective cap.
--    New optional p_base_cap_micros (default null): env-aware callers pass
--    their tier base so an ops-tuned cap is honoured; null falls back to the
--    tier case (starter $5, otherwise $10).
--    The fuse compares against greatest(p_cap_micros, effective_cap): the
--    caller-computed cap and the post-drain cap agree when the caller read
--    fresh credit (drain conserves bonus + unspent), and taking the greater
--    keeps a stale-low caller cap from tripping early while a synthetic
--    higher caller cap (used by the fuse-reset coverage) still clears.
-- ---------------------------------------------------------------------------
drop function if exists public.owner_chat_record_spend(uuid, timestamptz, bigint, bigint, text, text, bigint, bigint, bigint, bigint, text);

create or replace function public.owner_chat_record_spend(
  p_business_id uuid,
  p_period_start timestamptz,
  p_cost_micros bigint,
  p_cap_micros bigint,
  p_model text default null,
  p_surface text default null,
  p_prompt_tokens bigint default 0,
  p_output_tokens bigint default 0,
  p_prompt_audio_tokens bigint default 0,
  p_output_audio_tokens bigint default 0,
  p_pricing_source text default 'exact',
  p_base_cap_micros bigint default null
)
returns table (spend_micros bigint, turn_count integer, fuse_newly_tripped boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_was_tripped boolean;
  v_new_total bigint;
  v_new_count integer;
  v_now_tripped boolean;
  v_base bigint;
  v_effective_cap bigint;
begin
  perform pg_advisory_xact_lock(hashtext(p_business_id::text));

  insert into owner_chat_model_spend (business_id, period_start, spend_micros, turn_count, updated_at)
  values (p_business_id, p_period_start, greatest(p_cost_micros, 0), 1, now())
  on conflict (business_id, period_start) do update
    set spend_micros = owner_chat_model_spend.spend_micros + greatest(p_cost_micros, 0),
        turn_count = owner_chat_model_spend.turn_count + 1,
        updated_at = now()
  returning
    owner_chat_model_spend.spend_micros,
    owner_chat_model_spend.turn_count,
    (owner_chat_model_spend.fuse_tripped_at is not null)
  into v_new_total, v_new_count, v_was_tripped;

  if p_base_cap_micros is not null then
    v_base := p_base_cap_micros;
  else
    select case when b.tier = 'starter' then 5000000 else 10000000 end
      into v_base
      from public.businesses b
      where b.id = p_business_id;
    v_base := coalesce(v_base, 10000000);
  end if;

  -- Drain this turn's overflow out of the packs before deciding the fuse,
  -- so the cap the fuse trips against already includes the drained bonus.
  perform public.owner_chat_drain_credit_grants(p_business_id, p_period_start, v_base);
  v_effective_cap := public.owner_chat_effective_cap_micros(p_business_id, p_period_start, v_base);

  v_now_tripped := public.owner_chat_sync_spend_fuse(
    p_business_id,
    p_period_start,
    v_new_total - greatest(p_cost_micros, 0),
    v_new_total,
    greatest(p_cap_micros, v_effective_cap),
    coalesce(v_was_tripped, false)
  );

  -- Ledger event (observability only, never affects the fuse). Old callers
  -- pass no model and skip this; zero-cost calls carry no spend to ledger.
  if p_model is not null and greatest(p_cost_micros, 0) > 0 then
    insert into gemini_spend_events (
      business_id, surface, model,
      prompt_tokens, output_tokens, prompt_audio_tokens, output_audio_tokens,
      cost_micros, pricing_source
    ) values (
      p_business_id, coalesce(p_surface, 'unknown'), p_model,
      greatest(coalesce(p_prompt_tokens, 0), 0),
      greatest(coalesce(p_output_tokens, 0), 0),
      greatest(coalesce(p_prompt_audio_tokens, 0), 0),
      greatest(coalesce(p_output_audio_tokens, 0), 0),
      greatest(p_cost_micros, 0),
      case when p_pricing_source in ('exact', 'estimate', 'override')
           then p_pricing_source else 'exact' end
    );
  end if;

  spend_micros := v_new_total;
  turn_count := v_new_count;
  fuse_newly_tripped := v_now_tripped;
  return next;
end;
$$;

comment on function public.owner_chat_record_spend(uuid, timestamptz, bigint, bigint, text, text, bigint, bigint, bigint, bigint, text, bigint) is
  'Atomically add Gemini model cost (micro-USD) to the period meter, bump the turn count, drain any overflow over the tier base cap FIFO out of chat_spend_credit_grants into bonus_spend_micros, then trip the fuse when this increment crosses the effective cap (base + drained bonus + unspent) from below (and clear it when the total is back under that cap), and (when p_model is given) append the gemini_spend_events ledger row. Returns new total + whether this call tripped the fuse.';

revoke all on function public.owner_chat_record_spend(uuid, timestamptz, bigint, bigint, text, text, bigint, bigint, bigint, bigint, text, bigint) from public, anon, authenticated;
grant execute on function public.owner_chat_record_spend(uuid, timestamptz, bigint, bigint, text, text, bigint, bigint, bigint, bigint, text, bigint) to service_role;

-- ---------------------------------------------------------------------------
-- 8) owner_chat_ai_settle: same drain + effective cap on the settle path.
-- ---------------------------------------------------------------------------
drop function if exists public.owner_chat_ai_settle(uuid, timestamptz, text, bigint, bigint, text, text, bigint, bigint, bigint, bigint, text);

create or replace function public.owner_chat_ai_settle(
  p_business_id uuid,
  p_period_start timestamptz,
  p_call_control_id text,
  p_actual_micros bigint,
  p_cap_micros bigint,
  p_model text default null,
  p_surface text default null,
  p_prompt_tokens bigint default 0,
  p_output_tokens bigint default 0,
  p_prompt_audio_tokens bigint default 0,
  p_output_audio_tokens bigint default 0,
  p_pricing_source text default 'exact',
  p_base_cap_micros bigint default null
)
returns table (spend_micros bigint, fuse_newly_tripped boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_was_tripped boolean;
  v_new_total bigint;
  v_now_tripped boolean;
  v_base bigint;
  v_effective_cap bigint;
begin
  perform pg_advisory_xact_lock(hashtext(p_business_id::text));

  if p_base_cap_micros is not null then
    v_base := p_base_cap_micros;
  else
    select case when b.tier = 'starter' then 5000000 else 10000000 end
      into v_base
      from public.businesses b
      where b.id = p_business_id;
    v_base := coalesce(v_base, 10000000);
  end if;

  update owner_chat_spend_reservations
    set state = 'settled', reserved_micros = 0, updated_at = now()
    where call_control_id = p_call_control_id;

  if coalesce(p_actual_micros, 0) <= 0 then
    select coalesce(s.spend_micros, 0), (s.fuse_tripped_at is not null)
      into v_new_total, v_was_tripped
      from owner_chat_model_spend s
      where s.business_id = p_business_id and s.period_start = p_period_start;
    v_new_total := coalesce(v_new_total, 0);
    -- No new spend, so normally nothing to drain; run it anyway so a
    -- settle after an undrained overshoot (pack landed between record
    -- calls) still absorbs it before the fuse decision.
    perform public.owner_chat_drain_credit_grants(p_business_id, p_period_start, v_base);
    v_effective_cap := public.owner_chat_effective_cap_micros(p_business_id, p_period_start, v_base);
    if v_was_tripped and v_new_total < greatest(p_cap_micros, v_effective_cap) then
      perform public.owner_chat_sync_spend_fuse(
        p_business_id,
        p_period_start,
        v_new_total,
        v_new_total,
        greatest(p_cap_micros, v_effective_cap),
        true
      );
    end if;
    spend_micros := v_new_total;
    fuse_newly_tripped := false;
    return next;
    return;
  end if;

  insert into owner_chat_model_spend (business_id, period_start, spend_micros, turn_count, updated_at)
  values (p_business_id, p_period_start, p_actual_micros, 1, now())
  on conflict (business_id, period_start) do update
    set spend_micros = owner_chat_model_spend.spend_micros + p_actual_micros,
        turn_count = owner_chat_model_spend.turn_count + 1,
        updated_at = now()
  returning
    owner_chat_model_spend.spend_micros,
    (owner_chat_model_spend.fuse_tripped_at is not null)
  into v_new_total, v_was_tripped;

  perform public.owner_chat_drain_credit_grants(p_business_id, p_period_start, v_base);
  v_effective_cap := public.owner_chat_effective_cap_micros(p_business_id, p_period_start, v_base);

  v_now_tripped := public.owner_chat_sync_spend_fuse(
    p_business_id,
    p_period_start,
    v_new_total - p_actual_micros,
    v_new_total,
    greatest(p_cap_micros, v_effective_cap),
    coalesce(v_was_tripped, false)
  );

  -- Ledger event for the settled call (positive-cost branch only; the
  -- zero-cost early return above releases the hold without spend).
  if p_model is not null then
    insert into gemini_spend_events (
      business_id, surface, model,
      prompt_tokens, output_tokens, prompt_audio_tokens, output_audio_tokens,
      cost_micros, pricing_source
    ) values (
      p_business_id, coalesce(p_surface, 'vps_voice_live'), p_model,
      greatest(coalesce(p_prompt_tokens, 0), 0),
      greatest(coalesce(p_output_tokens, 0), 0),
      greatest(coalesce(p_prompt_audio_tokens, 0), 0),
      greatest(coalesce(p_output_audio_tokens, 0), 0),
      p_actual_micros,
      case when p_pricing_source in ('exact', 'estimate', 'override')
           then p_pricing_source else 'exact' end
    );
  end if;

  spend_micros := v_new_total;
  fuse_newly_tripped := v_now_tripped;
  return next;
end;
$$;

comment on function public.owner_chat_ai_settle(uuid, timestamptz, text, bigint, bigint, text, text, bigint, bigint, bigint, bigint, text, bigint) is
  'Release a live-voice AI-budget reservation, add the exact metered Gemini Live spend to the shared meter (drain any overflow over the tier base cap FIFO out of chat_spend_credit_grants into bonus_spend_micros, trip the fuse when this increment crosses the effective cap from below, and clear it when the total is back under that cap), and (when p_model is given) append the gemini_spend_events ledger row. Returns new total + whether this settle tripped the fuse.';

revoke all on function public.owner_chat_ai_settle(uuid, timestamptz, text, bigint, bigint, text, text, bigint, bigint, bigint, bigint, text, bigint) from public, anon, authenticated;
grant execute on function public.owner_chat_ai_settle(uuid, timestamptz, text, bigint, bigint, text, text, bigint, bigint, bigint, bigint, text, bigint) to service_role;

-- ---------------------------------------------------------------------------
-- 9) owner_chat_release_fuse_after_credit_pack: a new pack first absorbs
--    any prior turn overshoot above the old cap into bonus_spend_micros,
--    then each period row re-syncs its fuse against its OWN effective cap
--    (base + that period's drained bonus + current unspent), not one shared
--    cap across periods.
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
    and g.voided_at is null;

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
-- 10) apply_chat_credit_grant_from_checkout: unchanged grant shape (the
--     stored expires_at is whatever the caller passes). One-time purchases
--     now pass NULL (never expires) from the Stripe webhook and auto-reload;
--     bundled membership grants (inv_ session ids) still pass their term
--     expiry so billing pause freeze/thaw keeps working for them.
-- ---------------------------------------------------------------------------
create or replace function public.apply_chat_credit_grant_from_checkout(
  p_business_id uuid,
  p_checkout_session_id text,
  p_credit_micros bigint,
  p_expires_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_id uuid;
  v_micros bigint := greatest(0, p_credit_micros);
begin
  if p_checkout_session_id is null or length(trim(p_checkout_session_id)) = 0 then
    return jsonb_build_object('ok', false, 'reason', 'missing_session_id');
  end if;
  if v_micros <= 0 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_credit');
  end if;

  if not exists (
    select 1
    from subscriptions s
    where s.business_id = p_business_id
      and s.status = 'active'
      and s.stripe_subscription_id is not null
  ) then
    return jsonb_build_object('ok', false, 'reason', 'no_active_subscription');
  end if;

  insert into chat_spend_credit_grants (
    business_id,
    stripe_checkout_session_id,
    credit_micros_purchased,
    credit_micros,
    expires_at
  )
  values (p_business_id, trim(p_checkout_session_id), v_micros, v_micros, p_expires_at)
  on conflict (stripe_checkout_session_id) do nothing
  returning id into v_id;

  if v_id is not null then
    -- A replay (duplicate checkout id) must not clear a fuse that already
    -- tripped against the raised cap. A NEW grant drains any prior overshoot
    -- first (inside owner_chat_release_fuse_after_credit_pack) and then
    -- clears a fuse whose period is now under the raised cap.
    perform public.owner_chat_release_fuse_after_credit_pack(p_business_id);
    return jsonb_build_object('ok', true, 'grant_id', v_id, 'duplicate', false);
  end if;

  select id into v_id
  from chat_spend_credit_grants
  where stripe_checkout_session_id = trim(p_checkout_session_id)
  limit 1;

  return jsonb_build_object('ok', true, 'grant_id', v_id, 'duplicate', true);
end;
$$;

comment on function public.apply_chat_credit_grant_from_checkout is
  'Idempotently record a Gemini credit pack from a Checkout session. A new grant first drains any prior turn overshoot above the old cap into bonus_spend_micros, then clears fuse_tripped_at on spend rows now under the tier base plus active packs, so the next crossing of the raised cap can alert again. One-time purchases store expires_at NULL (unused AI credit never expires); bundled membership grants store their term expiry.';

revoke all on function public.apply_chat_credit_grant_from_checkout(uuid, text, bigint, timestamptz) from public, anon, authenticated;
grant execute on function public.apply_chat_credit_grant_from_checkout(uuid, text, bigint, timestamptz) to service_role;

-- ---------------------------------------------------------------------------
-- 11) void_chat_credit_grant_by_checkout_session: when a refund/clawback
--     exceeds the grant's remaining credit, the excess was already spent
--     (drained into bonus_spend_micros). Shrink the current period's bonus
--     by that excess (clamped at 0) so the refunded pack leaves no phantom
--     headroom, then re-sync the fuse against the new effective cap.
--     Watermark contract unchanged: p_clawback_micros is the cumulative
--     micros this grant should have lost; NULL is a full void.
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
  v_claw bigint;
  v_new_active bigint;
  v_full boolean;
  v_watermark bigint;
  v_delta bigint;
  v_refund_delta bigint;
  v_excess bigint;
  v_period timestamptz;
  v_bonus_before bigint;
  v_bonus_after bigint;
  v_bonus_reduced bigint := 0;
  v_spend bigint;
  v_was_tripped boolean;
  v_base bigint;
  v_unspent bigint;
  v_cap bigint;
begin
  if p_checkout_session_id is null or length(trim(p_checkout_session_id)) = 0 then
    return jsonb_build_object('ok', false, 'reason', 'missing_session_id');
  end if;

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

  perform pg_advisory_xact_lock(hashtext(r.business_id::text));

  if p_clawback_micros is null then
    v_claw := r.credit_micros;
    v_new_active := 0;
    v_full := true;
    v_watermark := greatest(r.clawback_micros_watermark, r.credit_micros_purchased);
    -- Full void refunds the whole purchase, including whatever already
    -- drained into bonus_spend_micros.
    v_refund_delta := r.credit_micros_purchased - r.clawback_micros_watermark;
  else
    v_delta := p_clawback_micros - r.clawback_micros_watermark;
    v_watermark := p_clawback_micros;
    v_refund_delta := v_delta;
    if v_delta >= r.credit_micros then
      v_claw := r.credit_micros;
      v_new_active := 0;
      v_full := true;
    else
      v_claw := v_delta;
      v_new_active := r.credit_micros - v_delta;
      v_full := false;
    end if;
  end if;

  update public.chat_spend_credit_grants
  set
    credit_micros = v_new_active,
    clawback_micros_watermark = v_watermark,
    voided_at = case when v_full then now() else voided_at end
  where id = r.id;

  -- The refunded part that was already spent lives in the current period's
  -- bonus_spend_micros. Clamp that pile down by the excess so the refund
  -- cannot leave headroom for spend the customer got back. Spend drained
  -- in a PAST period is out of reach here: the clamp bottoms out at 0 and
  -- the past period's bonus stands as a record of what was spent then.
  v_excess := greatest(0, v_refund_delta - r.credit_micros);
  v_period := public.chat_active_period_start(r.business_id);
  if v_excess > 0 then
    select coalesce(s.bonus_spend_micros, 0) into v_bonus_before
    from public.owner_chat_model_spend s
    where s.business_id = r.business_id
      and s.period_start = v_period
    for update;
    if found then
      update public.owner_chat_model_spend
      set bonus_spend_micros = greatest(0, bonus_spend_micros - v_excess)
      where business_id = r.business_id
        and period_start = v_period
      returning bonus_spend_micros into v_bonus_after;
      v_bonus_reduced := v_bonus_before - coalesce(v_bonus_after, v_bonus_before);
    end if;
  end if;

  -- Re-sync the fuse against the post-clawback effective cap. The shrink
  -- can only lower the cap; if spend is back under it (a stale tripped
  -- fuse from an earlier cap) the sync clears it, and if spend is now over
  -- it the fuse state is left for the next metered write, which trips on
  -- the crossing like every other over-cap write.
  select s.spend_micros, coalesce(s.bonus_spend_micros, 0), (s.fuse_tripped_at is not null)
    into v_spend, v_bonus_after, v_was_tripped
    from public.owner_chat_model_spend s
    where s.business_id = r.business_id
      and s.period_start = v_period;
  if found then
    select case when b.tier = 'starter' then 5000000 else 10000000 end
      into v_base
      from public.businesses b
      where b.id = r.business_id;
    v_base := coalesce(v_base, 10000000);
    select coalesce(sum(g.credit_micros), 0) into v_unspent
    from public.chat_spend_credit_grants g
    where g.business_id = r.business_id
      and g.voided_at is null;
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
    'current_period_bonus_micros', v_bonus_after,
    'reason', coalesce(nullif(trim(p_reason), ''), 'refund')
  );
end;
$$;

revoke execute on function public.void_chat_credit_grant_by_checkout_session(text, text, bigint) from public;
grant execute on function public.void_chat_credit_grant_by_checkout_session(text, text, bigint) to service_role;

-- ---------------------------------------------------------------------------
-- 12) Billing pause freeze: never touch a non-expiring (NULL expires_at)
--     chat grant. Freezing one would write pause_held_expires_at NULL and
--     park expires_at at the +100 year hold with nothing for thaw to restore.
--     Bundled chat grants with a real term expiry freeze and thaw as before.
-- ---------------------------------------------------------------------------
create or replace function public.freeze_billing_pause_entitlements(
  p_business_id uuid,
  p_paused_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_hold timestamptz;
begin
  if p_business_id is null or p_paused_at is null then
    return;
  end if;

  v_hold := p_paused_at + interval '100 years';

  update public.voice_bonus_grants g
  set pause_held_expires_at = g.expires_at,
      expires_at = v_hold
  where g.business_id = p_business_id
    and g.voided_at is null
    and g.pause_held_expires_at is null
    and left(g.stripe_checkout_session_id, 4) = 'inv_'
    and g.expires_at > p_paused_at;

  update public.sms_bonus_grants g
  set pause_held_expires_at = g.expires_at,
      expires_at = v_hold
  where g.business_id = p_business_id
    and g.voided_at is null
    and g.pause_held_expires_at is null
    and left(g.stripe_checkout_session_id, 4) = 'inv_'
    and g.expires_at > p_paused_at;

  -- AI chat credit never expires for one-time purchases (expires_at NULL):
  -- there is no clock to freeze, so leave those rows alone. Bundled chat
  -- grants with a real term expiry still freeze like voice/SMS.
  update public.chat_spend_credit_grants g
  set pause_held_expires_at = g.expires_at,
      expires_at = v_hold
  where g.business_id = p_business_id
    and g.voided_at is null
    and g.pause_held_expires_at is null
    and left(g.stripe_checkout_session_id, 4) = 'inv_'
    and g.expires_at is not null
    and g.expires_at > p_paused_at;

  -- Only a live priority-support subscription. A white-glove window with no
  -- add-on row is not being charged and is not frozen.
  if exists (
    select 1
    from public.priority_support_subscriptions ps
    where ps.business_id = p_business_id
      and ps.status <> 'canceled'
  ) then
    update public.businesses b
    set priority_support_pause_held_until = b.priority_support_until,
        priority_support_pause_sentinel = v_hold,
        priority_support_until = v_hold
    where b.id = p_business_id
      and b.priority_support_pause_held_until is null
      and b.priority_support_until is not null
      and b.priority_support_until > p_paused_at;
  end if;
end;
$$;

revoke execute on function public.freeze_billing_pause_entitlements(uuid, timestamptz) from public;
grant execute on function public.freeze_billing_pause_entitlements(uuid, timestamptz) to service_role;

-- ---------------------------------------------------------------------------
-- 13) Backfill: SPLIT OUT (PO round-2 review, PR #2204).
--     The DO block that replayed spend through the drain helper used to
--     live here, rewriting prod balances for every business inside the
--     DDL migration. It now lives in backfill_chat_credit_pack_drain
--     (20261109193553_chat_credit_pack_po_review_round2.sql): bounded
--     batches, dry-run by default with a written ledger, a per-run
--     snapshot, and a rollback function. It is NOT applied here and NOT
--     applied to prod by any migration; an operator runs it with
--     p_dry_run => false after review, and only with Brian's OK.
--     Expected end states (verified by math review, no live DB run here):
--       BA Fitness: grant bc834957... 0, grant 920aba16... 2,818,767,
--         2026-09-18 bonus 12,181,233, 2026-10-18 bonus 0.
--       Amy Laidlaw: grant dcfa24f5... 5,000,000.
-- ---------------------------------------------------------------------------
