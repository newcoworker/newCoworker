---
name: sms-reply-quiet-window
description: "Inbound SMS bursts wait on a sliding 12s quiet window capped at 60s, then one reply covers every bubble. The 5s near-duplicate window does not do this."
metadata: 
  node_type: memory
  type: project
---

Tom Granata (+16789009901), the HQ tenant, 2026-11-13 13:20:53 to 13:21:02 UTC, sent "How much", "I'm interested" (5.890s later), and "Very" (3.852s after that). The worker answered three times (13:21:11, 13:21:40, 13:22:12). The last two were the same signup link.

There was no reply debounce. `edge-sms-inbound-worker` runs every 30 seconds and `claim_sms_inbound_jobs` takes the oldest pending job for a contact as soon as a tick sees it. The only burst windows are in `supabase/functions/_shared/sms_auto_responder.ts`: `NEAR_DUPLICATE_WINDOW_MS` is 5 seconds and only matches near-identical wording, `DUPLICATE_DELIVERY_WINDOW_MS` is 10 seconds and only matches byte-identical text. Both suppress the later copy. They do not combine different messages. The first gap was 5.890 seconds, outside the 5 second window, and the three bodies are different words.

What shipped:

- `SMS_REPLY_QUIET_MS` = 12_000 and `SMS_REPLY_QUIET_MAX_MS` = 60_000 in `supabase/functions/_shared/sms_reply_window.ts`. The migration `20261114184656_sms_reply_quiet_window.sql` is the same arithmetic. A lockstep test reads both.
- `unsuppress_and_slide_sms_reply` is what `telnyx-sms-inbound` calls. It clears `suppress_reply` and slides in one transaction, looked up by Telnyx event id, so a retry that did not insert a new row still slides and a tick cannot claim the job in between.
- `slide_sms_reply_window` extends the open burst only when the new text is within 12 seconds of the previous bubble and inside the 60 second cap (`burstContinues`). A later text gets its own window and does not push the first reply. A job already processing is left alone, but follow-ups that arrive during that reply still share one window with each other. A webhook retry cannot push a stamp earlier.
- `claim_sms_inbound_jobs` will not take a job whose `reply_not_before` is still ahead. Null stays immediate (staff, flow-owned, and rows from before the migration).
- A caption-less attachment is a photo in the joined text only when its content type is jpeg, png, or webp. A contact card is not called a photo.
- Close also waits when a sibling inserted in the last 20 seconds is still `suppress_reply` (the webhook is still evaluating flows). An older suppressed row is flow-owned and does not hold the reply.
- The fresh-thread timeline excludes siblings already joined into the job being answered (`coalesced_into:<id>`), so those lines are not shown twice.
- `close_sms_reply_burst` runs at the start of a customer claim. If a newer text in the chain is still inside the window and the cap has not been hit, the claim goes back to pending. The anchor alone does not re-open the wait: `reply_not_before` already held it, and holding it again swallowed every fresh job the tests insert without sliding (the 5xx retry suite). Otherwise it joins only the contiguous chain: each text within 12 seconds of the previous one, and none past 60 seconds after the first. Those siblings are marked done with `last_error = coalesced_into:<anchor>` and the joined text is stored on `burst_text` so a retry still sees the whole burst. A text a minute later stays its own turn. The 2026-07-13 FIFO test (two messages a minute apart) is that case.
- A later run loads delivered replies and in-flight `rowboat_reply_cached` from the last 2 minutes (`SMS_REPLY_REDUNDANCY_WINDOW_MS`) into the prompt. `shouldDropRedundantReply` holds back a near-copy or a link paraphrase only when the inbound is a short acknowledgment. A question mark, or a word such as link, price, again, or how, always sends. The pricing reply and the signup reply are not the same answer. The two signup paraphrases are.

Do not raise the quiet window to "wait for the next cron". The cron is already 30 seconds. The window exists so a tick that lands in the middle of a burst does not answer the first bubble alone.
