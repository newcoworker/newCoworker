---
name: dashboard-chat-cloudflare-524
description: "Dashboard chat detaches inline turns still running at 45s and caps the turn at 240s, because Cloudflare 524s a silent origin at about 100s and the function dies at 300s"
metadata:
  node_type: memory
  type: project
  originSessionId: dashboard-chat-background-turn
  modified: 2026-10-08T23:30:00.000Z
---

`POST /api/dashboard/chat` answers inline on central Gemini. Production
sits behind Cloudflare, which returns a non-JSON 524 after about 100s with no
bytes. The route `maxDuration` is 300s, and `after()` counts against that same
budget. Investigating turns (thinking high, 16k output, up to 10 steps of 90s)
were holding the HTTP request open: 126s, 192s, 223s, and one 300s kill on
BA Fitness (`d2d421a8-47ef-4a1d-b8af-7e86a02a95f1`) on 2026-10-08. The user
message was saved. The browser showed the "taking longer than usual" banner.

The fix, in `src/lib/dashboard-chat/inline-background.ts`:

- Fast turns still return `mode: "inline"` with the reply in the body.
- `raceInlineTurn` waits `DASHBOARD_CHAT_INLINE_SYNC_MS` (45s). If the turn
  is still running, the route inserts a `dashboard_chat_jobs` row already
  `processing` with `claimed_by = vercel-inline` (`holdForPlatform`) and
  returns `mode: "background"` plus `jobId`. The browser already polls that
  shape and shows "Your coworker is thinking…". Creation drafts land on
  `result_drafts` and come back from the job poll.
- `claim_chat_job` only takes `queued` rows, so the VPS worker does not run
  the turn in parallel. A text failure inside `after()` releases the same
  row to `queued`. A budget miss stores an honest reply and does not.
- `runInlineChatTurn` gets `budgetMs: 240_000`. It will not start another
  model step or another tool after that. A miss with nothing committed is
  `budget_exhausted`, which the route stores as
  `DASHBOARD_CHAT_BUDGET_REPLY`. Drafts or committed side effects still
  degrade to the honest ok line. 240s leaves room under the 300s kill to
  persist the reply.
- The per-thread lease (`dashboard_chat_turn_leases`, PR #1998) must not
  be released on the way out of POST for a background turn. The route sets
  `turnLeaseHandoff` before it returns. `releaseBackgroundTurnLease` runs
  when this runner finishes the turn (stored reply, budget miss, attachment
  failure, thrown turn). A text failure that re-queues the same job does
  not release: the job keeps `turn_lease_token` and the finish trigger
  releases it. The lease expires on its own at 360s if the holder dies.
  `releaseTurnLease` is null until `claimDashboardChatTurn` is on this
  branch. Then pass `() => releaseDashboardChatTurn(heldLease)` and
  `turnLeaseToken` on the held insert.
- The browser does not grow a second poll. A 200 with `mode: "background"`
  uses the existing job watch (`watchJobUntilSettled`). A non-JSON 5xx
  is PR #1997's late-reply poll, which already hands a pending job to that
  same watch.

Streaming was not used. An investigating turn spends its time in hidden
thinking and tool calls, so a stream can stay silent past 100s, and this
route already left streaming behind in PR #79 because a dropped connection
threw the reply away.

Related: [[project_foreach_cap_is_cloudflare_bound]], [[project_cron_timeout_three_layers]].
