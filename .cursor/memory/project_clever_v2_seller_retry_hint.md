---
name: clever-v2-seller-retry-hint
description: "Clever's second intro made the self-name retry return an empty seller name; the hint must anchor on the opening greeting, and the 'clearly shows' hedge must not come back"
metadata:
  node_type: memory
  type: project
  originSessionId: 2a86
  modified: 2026-11-14T19:35:00.000Z
---

Found 2026-11-14. Nightly runs 43628605094 and 43630045326, on two branches
whose extraction files matched main, failed
`tests/e2e/clever-seller-name.e2e.test.ts` with `expected '' to be 'donna'`.
The other four cases in that file passed, including Pamela's retry and
Donna's sharpened description.

The model returned `{"seller_first_name":""}` (finish STOP, one non-thought
part). It was not a parse miss and not a thought-part join. The first pass
with the original one-line description still answers "Amy" on the Donna
template (3/3), so the retry is the correction. `acceptSelfNameRetryValue`
rejects an empty retry and keeps "Amy", which is how a blank retry becomes
"Hi Amy" for the seller.

**Why this template and not Pamela.** Clever's second intro greets the
seller ("Hi Donna") and then addresses the agent ("Amy, when is the soonest
you can give Donna a quick call?"). The old hint said to answer with our own
name only when the text "clearly shows" the subject has that name, and the
extraction prompt says to use "" when a field is not present. On a message
that addresses both people, that hedge reads as permission to answer blank.
Pamela's intro still scored clean on the old hint. The scoped spelling line
was already in place; this is not the 2026-08-28 spelling-line failure. See
[[project_extraction_prompt_style_lines]].

**What held, scored on gemini-3.5-flash-lite the same day** (thinking
minimal, Gemini 3 default sampling, the worker's extract config):

| hint | Donna retry | Pamela retry | seller really is Amy | no other name |
|---|---|---|---|---|
| old "clearly shows" hedge | 12/14, 2 empty | 7/7 | not re-scored | not re-scored |
| greeting anchor, no "clearly" | 24/24 | 14/14 | 6/6 Amy | 6/6 empty |

The shipped sentence is in `withSelfNameRetryHint`: the subject is the
person greeted at the START of the message ("Hi <name>"), answer with that
first name, and use our own name only when the text shows the subject
genuinely has that same name. The same-name escape stays, because a lead
can share the owner's name and an empty or identical retry must keep the
first answer. Do not add "do not return an empty string" as a blanket: the
no-other-name cell must stay empty so the retry does not invent a person.

**How to apply:** do not restore "clearly shows" or "otherwise answer the
actual subject's name" without re-scoring Donna and Pamela. Live Amy flows
already carry the sharpened field description from
`scripts/oneshot/patch-clever-group-reply-name-desc.ts` (applied 2026-07-23);
this hint is the code path for when a first pass still says Amy. No
production data change belongs with a hint edit.
