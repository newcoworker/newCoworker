---
name: flow-editor-timezone-default
description: New flow timezone fields use the business zone, then the flow window, then America/New_York. Never the browser and never Phoenix.
metadata:
  type: project
---

New quiet hours, offer windows, business-hours gates, calling windows, sleep-until clocks, and schedule triggers in the AiFlow editor write `businesses.timezone`, then the flow's own `timeWindow.timezone`, then `FLOW_TIMEZONE_LAST_RESORT` (`America/New_York` in `supabase/functions/_shared/flow_timezone_fallback.ts`). They do not read the browser timezone. America/New_York is the last resort because these fields are wall-clock windows: UTC would put 09:00-17:00 overnight for a US tenant, and Phoenix does not observe daylight saving so it shifts a Toronto or New York business by an hour for half the year.

Compile prompts still show America/Phoenix and America/Toronto as the shape of an IANA name. The system prompt and the `BUSINESS TIMEZONE` line tell the model not to copy those examples. `get_flow_schema` says the same.

A zone already stored on a flow is left alone. This change does not rewrite saved definitions. HQ's lead follow-up quiet hours stay America/Phoenix on purpose (`HQ_QUIET_HOURS`). A non-HQ business with no timezone gets America/New_York on the follow-up form and on `defaultFirstWeekCadence` when the stored cadence is missing.
