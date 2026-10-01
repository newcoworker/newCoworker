---
name: project_plan_card_period_grants
description: "PLAN card denominators are this billing window only: full size of packs bought this window, leftover balance of older packs. Last period's already-spent grant size stays out."
metadata:
  node_type: memory
  type: project
---

The dashboard PLAN row (voice, texts, AI) describes the current billing window.

A pack bought this window raises the denominator by its full original size while it is unexpired, and the numerator includes what was drawn from it this window. A pack bought in an earlier window contributes only what is still spendable this window. Minutes or texts already spent last period drop out of both sides even if the grant has not expired. Two empty-but-unexpired voice packs must not add their original minutes to the card.

AI credit is not drained per turn, so the unexpired credit balance stays in the denominator every period. Standard with no credit pack is spend over $10.

The math is `src/lib/plans/usage-meters.ts`. Voice this-window pack draw comes from settled reservations, and only from the `grant_id` on the reserve snapshot for packs that are still live and were bought before this window. A minute charged to a pack that expired is not poured onto a different pack. Auto-reload and the billing page still show remaining bonus separately.

Related: [[project_sms_window_anchored_to_billing_period]].
