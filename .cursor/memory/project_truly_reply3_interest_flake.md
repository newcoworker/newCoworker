---
name: truly-reply3-interest-flake
description: "Bare 'yes I'm still interested' after Truly's second nudge is off the re-engage arm about 25% of draws; the auto-quote detail pins gave_info. Do not accept not_interested."
metadata:
  node_type: memory
  type: project
  modified: 2026-10-25T15:30:00.000Z
---

`tests/e2e/truly-branch-matrix.e2e.test.ts` walk `reply_after_second_nudge`
flaked on nightlies 37358290395 (Oct 5), 38435655615 (Oct 13),
38750259338 (Oct 15), and 40199485509 (Oct 25). The suite-level retry in
`e2e-nightly.yml` does not absorb it: Oct 25 attempt 2 passed this file on
the first pass and failed it on the re-run, with
`expected [ 'gave_info', 'unclear' ] to include 'not_interested'`.
Oct 15 classified the same reply `not_interested`, then `wants_a_call`.
The coverage assertion at the bottom fails only because `reply3_continue`
is covered solely by this walk.

The utterance was synthetic and, against the verbatim categories, ambiguous.
`gave_info` asks for coverage, renewal timing, a date, or other details.
"Sorry for the delay - yes I'm still interested" shares none of that, so a
careful human files it `unclear` (same else arm). `not_interested` is the
category whose name contains "interested", and flash-lite spills there.
Measured 2026-10-25 on `gemini-3.5-flash-lite`, thinking minimal, the worker
prompt from `buildClassifyPrompt`, Gemini 3 generationConfig (no temperature):

| message | n | result |
|---|---|---|
| "Sorry for the delay - yes I'm still interested" | 12 | 9 unclear, 2 not_interested, 1 wants_a_call |
| same sentence plus "in an auto quote" | 20 | 20 gave_info |
| same bare sentence, not_interested description excluding affirmative interest, gave_info owning "still interested" | 8 | 8 gave_info |

Opt-out and "call me right now" stayed correct under both category wordings
(3/3 each). Majority-of-3 at a 25% off-arm rate still fails about 1 run in 6,
so sampling was the wrong absorber. The shipped fix is the coverage detail
in the test utterance. Accepted labels stay `gave_info` and `unclear`.
`not_interested` still fails. The verbatim Truly categories were not edited
(that would be a tenant oneshot; the fixture stays the production definition).

As of Nov 15 2026 the nightly verdict is the intersection of the two
passes ([[project_nightly_e2e_verdict]]). A miss on only the re-run, which
is what Oct 25 did, is a flake warning and does not fail the job. The
utterance fix still stands: at a 25% off-arm rate both passes can still
hit `not_interested`.

Related: [[project_translator_interpret_flake]],
[[feedback_score_prompt_changes_against_outcomes]].
