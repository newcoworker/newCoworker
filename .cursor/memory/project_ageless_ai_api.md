---
name: ageless-ai-api
description: "Ageless AI has no public REST catalog. Polling must not guess a host. The webhook is ours. Scar Fairy's Meta lead flow stays off."
metadata:
  node_type: memory
  type: project
---

Ageless AI (RepeatMD's selfie before-and-after app) has no public REST docs as of October 2026. Zapier app slug `ageless-ai`, auth type "other". Instant triggers: New Contact (`newPatientContact`) and Booking Request (`bookingRequest`). Write: Update Client Status. Aesthetic Record's Leads API is the reverse direction (their key pasted into Ageless). PerfectCorp is a different product. Do not invent a base URL, header, or path.

`PUBLISHED_AGELESS_API` in `src/lib/ageless/catalog.ts` stays null until the portal documents `listContactsPath`, `apiKeyHeader`, `apiKeyPrefix` (empty string is a real prefix, null is unknown), and `sinceQueryParam`. `listAgelessContacts` returns `api_unpublished` and does not fetch while that is null. `POST /api/internal/ageless-poll` is not on a timer for the same reason. First lookback is 24 hours so a null cursor cannot text the whole history.

The integration is per business (`ageless_connections`). No global flag. The webhook token is minted by us and only gates `POST /api/webhooks/ageless`. The API key is optional and encrypted. The contact tag and `lead_source` are `Ageless AI`. The flow source is `ageless_ai`.

Scar Fairy (`6cc2d7ba-a007-49d4-93a4-586967e147f1`) is the first customer. Her lead flow stays pinned to `facebook_lead_ads` and stays off. Do not widen or enable it for Ageless leads: the SMS quotes Meta bundle prices and the booking link is still the Vagaro placeholder. She still owes the follow-up spec. Full writeup: `docs/AGELESS-AI.md`.
