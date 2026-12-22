-- Atomic square_payments ledger upsert (Bugbot review on PR #2555).
--
-- The TS upsert used to SELECT buyer_redacted / buyer_email / buyer_phone
-- and then upsert, which had two races: a stale sync snapshot (listed
-- before a webhook completed or refunded the payment) overwrote the
-- newer status and refunded_cents, and a privacy erasure landing
-- between the SELECT and the upsert had its redaction undone by the
-- in-flight write restoring customer_id / buyer_email / buyer_phone.
--
-- This RPC does the merge in one INSERT ... ON CONFLICT DO UPDATE:
--   * Mutable payment columns move only when the incoming
--     updated_at_square is at least as new as the stored one (or the
--     stored one is null). An older or null incoming timestamp never
--     clobbers newer state.
--   * A redacted row stays redacted with null identity, whatever the
--     incoming row carries. Otherwise identity columns coalesce, so a
--     webhook payload with no buyer phone and a sync page that
--     exhausted its customer-lookup budget cannot wipe channels an
--     earlier pass resolved.
--   * booking_payment_id coalesces the same way, so a classification
--     already made is never lost.
--
-- Service-role only: the ledger is never client-readable.

create or replace function public.upsert_square_payments(
  p_business_id uuid,
  p_rows jsonb
) returns integer
language sql
as $$
  with incoming as (
    select *
    from jsonb_to_recordset(p_rows) as r(
      square_payment_id text,
      square_order_id text,
      location_id text,
      status text,
      source_type text,
      amount_cents integer,
      tip_cents integer,
      refunded_cents integer,
      currency text,
      customer_id text,
      buyer_email text,
      buyer_phone text,
      booking_payment_id uuid,
      created_at_square timestamptz,
      updated_at_square timestamptz,
      synced_at timestamptz
    )
  ),
  upserted as (
    insert into public.square_payments (
      business_id,
      square_payment_id,
      square_order_id,
      location_id,
      status,
      source_type,
      amount_cents,
      tip_cents,
      refunded_cents,
      currency,
      customer_id,
      buyer_email,
      buyer_phone,
      buyer_redacted,
      booking_payment_id,
      created_at_square,
      updated_at_square,
      synced_at
    )
    select
      p_business_id,
      square_payment_id,
      square_order_id,
      location_id,
      status,
      source_type,
      amount_cents,
      tip_cents,
      refunded_cents,
      currency,
      customer_id,
      buyer_email,
      buyer_phone,
      false,
      booking_payment_id,
      created_at_square,
      updated_at_square,
      synced_at
    from incoming
    on conflict (business_id, square_payment_id) do update set
      square_order_id = case
        when square_payments.updated_at_square is null
          or (excluded.updated_at_square is not null
            and excluded.updated_at_square >= square_payments.updated_at_square)
        then excluded.square_order_id
        else square_payments.square_order_id
      end,
      location_id = case
        when square_payments.updated_at_square is null
          or (excluded.updated_at_square is not null
            and excluded.updated_at_square >= square_payments.updated_at_square)
        then excluded.location_id
        else square_payments.location_id
      end,
      status = case
        when square_payments.updated_at_square is null
          or (excluded.updated_at_square is not null
            and excluded.updated_at_square >= square_payments.updated_at_square)
        then excluded.status
        else square_payments.status
      end,
      source_type = case
        when square_payments.updated_at_square is null
          or (excluded.updated_at_square is not null
            and excluded.updated_at_square >= square_payments.updated_at_square)
        then excluded.source_type
        else square_payments.source_type
      end,
      amount_cents = case
        when square_payments.updated_at_square is null
          or (excluded.updated_at_square is not null
            and excluded.updated_at_square >= square_payments.updated_at_square)
        then excluded.amount_cents
        else square_payments.amount_cents
      end,
      tip_cents = case
        when square_payments.updated_at_square is null
          or (excluded.updated_at_square is not null
            and excluded.updated_at_square >= square_payments.updated_at_square)
        then excluded.tip_cents
        else square_payments.tip_cents
      end,
      refunded_cents = case
        when square_payments.updated_at_square is null
          or (excluded.updated_at_square is not null
            and excluded.updated_at_square >= square_payments.updated_at_square)
        then excluded.refunded_cents
        else square_payments.refunded_cents
      end,
      currency = case
        when square_payments.updated_at_square is null
          or (excluded.updated_at_square is not null
            and excluded.updated_at_square >= square_payments.updated_at_square)
        then excluded.currency
        else square_payments.currency
      end,
      created_at_square = case
        when square_payments.updated_at_square is null
          or (excluded.updated_at_square is not null
            and excluded.updated_at_square >= square_payments.updated_at_square)
        then excluded.created_at_square
        else square_payments.created_at_square
      end,
      updated_at_square = case
        when square_payments.updated_at_square is null
          or (excluded.updated_at_square is not null
            and excluded.updated_at_square >= square_payments.updated_at_square)
        then excluded.updated_at_square
        else square_payments.updated_at_square
      end,
      synced_at = case
        when square_payments.updated_at_square is null
          or (excluded.updated_at_square is not null
            and excluded.updated_at_square >= square_payments.updated_at_square)
        then excluded.synced_at
        else square_payments.synced_at
      end,
      customer_id = case
        when square_payments.buyer_redacted then null
        else coalesce(excluded.customer_id, square_payments.customer_id)
      end,
      buyer_email = case
        when square_payments.buyer_redacted then null
        else coalesce(excluded.buyer_email, square_payments.buyer_email)
      end,
      buyer_phone = case
        when square_payments.buyer_redacted then null
        else coalesce(excluded.buyer_phone, square_payments.buyer_phone)
      end,
      buyer_redacted = square_payments.buyer_redacted,
      booking_payment_id = coalesce(
        excluded.booking_payment_id,
        square_payments.booking_payment_id
      )
    returning 1
  )
  select count(*)::integer from upserted;
$$;

revoke execute on function public.upsert_square_payments(uuid, jsonb)
  from public, anon, authenticated;
grant execute on function public.upsert_square_payments(uuid, jsonb)
  to service_role;
