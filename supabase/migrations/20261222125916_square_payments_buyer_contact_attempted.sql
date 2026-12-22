-- Buyer-contact backlog rotation for the Square payments ledger.
--
-- The hourly sync drains rows that carry a customer id but no buyer
-- email or phone, newest first, under a per-run lookup budget. A row
-- whose Square customer profile has no contact (or whose lookup keeps
-- failing) stayed at the head of that list forever, consuming the
-- budget every run and starving older rows behind it.
--
-- buyer_contact_attempted_at records the last backlog lookup that
-- resolved to nothing. The backlog read orders by it ascending, nulls
-- first, so never-attempted rows drain before retries and the oldest
-- attempt retries first once every row has been tried. The upsert RPC
-- does not touch the column, so re-listing a payment keeps its place
-- in the rotation.
--
-- grants: none (square_payments.buyer_contact_attempted_at): column on
-- an existing table; service_role already holds table grants from the
-- ledger migration.

alter table public.square_payments
  add column if not exists buyer_contact_attempted_at timestamptz;

create index if not exists idx_square_payments_buyer_contact_backlog
  on public.square_payments
    (business_id, buyer_contact_attempted_at asc nulls first, created_at_square desc)
  where customer_id is not null
    and buyer_email is null
    and buyer_phone is null
    and not buyer_redacted;
