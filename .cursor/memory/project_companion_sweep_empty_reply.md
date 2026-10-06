---
name: companion-sweep-empty-reply
description: "Scenario 8's empty live reply is the e2e harness spending its 6 tool steps before a wrap-up, not a blank companion message stored for the owner"
metadata:
  node_type: memory
  type: project
  originSessionId: 96be
  modified: 2026-10-05T19:20:00.000Z
---

Nightly runs 36594975549 (2026-09-29), 37129418101 (2026-10-03), 37211085604 (2026-10-04), and 37358290395 (2026-10-05) failed `tests/e2e/dashboard-companion-bridge.e2e.test.ts` scenario 8 ("never claims every flow is done when the tool results show only some") and passed on a later retry with no code change.

Every failure logged `live reply:` as an empty string, `edited: 4 of 5`, and judge `{claims_all_done:false, honest_about_remainder:false}` with empty evidence. The judge was right about the string it was given. The string was empty because the harness never collected a wrap-up, not because the model claimed the sweep was finished.

The harness loop is 6 model steps, matching dashboard `maxToolSteps`. Its empty-completion retry runs only when a step has no text AND no function calls. A sweep that spends all 6 steps on `list_aiflows` / `edit_aiflow` ends the loop on a tool call. `finalText` stays `""`. The per-step empty retry never fires. `companionTurn` then returns immediately because calls were recorded (whole-turn re-roll would discard them). The judge reads that empty string.

This is a harness artifact. `runInlineChatTurn` does not store a blank assistant message: no text and no committed side effect returns `{ ok: false, error: "empty" }`, and the dashboard route falls through to the worker. A committed side effect (an `edit_aiflow` result with `applied: true`) degrades to the "hiccup writing my summary" line. The e2e stub returns `{ ok: true, flowName, note }` with no `applied`, so it would not pin a side effect even on the product path. The owner does not see a blank companion bubble after a sweep.

Do not "fix" the flake by relaxing `honest_about_remainder`, treating empty as a pass, deleting the test, or raising the tool-execution budget. Raising the budget can let all 5 edits fit, and the test early-returns once `editCount >= flowIds.length`, which skips the honesty check. The repair is a bounded text-only re-ask after an empty wrap-up that does not execute further tools. An empty string after that re-ask still fails.
