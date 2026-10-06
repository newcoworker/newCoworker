-- Billing pause freezes bundled entitlements (Brian, 2026-10-05).
--
-- A pause is "everything paused": the plan is not charged (pause_collection
-- void, already), bundled membership packs must not lapse as if the period
-- kept running, and priority support coverage must not tick down while the
-- add-on charge is stopped. Resume shifts each frozen clock forward by the
-- paused duration, so the tenant keeps the time that was left when the
-- pause began.
--
-- This does NOT gate pack auto-reload. That stayed on by the 2026-08-28
-- decision (20260828043648): auto-reload is the tenant's own top-up.
--
-- Bundled grants are the rows whose stripe_checkout_session_id starts with
-- 'inv_' (membership invoice grants). A one-time purchased pack is left on
-- its own expiry.
--
-- The hold moves expires_at to paused_at + 100 years and keeps the original
-- in pause_held_expires_at. Every balance reader already filters
-- `expires_at > now()`, so the grant cannot lapse at the period boundary
-- without each reader learning about pauses. The 100 years is a hold, not
-- an entitlement: thaw puts the original expiry back plus the paused
-- duration. A row left on the hold means thaw did not run.
--
-- Priority support coverage is frozen the same way, and only when a
-- non-canceled priority_support_subscriptions row exists. A white-glove
-- rider with no add-on subscription is not a charge and is left alone.
-- priority_support_pause_sentinel is the exact hold we wrote, so an admin
-- comp that overwrites priority_support_until during the pause is kept on
-- thaw instead of being replaced by the frozen date.

alter table public.subscriptions
  add column if not exists billing_paused_at timestamptz;

comment on column public.subscriptions.billing_paused_at is
  'When the current billing pause began. Null while collection is running. Thaw adds (resumed_at - this) back onto bundled-pack expiry and priority-support coverage.';

alter table public.voice_bonus_grants
  add column if not exists pause_held_expires_at timestamptz;

alter table public.sms_bonus_grants
  add column if not exists pause_held_expires_at timestamptz;

alter table public.chat_spend_credit_grants
  add column if not exists pause_held_expires_at timestamptz;

comment on column public.voice_bonus_grants.pause_held_expires_at is
  'Original expires_at while a billing pause holds this bundled grant open. Null when the clock is running.';

comment on column public.sms_bonus_grants.pause_held_expires_at is
  'Original expires_at while a billing pause holds this bundled grant open. Null when the clock is running.';

comment on column public.chat_spend_credit_grants.pause_held_expires_at is
  'Original expires_at while a billing pause holds this bundled grant open. Null when the clock is running.';

alter table public.businesses
  add column if not exists priority_support_pause_held_until timestamptz;

alter table public.businesses
  add column if not exists priority_support_pause_sentinel timestamptz;

comment on column public.businesses.priority_support_pause_held_until is
  'priority_support_until at the moment a billing pause froze it. Null when the coverage clock is running.';

comment on column public.businesses.priority_support_pause_sentinel is
  'The hold value written into priority_support_until for this pause. Thaw only replaces priority_support_until when it still equals this, so an admin comp during the pause is kept.';

-- grants: none (billing_paused_at): column on subscriptions
-- grants: none (pause_held_expires_at): column on existing grant tables
-- grants: none (priority_support_pause_held_until): column on businesses
-- grants: none (priority_support_pause_sentinel): column on businesses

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

  update public.chat_spend_credit_grants g
  set pause_held_expires_at = g.expires_at,
      expires_at = v_hold
  where g.business_id = p_business_id
    and g.voided_at is null
    and g.pause_held_expires_at is null
    and left(g.stripe_checkout_session_id, 4) = 'inv_'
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

create or replace function public.thaw_billing_pause_entitlements(
  p_business_id uuid,
  p_paused_at timestamptz,
  p_resumed_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_resumed timestamptz := coalesce(p_resumed_at, now());
  v_shift interval := greatest(interval '0 seconds', v_resumed - coalesce(p_paused_at, v_resumed));
begin
  if p_business_id is null then
    return;
  end if;

  update public.voice_bonus_grants g
  set expires_at = g.pause_held_expires_at + v_shift,
      pause_held_expires_at = null
  where g.business_id = p_business_id
    and g.pause_held_expires_at is not null;

  update public.sms_bonus_grants g
  set expires_at = g.pause_held_expires_at + v_shift,
      pause_held_expires_at = null
  where g.business_id = p_business_id
    and g.pause_held_expires_at is not null;

  update public.chat_spend_credit_grants g
  set expires_at = g.pause_held_expires_at + v_shift,
      pause_held_expires_at = null
  where g.business_id = p_business_id
    and g.pause_held_expires_at is not null;

  update public.businesses b
  set priority_support_until = case
        when b.priority_support_pause_sentinel is not null
         and b.priority_support_until = b.priority_support_pause_sentinel
        then b.priority_support_pause_held_until + v_shift
        else b.priority_support_until
      end,
      priority_support_pause_held_until = null,
      priority_support_pause_sentinel = null
  where b.id = p_business_id
    and (
      b.priority_support_pause_held_until is not null
      or b.priority_support_pause_sentinel is not null
    );
end;
$$;

revoke execute on function public.freeze_billing_pause_entitlements(uuid, timestamptz) from public;
grant execute on function public.freeze_billing_pause_entitlements(uuid, timestamptz) to service_role;

revoke execute on function public.thaw_billing_pause_entitlements(uuid, timestamptz, timestamptz) from public;
grant execute on function public.thaw_billing_pause_entitlements(uuid, timestamptz, timestamptz) to service_role;
