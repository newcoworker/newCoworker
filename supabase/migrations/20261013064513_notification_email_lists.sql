-- Alert, daily digest, and weekly digest recipients become lists.
-- A stored single address becomes the first (and only) entry. Blank
-- values become null, which keeps the existing fallback chain.
-- The cap is enforced here as well as in the app. No new objects, so
-- no new grants: notification_preferences is already exposed.

alter table public.notification_preferences
  alter column alert_email type text[]
  using (
    case
      when alert_email is null or btrim(alert_email) = '' then null
      else array[btrim(alert_email)]
    end
  ),
  alter column digest_email_daily type text[]
  using (
    case
      when digest_email_daily is null or btrim(digest_email_daily) = '' then null
      else array[btrim(digest_email_daily)]
    end
  ),
  alter column digest_email_weekly type text[]
  using (
    case
      when digest_email_weekly is null or btrim(digest_email_weekly) = '' then null
      else array[btrim(digest_email_weekly)]
    end
  );

alter table public.notification_preferences
  add constraint notification_preferences_alert_email_list_check
    check (alert_email is null or cardinality(alert_email) between 1 and 10),
  add constraint notification_preferences_digest_email_daily_list_check
    check (digest_email_daily is null or cardinality(digest_email_daily) between 1 and 10),
  add constraint notification_preferences_digest_email_weekly_list_check
    check (digest_email_weekly is null or cardinality(digest_email_weekly) between 1 and 10);

comment on column public.notification_preferences.alert_email is
  'Recipient list for urgent owner alert email. Null falls through to businesses.owner_email, then ADMIN_EMAIL. A legacy single address is the first entry.';

comment on column public.notification_preferences.digest_email_daily is
  'Optional recipient list for the daily digest. Null falls through to alert_email, then owner_email, then ADMIN_EMAIL.';

comment on column public.notification_preferences.digest_email_weekly is
  'Optional recipient list for the weekly digest. Null falls through to alert_email, then owner_email, then ADMIN_EMAIL.';
