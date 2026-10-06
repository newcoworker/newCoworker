-- Partial pack clawbacks were incremental, and the only idempotency guard
-- was voided_at, which a partial claw never sets. Two callers then deducted
-- twice for one refund:
--
--   * POST /api/admin/usage-pack-clawback with an explicit amount. A double
--     submit (double click, retry) subtracted that amount again.
--   * charge.refunded for an auto-reload pack. Stripe's amount_refunded is
--     the running total, and computeUsagePackClawbackAmount turns it into
--     the cumulative units that should be gone. The RPC subtracted that
--     whole total on every event, so a second partial refund (or a
--     redelivered webhook) clawed the first refund's units again.
--
-- The fix is one grant-row high-water mark. p_clawback_* is the cumulative
-- units this grant should have lost so far. The function removes only the
-- increase over the stored mark, under the row lock, then stores the new
-- mark. A repeat at the same or a lower mark claws nothing. A full void
-- (NULL) still zeroes the balance and is idempotent via voided_at.
--
-- Chat credit is not spent down per turn; only this void RPC reduces
-- credit_micros. The gap between purchased and active on an existing row
-- IS clawback already applied, so that watermark is seeded from the gap.
-- Voice seconds and SMS texts also fall when the tenant uses the pack, so
-- the same gap is not a clawback and those marks stay 0. A voice or SMS
-- grant that was already partially clawed before this migration can still
-- double-apply once on the next event; the mark sticks after that.

alter table public.voice_bonus_grants
  add column clawback_seconds_watermark integer not null default 0;

alter table public.voice_bonus_grants
  add constraint voice_bonus_grants_clawback_seconds_watermark_nonneg
  check (clawback_seconds_watermark >= 0);

comment on column public.voice_bonus_grants.clawback_seconds_watermark is
  'Cumulative voice seconds already clawed. p_clawback_seconds is this high-water mark; a repeat at or below it claws nothing.';

alter table public.sms_bonus_grants
  add column clawback_texts_watermark integer not null default 0;

alter table public.sms_bonus_grants
  add constraint sms_bonus_grants_clawback_texts_watermark_nonneg
  check (clawback_texts_watermark >= 0);

comment on column public.sms_bonus_grants.clawback_texts_watermark is
  'Cumulative SMS texts already clawed. p_clawback_texts is this high-water mark; a repeat at or below it claws nothing.';

alter table public.chat_spend_credit_grants
  add column clawback_micros_watermark bigint not null default 0;

alter table public.chat_spend_credit_grants
  add constraint chat_spend_credit_grants_clawback_micros_watermark_nonneg
  check (clawback_micros_watermark >= 0);

comment on column public.chat_spend_credit_grants.clawback_micros_watermark is
  'Cumulative chat micros already clawed. p_clawback_micros is this high-water mark; a repeat at or below it claws nothing.';

-- Seed chat only. See the header for why voice and SMS stay at 0.
update public.chat_spend_credit_grants
set clawback_micros_watermark = credit_micros_purchased - credit_micros
where voided_at is null
  and credit_micros_purchased >= credit_micros
  and credit_micros_purchased - credit_micros > 0;

-- ---------------------------------------------------------------------------
-- void_voice_bonus_grant_by_checkout_session
-- p_clawback_seconds:
--   NULL  full void (dispute, or a caller that cannot prorate safely)
--   <= 0  no-op
--   N > 0 cumulative mark: deduct max(0, N - watermark), then store N
-- ---------------------------------------------------------------------------
create or replace function public.void_voice_bonus_grant_by_checkout_session(
  p_checkout_session_id text,
  p_reason text default 'refund',
  p_clawback_seconds integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  r public.voice_bonus_grants%rowtype;
  v_claw integer;
  v_new_remaining integer;
  v_full boolean;
  v_watermark integer;
  v_delta integer;
begin
  if p_checkout_session_id is null or length(trim(p_checkout_session_id)) = 0 then
    return jsonb_build_object('ok', false, 'reason', 'missing_session_id');
  end if;

  select * into r from public.voice_bonus_grants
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
      'seconds_remaining_at_void', r.seconds_remaining,
      'clawback_watermark', r.clawback_seconds_watermark
    );
  end if;

  if p_clawback_seconds is not null and p_clawback_seconds <= 0 then
    return jsonb_build_object(
      'ok', true,
      'already_voided', false,
      'no_op', true,
      'grant_id', r.id,
      'business_id', r.business_id,
      'seconds_remaining_at_void', r.seconds_remaining,
      'clawback_watermark', r.clawback_seconds_watermark,
      'reason', coalesce(nullif(trim(p_reason), ''), 'refund')
    );
  end if;

  -- Same or lower cumulative mark: this refund was already applied.
  if p_clawback_seconds is not null
     and p_clawback_seconds <= r.clawback_seconds_watermark then
    return jsonb_build_object(
      'ok', true,
      'already_voided', false,
      'already_applied', true,
      'no_op', true,
      'grant_id', r.id,
      'business_id', r.business_id,
      'seconds_remaining_at_void', r.seconds_remaining,
      'seconds_clawed_back', 0,
      'seconds_remaining_after', r.seconds_remaining,
      'clawback_watermark', r.clawback_seconds_watermark,
      'partial', true,
      'reason', coalesce(nullif(trim(p_reason), ''), 'refund')
    );
  end if;

  if p_clawback_seconds is null then
    v_claw := r.seconds_remaining;
    v_new_remaining := 0;
    v_full := true;
    v_watermark := greatest(r.clawback_seconds_watermark, r.seconds_purchased);
  else
    v_delta := p_clawback_seconds - r.clawback_seconds_watermark;
    v_watermark := p_clawback_seconds;
    if v_delta >= r.seconds_remaining then
      v_claw := r.seconds_remaining;
      v_new_remaining := 0;
      v_full := true;
    else
      v_claw := v_delta;
      v_new_remaining := r.seconds_remaining - v_delta;
      v_full := false;
    end if;
  end if;

  update public.voice_bonus_grants
  set
    seconds_remaining = v_new_remaining,
    clawback_seconds_watermark = v_watermark,
    voided_at = case when v_full then now() else voided_at end
  where id = r.id;

  return jsonb_build_object(
    'ok', true,
    'already_voided', false,
    'already_applied', false,
    'grant_id', r.id,
    'business_id', r.business_id,
    'seconds_remaining_at_void', r.seconds_remaining,
    'seconds_clawed_back', v_claw,
    'seconds_remaining_after', v_new_remaining,
    'clawback_watermark', v_watermark,
    'partial', not v_full,
    'reason', coalesce(nullif(trim(p_reason), ''), 'refund')
  );
