-- Owner toggle for the knowledge-contradiction digest.
--
-- Off means this business gets no contradiction digest by SMS, email, or
-- dashboard notification. The conflict cards on the dashboard still appear,
-- so the owner can resolve them. The global kill switch
-- KNOWLEDGE_CONTRADICTION_ALERTS_ENABLED still overrides: when that is off
-- the sweep does not run at all.
--
-- Defaults on, matching the other "tell me when something needs me"
-- toggles. A missing value on a row read before this column existed is
-- treated as on by the sweep (`!== false`).
--
-- grants: none (knowledge_contradiction_alerts): adds a column to
-- public.notification_preferences, which already carries its grants; no new
-- object is created.

alter table public.notification_preferences
  add column if not exists knowledge_contradiction_alerts boolean not null default true; -- pragma: allowlist secret

comment on column public.notification_preferences.knowledge_contradiction_alerts is
  'Send the knowledge-contradiction digest (SMS, email, and the dashboard notification) when the sweep finds disagreeing facts. Default true. Off still leaves the dashboard cards. The env kill switch KNOWLEDGE_CONTRADICTION_ALERTS_ENABLED overrides this.'; -- pragma: allowlist secret
