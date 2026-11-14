---
name: greeting first name
description: business-style contact names must not be split into a greeting first name
metadata:
  type: project
---

## project_greeting_first_name

KYP Ads, Nov 2026: a contact saved as "A & A" was greeted "Hey A", and a
contact (Gokeh) whose saved name looked like a business was greeted "Hey
Top". The derivation was "first whitespace word, politely cased" in
`{{vars.name.first}}` and in the SMS preamble.

`greetingFirstName` in `supabase/functions/_shared/greeting_name.ts` is the
only derivation. It returns "" for company suffixes (LLC, Inc, Co), "&",
single letters, short all-caps brands (IBM, KYP ADS), leading words such as
Top, Best, Pro, and tokens such as Solutions, Group, Services. Callers then
greet with no name, or with "Hi there". A shouted personal name
(SHABIR LUKMANJI) stays a person. A lone three-letter all-caps word stays a
person only when it is a common given name (BOB, TOM, SAM), so UPS, ADT, and
USA do not. Two-letter initials stay a person when a surname follows
(AJ Smith, JR Lopez, TJ Lee, JR Ng), and so does a common given name plus a
surname (AMY LEE, JOE KIM). Hyphenated, accented, and Spanish names stay people.

Wired through: AiFlow `.first` / `.last`, SMS preamble (and its edge twin),
`SMS_CONVERSATION_QUALITY_LINE`, follow-up cadence, warm-call lead text,
calendar client first name, webchat visitor line, monthly owner email, HQ
cadence enrollment, and the voice bridge. The bridge file
`vps/voice-bridge/src/greeting-name.ts` is a lockstep copy because the
bridge cannot import `_shared`. `tests/greeting-name.test.ts` compares them.

Do not change stored contact names to fix a greeting. The render and the
prompt refuse the fake first name.

**How to apply:** a new place that turns a saved name into a greeting goes
through `greetingFirstName`. Do not take the first word yourself. A live
check lives in `tests/e2e/business-name-greeting.e2e.test.ts`.
