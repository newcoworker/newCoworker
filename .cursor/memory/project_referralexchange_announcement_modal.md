---
name: referralexchange-announcement-modal
description: ReferralExchange QuickConnect "NEW FEATURE" dialog covers the lead-page screenshot. Dismiss it in the render service before capture. Do not patch the live flow.
metadata:
  type: project
---

## QuickConnect announcement covers the lead screenshot

ReferralExchange (RealEstateAgents.com) shows a modal on the lead page:

"NEW FEATURE: Contact Referrals Faster with QuickConnect Email Templates"

Buttons: X, "Create a QuickConnect Template", "I'll Do This Later", and the
lead's own "Email {name}" control on or under the card. The browse step
screenshots that page and attaches it to the team email and text. Extract
mode used to take the shot with the modal still up, so the team received a
picture of the announcement instead of the lead (Dan Jackson, Gilbert AZ,
Oct 2026).

`dismissBlockingOverlays` does not handle this. It runs only after an action
click fails, and only for a fixed layer covering about 85% of the viewport.
The QuickConnect card is smaller than that, and the lead browse is extract
mode, which never clicks.

Fix lives in the render service, not in Amy's flow:

- `dismissReferralExchangeAnnouncements` in `vps/aiflow-render/actions.mjs`
- called from `dismissAnnouncementsBeforeCapture` in `server.mjs` on both
  extract paths (before the read and the screenshot) and on the action
  success path (before the after-shot). Failure shots and the dry run do
  not call it.
- Hosts: `referralexchange.com` and `realestateagents.com` only.
- Close order: several X / close selectors, then "I'll Do This Later" (and
  maybe later / not now / no thanks / got it / skip), then Escape, then a
  short wait and a re-check that the dialog is gone.
- Never clicks "Create a QuickConnect Template", "Email ...", Submit, Accept,
  Claim, or Continue.
- No modal, a failed click, and a thrown page error all return. The lead
  still sends.

A merged `vps/aiflow-render` change is not live until
`tsx debug/redeploy-aiflow-render.ts` runs per tenant (`--all` for the fleet).
The script packs the tree from the runner. The box is not a git checkout.
It greps for both function names and exits non-zero if either is missing.
Do not edit the live AiFlow to work around the modal.
