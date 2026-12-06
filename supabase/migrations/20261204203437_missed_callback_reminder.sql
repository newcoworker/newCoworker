-- Opt-in missed-callback reminder (Joseph Fellenz case, Amy 621a5b0d, Dec 2026):
-- when a lead asks for a callback and no platform call to them happens
-- within the window, remind the owner or the assigned teammate. Off by
-- default for every tenant; the toggle lives on the Notifications page.
-- The window is the promised time the agreed-callback to-do carries, or,
-- when no time was parsed, the hours below after the agreement.
alter table public.businesses
  add column if not exists missed_callback_reminder_enabled boolean not null default false,
  add column if not exists missed_callback_reminder_window_hours integer not null default 24;

comment on column public.businesses.missed_callback_reminder_enabled is
  'Opt-in: remind the owner or assigned teammate when a lead asked for a callback and nobody called them in time. Default false everywhere.';
comment on column public.businesses.missed_callback_reminder_window_hours is
  'Hours after an unparseable callback agreement before the missed-callback reminder fires. Default 24. Only used when the agreed time could not be parsed; parsed promises use their own due time.';
