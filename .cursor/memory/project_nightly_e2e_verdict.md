---
name: nightly-e2e-per-test-verdict
description: "The nightly job is red only when the same test fails both full-suite passes. One-pass misses are flake warnings."
metadata:
  node_type: memory
  type: project
  modified: 2026-11-15T18:40:00.000Z
---

Approved by Brian, Nov 15 2026. Run 43735803185 (main @ 11acf3d1) went red
with zero overlap: pass 1 failed clever-seller-name "the self-name retry
hint yields the seller on the new template" and sms-duplicate-replies
booking-pick "tools available: books the pick itself..."; pass 2 failed
business-name-greeting "still greets a real Spanish name" (reply was
"Hi there!" with no María) and voice-tools "a failed booking is never
spoken of as booked, and no unconfirmed slot is booked" (booked
13:00:00Z instead of 10:00:00Z). The old verdict was the second pass's
exit code, so uncorrelated flakes paged the admin.

The verdict now lives in `.github/scripts/e2e-nightly-verdict.ts`, fed by a
vitest JSON report per pass (`--reporter=default --reporter=json
--outputFile.json=test-results/e2e-pass-N.json`). A test is red only when
it fails both passes. A test missing from a pass counts as failed on that
pass, so a crash cannot hide a real failure. A pass with no usable
`testResults` array is infra and fails the job by itself. Flakes are
`::warning::` annotations plus the failure/flake summary in the job
summary. The failure email includes that summary. A flake-only night stays
green and does not email. Do not `workflow_dispatch` this workflow on a PR
branch: the failure step has no branch gate.

`retry: 1` does not re-run `beforeAll`. The Spanish-name case calls
`greet` inside the test so the retry re-rolls the model. Do not change
voice-tools booking assertions here; a separate change owns the product
booking guard.

Related: [[project_translator_interpret_flake]],
[[project_nightly_red_sep4_two_flakes]],
[[project_truly_reply3_interest_flake]],
[[project_live_e2e_cannot_run_locally]].
