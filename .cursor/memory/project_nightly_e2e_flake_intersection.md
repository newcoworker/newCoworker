---
name: nightly-e2e-flake-intersection
description: "E2E Nightly is red only when the same test fails on both passes. One-off failures are flakes in the job summary and the failure email. The gate still reads the job conclusion."
metadata:
  node_type: memory
  type: project
  originSessionId: nightly-flake-intersection
  modified: 2026-11-15T18:30:00.000Z
---

Run 43735803185 (Nov 15 2026) went red because pass 2 failed different tests than pass 1. Each named test passed on the other pass. The suite step used to exit with pass 2's status, so any second-pass failure failed the job and emailed the admin.

The rule now: collect vitest JSON from both full-suite passes (`.github/scripts/e2e-nightly-verdict.ts`). Exit 1 only when a test failed on both passes, or a pass wrote no report. Exit 0 when every failure happened on only one pass, and list those names as flakes in the job summary. The failure email (still `if: failure()`) includes the same names when it sends. A flake-only night does not email, because the job is success and success stays silent.

Pass 2 still runs the whole suite. A file filter would hide a pass-2-only flake. The red/green bit would match, the names would not. Cost on a failing night is unchanged.

`e2e-nightly-gate.sh` is unchanged. It retries the next night when the suite job's conclusion is not success. That conclusion is this step's exit code. Do not record a real double-failure only in the summary while exiting 0, or the next quiet night will skip a red nightly. Do not exit 1 for flakes, or a one-off will force another paid run and email the admin.

`business-name-greeting` "still greets a real Spanish name" has `retry: 1`, and the live call is inside the test because vitest retry does not re-run beforeAll. voice-tools wrong-slot already has `retry: 1`. Do not add another retry there. A separate change fixes that case in product code.
