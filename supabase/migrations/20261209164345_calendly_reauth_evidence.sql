-- Evidence for a sustained Calendly auth rejection, plus the quiet recovery probe.
--
-- A Calendly 503 burst can include a 401 or a 403 whose body is not a real
-- revocation ("The request could not be authorized. Try again."). Flipping
-- needs_reauth on the first rejection then stops every later call, so the
-- row never notices when Calendly is healthy again. These columns remember
-- the streak: flip only after repeated auth rejections spread across at
-- least 15 minutes, and a 5xx, timeout, or network error in that window
-- clears it. reauth_probe_at spaces a GET /users/me probe of flagged rows.

alter table public.calendly_connections
  add column if not exists auth_reject_count integer,
  add column if not exists auth_reject_first_at timestamptz,
  add column if not exists auth_reject_last_at timestamptz,
  add column if not exists transient_failure_at timestamptz,
  add column if not exists reauth_probe_at timestamptz;

-- grants: none (column changes on an existing service-role-only table;
-- no new Data API objects).
