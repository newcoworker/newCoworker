-- Clear owner_chat_model_spend.fuse_tripped_at when spend is back under the
-- effective AI cap (tier base + chat credit packs).
--
-- The fuse is what suppresses a repeat cap-reached alert: owner_chat_record_spend
-- and owner_chat_ai_settle only return fuse_newly_tripped the first time the
-- running total crosses the cap, and they never cleared the stamp. Buying a
-- pack raises the cap, but the old stamp stayed set, so the next crossing of
-- the raised cap produced no second warning. usage_cap_alerts (kind
-- chat_spend) is the other once-per-period claim in front of that warning, so
-- a reset drops that row for the same period too.
--
-- Two places reset it:
--   * apply_chat_credit_grant_from_checkout, on a NEW pack (not a replay),
--     when that period's spend is under base + active packs.
--   * the next record/settle, which receives the effective cap (base + packs,
--     including any env override) and clears when the total is under it, or
--     re-trips when one increment crosses that cap from below.

-- grants: none (clear_chat_spend_cap_alert): security-definer helper, called only from owner_chat_sync_spend_fuse
create or replace function public.clear_chat_spend_cap_alert(
  p_business_id uuid,
  p_period_start timestamptz
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  v_at timestamptz;
begin
  for r in
    select period_key
    from public.usage_cap_alerts
    where business_id = p_business_id
      and cap_kind = 'chat_spend'
  loop
    begin
      v_at := r.period_key::timestamptz;
    exception
      when others then
        v_at := null;
    end;
    if v_at is not null and v_at = p_period_start then
      delete from public.usage_cap_alerts
      where business_id = p_business_id
        and cap_kind = 'chat_spend'
        and period_key = r.period_key;
    end if;
  end loop;
end;
$$;

revoke all on function public.clear_chat_spend_cap_alert(uuid, timestamptz) from public, anon, authenticated;

-- grants: none (owner_chat_sync_spend_fuse): security-definer helper, called only from the spend RPCs and the credit-pack grant
create or replace function public.owner_chat_sync_spend_fuse(
  p_business_id uuid,
  p_period_start timestamptz,
  p_prior_micros bigint,
  p_new_micros bigint,
  p_cap_micros bigint,
  p_was_tripped boolean
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_prior_micros is null or p_new_micros is null or p_cap_micros is null then
    return false;
  end if;

  -- Under the effective cap. Drop a fuse left over from a lower cap, and the
  -- cap-reached claim that would swallow the next crossing.
  if p_new_micros < p_cap_micros then
    if p_was_tripped then
      update public.owner_chat_model_spend
        set fuse_tripped_at = null
        where business_id = p_business_id
          and period_start = p_period_start;
      perform public.clear_chat_spend_cap_alert(p_business_id, p_period_start);
    end if;
    return false;
  end if;

  -- Crossed this cap from below. One increment can jump a cap a pack just
  -- raised, so a stamp from the old cap must not hide it.
  if p_prior_micros < p_cap_micros then
    update public.owner_chat_model_spend
      set fuse_tripped_at = now()
      where business_id = p_business_id
        and period_start = p_period_start;
    perform public.clear_chat_spend_cap_alert(p_business_id, p_period_start);
    return true;
  end if;

  return false;
end;
$$;

revoke all on function public.owner_chat_sync_spend_fuse(uuid, timestamptz, bigint, bigint, bigint, boolean) from public, anon, authenticated;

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
  v_cap bigint;
  r record;
begin
  select b.tier into v_tier from public.businesses b where b.id = p_business_id;
  -- Lockstep with STARTER_CHAT_SPEND_CAP_MICROS (5000000) and
  -- DEFAULT_CHAT_SPEND_CAP_MICROS (10000000) in src/lib/db/chat-usage.ts.
  -- The meter also passes its env-adjusted effective cap into
  -- owner_chat_sync_spend_fuse, which clears a fuse this comparison missed.
  v_base := case when v_tier = 'starter' then 5000000 else 10000000 end;
  v_cap := v_base + coalesce(public.chat_active_credit_micros(p_business_id), 0);

  for r in
    select s.period_start, s.spend_micros, (s.fuse_tripped_at is not null) as was_tripped
    from public.owner_chat_model_spend s
    where s.business_id = p_business_id
  loop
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

revoke all on function public.owner_chat_release_fuse_after_credit_pack(uuid) from public, anon, authenticated;

comment on column public.owner_chat_model_spend.fuse_tripped_at is
  'When the running total last crossed the effective cap (tier base + credit packs) for this period. Cleared when spend is back under that cap, including after a pack purchase, so the next crossing can alert again.';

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
  p_pricing_source text default 'exact'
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
begin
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

  v_now_tripped := public.owner_chat_sync_spend_fuse(
    p_business_id,
    p_period_start,
    v_new_total - greatest(p_cost_micros, 0),
    v_new_total,
    p_cap_micros,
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

comment on function public.owner_chat_record_spend is
  'Atomically add Gemini model cost (micro-USD) to the period meter, bump the turn count, trip the fuse when this increment crosses the effective cap from below (and clear it when the total is back under that cap), and (when p_model is given) append the gemini_spend_events ledger row. Returns new total + whether this call tripped the fuse.';

revoke all on function public.owner_chat_record_spend(uuid, timestamptz, bigint, bigint, text, text, bigint, bigint, bigint, bigint, text) from public, anon, authenticated;
grant execute on function public.owner_chat_record_spend(uuid, timestamptz, bigint, bigint, text, text, bigint, bigint, bigint, bigint, text) to service_role;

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
  p_pricing_source text default 'exact'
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
begin
  perform pg_advisory_xact_lock(hashtext(p_business_id::text));

  update owner_chat_spend_reservations
    set state = 'settled', reserved_micros = 0, updated_at = now()
    where call_control_id = p_call_control_id;

  if coalesce(p_actual_micros, 0) <= 0 then
    select coalesce(s.spend_micros, 0), (s.fuse_tripped_at is not null)
      into v_new_total, v_was_tripped
      from owner_chat_model_spend s
      where s.business_id = p_business_id and s.period_start = p_period_start;
    v_new_total := coalesce(v_new_total, 0);
    if v_was_tripped and v_new_total < p_cap_micros then
      perform public.owner_chat_sync_spend_fuse(
        p_business_id,
        p_period_start,
        v_new_total,
        v_new_total,
        p_cap_micros,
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

  v_now_tripped := public.owner_chat_sync_spend_fuse(
    p_business_id,
    p_period_start,
    v_new_total - p_actual_micros,
    v_new_total,
    p_cap_micros,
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

comment on function public.owner_chat_ai_settle is
  'Release a live-voice AI-budget reservation, add the exact metered Gemini Live spend to the shared meter (trip the fuse when this increment crosses the effective cap from below, and clear it when the total is back under that cap), and (when p_model is given) append the gemini_spend_events ledger row. Returns new total + whether this settle tripped the fuse.';

revoke all on function public.owner_chat_ai_settle(uuid, timestamptz, text, bigint, bigint, text, text, bigint, bigint, bigint, bigint, text) from public, anon, authenticated;
grant execute on function public.owner_chat_ai_settle(uuid, timestamptz, text, bigint, bigint, text, text, bigint, bigint, bigint, bigint, text) to service_role;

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
    -- tripped against the raised cap.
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
  'Idempotently record a Gemini credit pack from a Checkout session. A new grant clears fuse_tripped_at on spend rows now under the tier base plus active packs, so the next crossing of the raised cap can alert again.';

revoke all on function public.apply_chat_credit_grant_from_checkout(uuid, text, bigint, timestamptz) from public, anon, authenticated;
grant execute on function public.apply_chat_credit_grant_from_checkout(uuid, text, bigint, timestamptz) to service_role;