end;
$$;

revoke execute on function public.void_voice_bonus_grant_by_checkout_session(text, text, integer) from public;
grant execute on function public.void_voice_bonus_grant_by_checkout_session(text, text, integer) to service_role;

-- ---------------------------------------------------------------------------
-- void_sms_bonus_grant_by_checkout_session
-- Same watermark contract as the voice function, in texts.
-- ---------------------------------------------------------------------------
create or replace function public.void_sms_bonus_grant_by_checkout_session(
  p_checkout_session_id text,
  p_reason text default 'refund',
  p_clawback_texts integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  r public.sms_bonus_grants%rowtype;
  v_claw integer;
  v_new_remaining integer;
  v_full boolean;
  v_watermark integer;
  v_delta integer;
begin
  if p_checkout_session_id is null or length(trim(p_checkout_session_id)) = 0 then
    return jsonb_build_object('ok', false, 'reason', 'missing_session_id');
  end if;

  select * into r from public.sms_bonus_grants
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
      'texts_remaining_at_void', r.texts_remaining,
      'clawback_watermark', r.clawback_texts_watermark
    );
  end if;

  if p_clawback_texts is not null and p_clawback_texts <= 0 then
    return jsonb_build_object(
      'ok', true,
      'already_voided', false,
      'no_op', true,
      'grant_id', r.id,
      'business_id', r.business_id,
      'texts_remaining_at_void', r.texts_remaining,
      'clawback_watermark', r.clawback_texts_watermark,
      'reason', coalesce(nullif(trim(p_reason), ''), 'refund')
    );
  end if;

  if p_clawback_texts is not null
     and p_clawback_texts <= r.clawback_texts_watermark then
    return jsonb_build_object(
      'ok', true,
      'already_voided', false,
      'already_applied', true,
      'no_op', true,
      'grant_id', r.id,
      'business_id', r.business_id,
      'texts_remaining_at_void', r.texts_remaining,
      'texts_clawed_back', 0,
      'texts_remaining_after', r.texts_remaining,
      'clawback_watermark', r.clawback_texts_watermark,
      'partial', true,
      'reason', coalesce(nullif(trim(p_reason), ''), 'refund')
    );
  end if;

  if p_clawback_texts is null then
    v_claw := r.texts_remaining;
    v_new_remaining := 0;
    v_full := true;
    v_watermark := greatest(r.clawback_texts_watermark, r.texts_purchased);
  else
    v_delta := p_clawback_texts - r.clawback_texts_watermark;
    v_watermark := p_clawback_texts;
    if v_delta >= r.texts_remaining then
      v_claw := r.texts_remaining;
      v_new_remaining := 0;
      v_full := true;
    else
      v_claw := v_delta;
      v_new_remaining := r.texts_remaining - v_delta;
      v_full := false;
    end if;
  end if;

  update public.sms_bonus_grants
  set
    texts_remaining = v_new_remaining,
    clawback_texts_watermark = v_watermark,
    voided_at = case when v_full then now() else voided_at end
  where id = r.id;

  return jsonb_build_object(
    'ok', true,
    'already_voided', false,
    'already_applied', false,
    'grant_id', r.id,
    'business_id', r.business_id,
    'texts_remaining_at_void', r.texts_remaining,
    'texts_clawed_back', v_claw,
    'texts_remaining_after', v_new_remaining,
    'clawback_watermark', v_watermark,
    'partial', not v_full,
    'reason', coalesce(nullif(trim(p_reason), ''), 'refund')
  );
end;
$$;

revoke execute on function public.void_sms_bonus_grant_by_checkout_session(text, text, integer) from public;
grant execute on function public.void_sms_bonus_grant_by_checkout_session(text, text, integer) to service_role;

-- ---------------------------------------------------------------------------
-- void_chat_credit_grant_by_checkout_session
-- Same watermark contract, in micros.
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

  if p_clawback_micros is null then
    v_claw := r.credit_micros;
    v_new_active := 0;
    v_full := true;
    v_watermark := greatest(r.clawback_micros_watermark, r.credit_micros_purchased);
  else
    v_delta := p_clawback_micros - r.clawback_micros_watermark;
    v_watermark := p_clawback_micros;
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
    'reason', coalesce(nullif(trim(p_reason), ''), 'refund')
  );
end;
$$;

revoke execute on function public.void_chat_credit_grant_by_checkout_session(text, text, bigint) from public;
grant execute on function public.void_chat_credit_grant_by_checkout_session(text, text, bigint) to service_role;
