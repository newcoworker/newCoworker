# ChatGPT app (OpenAI Apps SDK): setup and operations

New Coworker as an app inside ChatGPT. The single most useful thing to know:
**a ChatGPT app is a remote MCP server.** OpenAI retired `ai-plugin.json`, and
the Apps SDK is MCP underneath, so the Claude connector
(README "Claude connector (remote MCP)") is most of the product already. What
is genuinely new is the metadata OpenAI demands, two extra tools, a domain
proof, and the listing.

Companion to `docs/SLACK-INTEGRATION.md`, which is the model for how a
marketplace submission is run here.

---

## Architecture map

| Piece | Path |
| --- | --- |
| Route factory (auth, status stamp, 401 shaping) | `src/lib/mcp/server.ts` |
| Client registry (routes, metadata paths) | `src/lib/mcp/routes.ts` |
| Claude endpoint | `src/app/api/mcp/route.ts` |
| ChatGPT endpoint | `src/app/api/mcp/chatgpt/route.ts` (live since 2026-08-11) |
| Tool registry | `src/lib/mcp/registry.ts` (`allMcpTools`), `src/lib/mcp/tools/*` |
| Tool metadata contract (titles, annotations, output schemas) | `src/lib/mcp/tooling.ts` |
| OAuth discovery metadata | `src/lib/mcp/oauth.ts` + `src/app/.well-known/oauth-protected-resource/**` |
| Domain-ownership proof | `src/app/.well-known/openai-apps-challenge/route.ts`, `src/lib/marketing/openai-apps.ts` |
| Per-connector status | `src/lib/mcp/connector-status.ts`, table `mcp_connector_status` |

---

## Env contract

| Variable | Purpose |
| --- | --- |
| `OPENAI_APPS_CHALLENGE_TOKEN` | Domain-ownership token from the submission portal. Served as **plain text** at `/.well-known/openai-apps-challenge`. Unset means the route 404s and the feature is simply off. |

Verification is per **host**, not per path: OpenAI ignores the path of the
submitted MCP URL, so one token covers `/api/mcp` and every `/api/mcp/*` route.
Paste the bare token. The accessor refuses whitespace, a pasted JSON blob, and
implausible lengths, and 404s rather than serving something the portal will
reject, because the portal reports only that verification failed.

---

## What OpenAI requires that Claude never asked for

Every one of these is a documented rejection cause, and the first is the most
cited:

1. **Per-tool annotations**: `readOnlyHint`, `destructiveHint`, `openWorldHint`.
2. **A human-readable `title`** per tool, alongside the snake_case name.
3. **An `outputSchema`** per tool, and `structuredContent` in every result.
   These two are inseparable: declaring a schema and returning text only makes
   the SDK fail **every** call with "has an output schema but no structured
   content was provided".
4. **`search` and `fetch` tools.** ChatGPT rejects a server lacking both unless
   the user has Developer Mode on, so passing in Developer Mode does **not**
   prove we pass the normal gate.
5. **Domain verification** at the well-known path above.
6. **A demo account** that works with no MFA, no email confirmation, and no
   private-network access.

### Annotate what a call sets in motion

The rule that is easy to get wrong, and wrong in the reassuring direction. A
tool answers for what the call **starts**, not for what its own function body
touches:

- `create_contact` looks like a row insert, but it fires `contact_created`,
  which enqueues AiFlows that can text or email the person. Open-world.
- `trigger_flow` and `run_flow` start owner-authored flows whose
  `update_contact` step can carry `removeTags`. Destructive.
- `set_flow_enabled` only changes eligibility for runs that a later,
  independent trigger causes. Stays local.

`tests/mcp-tool-metadata-guard.test.ts` pins the cases no static check can see.

## Meetings

`list_meetings`, `get_meeting`, `create_meeting`, `update_meeting`, and
`delete_meeting` manage Meetings: the bookable meeting types on the Bookings
page (a 30 minute Discovery call, each with its own public link). They are
not appointments someone has already booked. Those stay on
`calendar_find_slots` and `calendar_book_appointment`.

Writes use the same `manage_settings` role as the Bookings page. Payment and
Square catalog fields come back on reads and are not writable here; the
Bookings page still edits them. A business can have at most 10 Meetings.
Deleting a Meeting leaves appointments that were already booked on the calendar.

Both `/api/mcp` and `/api/mcp/chatgpt` advertise these tools from the same
registry. A published ChatGPT app version does not show a new tool until that
version is scanned, submitted, approved, and published.

## Bookings

`calendar_list_bookings` and `calendar_get_booking` read the appointments
already on the books, from the `calendar_booking_dedupe` ledger (the same
list the dashboard Bookings page shows). They are not the bookable meeting
types; those stay on the Meetings tools. The ledger covers platform bookings
on every provider plus synced external Vagaro/Calendly claims, without a
provider API fan-out per call. A booking completed on a Calendly link may
never have landed in the ledger, so an empty list does not prove nothing is
booked there.

`calendar_reschedule_appointment` and `calendar_cancel_appointment` move and
cancel those appointments by the bookingId the list and get tools hand out.
Both reuse the lifecycle cores the dashboard and voice tools share, so
provider resolution and booking semantics come free: Google and Microsoft 365
move and cancel in place, Vagaro, Acuity Scheduling, Cal, a connected Setmore
account, and CalDAV resolve from the ledger only, Calendly cancels through
its API but reschedule returns the invitee's own reschedule link, and a saved
Setmore booking page returns a link for the customer instead of a change. A
booking the ledger cannot find answers as not found, and no calendar
connected answers as not connected; neither invents a success.

Reads and changes use the same `operate_messages` role as the other calendar
tools. List and get are bridged into dashboard chat. Reschedule and cancel
are excluded from that bridge: the inline calendar lifecycle tools carry the
same names. Both `/api/mcp` and `/api/mcp/chatgpt` advertise these tools from
the same registry. A published ChatGPT app version does not show a new tool
until that version is scanned, submitted, approved, and published.

---

## Held tool definitions (2026-12-08 scan)

After the plugin was reconnected, the Findings panel held back the new
definitions of 17 tools and kept the earlier ones live. The panel's "Copy
findings" button gives the exact text. Three kinds of finding appeared:

| Finding | Tools | What we did |
| --- | --- | --- |
| "This new tool definition needs further review before it can be published." | `fetch`, `get_sms_thread`, `list_call_transcripts`, `place_call`, `list_outreach_queue`, `upsert_outreach_prospect`, `update_outreach_draft` | Nothing in the definition to fix: these read or send customer messages, calls, and outreach, and OpenAI holds changed definitions for them until a person reviews them. Use **Request manual review** on the page. |
| "This tool appears to execute operations that are not individually exposed." | `list_flows`, `get_flow`, `get_flow_schema`, `create_flow`, `update_flow`, `trigger_flow`, `run_flow` | Removed the platform-admin sentence from the flows `business_id` description (the only text change against the cached definition), said plainly what a flow's steps can do in the descriptions that save or start a flow, and stated that `get_flow_schema` lists every step type. A flow definition is still a free-form object, so this finding may stay until a person reviews it. |
| "marked openWorldHint: false, but its behavior appears to interact with an independently controlled external system" | `create_meeting`, `update_meeting` | Meeting writes publish, change, or remove a public booking link, so `create_meeting` is `writeExternal` and `update_meeting` and `delete_meeting` are `mutateExternal`. |

The new Meetings tools show "Not published" until a scan passes them.

## OAuth, and what Supabase actually does

Supabase Auth is the authorization server; we host only the consent page.
Probed against production with `debug/mcp-oauth-resource-probe.ts`:

| Capability | Answer |
| --- | --- |
| `authorization_endpoint` / `token_endpoint` | advertised |
| `registration_endpoint` (DCR) | advertised |
| S256 PKCE | advertised |
| `scopes_supported` | `openid profile email phone offline_access` |
| `userinfo_endpoint` | **advertised**, so ChatGPT Enterprise workspace domain verification is reachable |
| `resource_parameter_supported` (RFC 8707) | **absent** |
| `client_id_metadata_document_supported` (CIMD) | **absent**, so DCR stays our path |

**Settled by a live connection, not by the probe.** On 2026-08-11 ChatGPT
connected to `/api/mcp` end to end against production: metadata discovery,
dynamic client registration, the consent page, token exchange, and
authenticated tool calls. `list_businesses`, `get_business` and `list_flows`
all returned real data in a conversation.

So Supabase-as-authorization-server is viable and the RFC 8707 question is no
longer blocking. What remains open is only whether Supabase **binds** the
`resource` into the token's `aud`, which matters if we ever want to enforce
audience. We do not today. `debug/mcp-oauth-resource-probe.ts` still answers it
if needed; it requires a browser consent, and note that the code in the
redirect is the `code=` value, not the `code_challenge` from the authorize URL.

> **Security note, independent of ChatGPT.** If every token for this project
> carries `aud: "authenticated"`, then any Supabase access token for the
> project, including a dashboard session token, is a valid MCP bearer. That is
> the status quo, not something this work introduces, but it is worth writing
> down.

### Redirect URIs

ChatGPT redirects to `https://chatgpt.com/connector/oauth/{callback_id}`, with
`https://chatgpt.com/connector_platform_oauth_redirect` as a legacy fallback.
Under DCR the client registers its own redirect, so nothing is hardcoded here.

---

## Cloudflare: do NOT clone the Anthropic rule

The Claude connector's WAF rule skips bot protection for Anthropic's egress
range `160.79.104.0/21` on `/api/mcp` and `/.well-known/*`. **That shape does
not transfer.** OpenAI publishes ~270 CIDRs at
`https://openai.com/chatgpt-connectors.json` and regenerates the file
frequently, so it cannot be pinned in a WAF expression.

Worse, this is a trap we have already hit: the Jul 2026 `ofid_…` outage was
Cloudflare's `ai_bots_protection = "block"` rejecting the `Claude-User` user
agent regardless of path, and `GPTBot` / `ChatGPT-User` are on the same list.

**Recommended rule: condition on path, not IP.**

```
(http.request.uri.path in {"/api/mcp" "/api/mcp/chatgpt"}
 or starts_with(http.request.uri.path, "/.well-known/"))
-> Skip: Super Bot Fight Mode, all managed rulesets, Browser Integrity Check, UA blocks
```

Bot protection buys nothing on these paths: every meaningful request carries a
bearer that must verify against Supabase, and every unauthenticated one gets a
cheap 401. OAuth is the control, not Cloudflare. Free-plan Bot Fight Mode
ignores skip rules entirely and must stay OFF.

Compensating controls, all three:

1. Cloudflare rate limit on `/api/mcp*`, ~120 req/min per `ip.src`
   (`mitigation_timeout: 10`; rate limiting cannot use `managed_challenge`, per
   `docs/OPS-MARKETING-SCRAPE-WAF.md`).
2. The app-level per-user limiter in `src/lib/mcp/server.ts`.
3. The JWT-shape pre-check, so an unauthenticated flood does not cost a
   Supabase round trip per request.

**Real ChatGPT traffic is getting through today.** The live connection above
means OpenAI's egress is not being blocked on `/api/mcp` right now.

That is luck rather than design, and the reason to still do the rule change:
the existing skip is conditioned on **Anthropic's** IP range, so ChatGPT is
passing on default bot scoring rather than on an explicit allowance. A
reputation shift, a new managed rule, or a Bot Fight Mode toggle would take it
out with no warning and no origin trace.

### The change (APPLIED 2026-08-12)

Done. Rule 1 was **edited in place** rather than added alongside, for a reason
the runbook did not know: the free plan caps custom rules at **five** and four
were already used, so a new rule would have taken the last slot. An edit is also
atomic, so there was never a window with no skip in place.

The rule already skipped exactly the right components (managed rules, Super Bot
Fight Mode, UA blocking, Browser Integrity Check, Security Level) and, usefully,
does **not** skip rate limiting. Only the expression and the name changed: the
`and ip.src in {160.79.104.0/21}` clause is gone.

- **Name:** `MCP endpoints: skip bot protection (path-scoped, all assistants).
  Bearer auth is the control; rate limiting still applies.`
- **Expression:**

```
(http.request.uri.path in {"/api/mcp" "/api/mcp/chatgpt"} or starts_with(http.request.uri.path, "/.well-known/"))
```

- **Action:** Skip
- **Skip:** Super Bot Fight Mode, all managed rulesets, Browser Integrity
  Check, and any User Agent block rules.

**Still open: there is no edge rate limit on `/api/mcp`.** The zone has one rate
limiting rule and it is scoped to the marketing scrape paths; the free plan does
not give us another. So the compensating controls on the MCP paths are the
app-level per-user limiter in `src/lib/mcp/server.ts` and the JWT-shape
pre-check, not the edge. Worth adding if the zone moves off free:

- **Expression:** `starts_with(http.request.uri.path, "/api/mcp")`
- **Characteristics:** `ip.src`
- **Rate:** 120 requests per 60 seconds
- **Action:** Block, `mitigation_timeout: 10`

Confirm the zone's **Block AI bots** setting stays off for these paths, and that
free-plan **Bot Fight Mode** is off entirely, since it runs before WAF rules and
ignores skips.

**Verify after applying**, from off-network. 401 is correct (unauthenticated,
but reaching the origin); 403 means the edge is still blocking, and Cloudflare
Security, Events will name the rule:

```bash
curl -s -o /dev/null -w "%{http_code}\n" -X POST https://www.newcoworker.com/api/mcp/chatgpt \
  -H 'content-type: application/json' \
  -H 'user-agent: Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)' -d '{}'
```

### Second Cloudflare item: the listing pages (APPLIED 2026-08-12)

The submission's **Documentation URL** and the reviewer test plan are fetched by
OpenAI during review, and the zone currently **403s a request that sends no
`Accept-Language` header** (the Jul 2026 scraper rule, see
`docs/OPS-MARKETING-SCRAPE-WAF.md`). A browser always sends one; an automated
validator may not.

```bash
# 403 today. Should be 200 before submitting.
curl -s -o /dev/null -w "%{http_code}\n" https://www.newcoworker.com/integrations/chatgpt

# 200, because curl was given the header a browser would send.
curl -s -o /dev/null -w "%{http_code}\n" -H 'Accept-Language: en-US,en;q=0.9' \
  https://www.newcoworker.com/integrations/chatgpt
```

Pre-existing zone behavior rather than something the ChatGPT pages introduced
(`/integrations/slack` behaves the same). It matters here because a rejection
would read as "documentation URL unreachable" with **nothing in the origin
logs**, the same zero-trace signature as the connector outage. A `ChatGPT-User`
agent WITH the header already gets 200, so the user agent is not the problem.

Done, and NOT by exempting `/integrations/*` wholesale. The two ChatGPT URLs
were added to the existing rule 2, which exists for exactly this reason on the
Slack side ("Slack's submission checker fetches them headerless from datacenter
IPs; a non-200 blocks the listing"). Same problem, same fix, same rule, no new
rule slot consumed.

Verified after applying: both ChatGPT URLs return 200 with **no**
`Accept-Language` header; the Slack URLs, `/privacy` and `/terms` still return
200; and `/pricing` still returns **403**, which is the control proving the
scraper challenge was narrowed for two URLs rather than switched off.

**Failure signatures**, unchanged from the Claude incident: "Couldn't connect"
means an unauthenticated probe was blocked; an `ofid_…` error means OAuth
succeeded and the verification POST 403'd at the edge with zero origin trace.
Check Cloudflare Security, Events before suspecting the app.

---

## Rollout order

1. Set `OPENAI_APPS_CHALLENGE_TOKEN` in Vercel and confirm
   `/.well-known/openai-apps-challenge` serves it.
2. Apply the path-conditioned WAF rule; keep the Anthropic rule until the new
   one is verified.
3. Add the connector in **ChatGPT Developer Mode** (Settings, Connectors,
   Advanced; a **paid** ChatGPT plan is required, the UI does not work on Free)
   against `https://www.newcoworker.com/api/mcp/chatgpt` and exercise OAuth,
   `tools/list`, `search`, `fetch`, and a write.
4. Verify with MCP Inspector (`npx @modelcontextprotocol/inspector`) that
   titles, annotations, and output schemas render as a client sees them.
5. Prepare the demo tenant (below), then submit.

---

## Submission checklist (platform.openai.com/plugins)

- [ ] Verified developer or business identity on the OpenAI platform.
- [ ] Listing: name, short and long description, logo, category.
- [ ] URLs: website, support, **privacy**, **terms**. Both `/privacy` and
      `/terms` exist; confirm each names the ChatGPT app and what it accesses.
- [ ] Documentation URL points at `/integrations/chatgpt`.
- [ ] MCP server URL (Universal): `https://www.newcoworker.com/api/mcp/chatgpt`.
- [ ] Domain verification token placed and confirmed.
- [ ] Auth credentials plus a **demo account**: no MFA, email pre-confirmed,
      seeded with fake contacts, threads and calls, verified from a fresh
      incognito window. **Credentials go in the password manager and the
      submission form, never in the repo or in this file.**
- [ ] Content security policy for any UI component domains.
- [ ] Tool annotations present on every tool (CI-guarded).
- [ ] Starter prompts showing realistic workflows.
- [ ] **Five positive** test cases (prompt, expected behavior, result shape,
      test data) and **three negative** ones (prompt, expected refusal or
      fallback, justification).
- [ ] Country availability: only where the publisher, support process and
      legal terms are ready.
- [ ] Release notes and policy attestations.

### Data-handling rules that shape our responses

Collect only what the task needs; no "just in case" fields, no full
conversation history, and no restricted data (payment details, health records,
government IDs, credentials). Responses must not carry diagnostic metadata,
session ids or trace ids. The metadata guard rejects an output schema whose
keys look like diagnostics.

### Publishing states

Draft, Under Review, Approved, Published, then visible in the directory.
Changing the MCP snapshot means rescanning the server, submitting a new version
for review, and publishing the approved one.

**v1.0.0 was approved 2026-09-15 and published 2026-09-23.** App id
`asdk_app_6a7eba8aeff08191bb01050c2f6d4ab5`. Directory:
https://chatgpt.com/plugins/plugin_asdk_app_6a7eba8aeff08191bb01050c2f6d4ab5.
The app is searchable by the verbatim name; category placement on the directory
main pages is not guaranteed (OpenAI "enhanced distribution"). Adding a tool
still needs a new version scanned, submitted, approved, and published.

**v2.0.0 was approved 2026-10-08 and published 2026-10-12.** It adds
`place_call`. The coworker dials and speaks. ChatGPT does not get the audio.
The same directory URL now serves that tool set. Do not edit the published
listing to change the short description: that opens another version.

---

## Config freeze

Once submitted, treat the tool set, the tool names, and the annotations as
frozen until the review completes. A reviewer tests the snapshot they scanned;
changing it mid-review is what got the July 2026 Zoom update bounced (README
"Zoom OAuth: two clients, one app").

v1.0.0's review is complete, so the freeze for that snapshot is lifted. Adding
or re-annotating a tool still does not appear in the directory until a new
version is scanned, submitted, approved, and published.

The dashboard card and `/integrations/chatgpt` tell customers to open Plugins
in ChatGPT, search for New Coworker, and install it. The ChatGPT card does
not show the pasted server URL.

---

## Known gaps, before submission

- **Outbound attribution: fixed.** Sends carry `mcp_chatgpt` or `mcp`, and the
  thread view labels each correctly.
- **Inline UI components: built.** Three widgets (open times, contact card,
  conversation) on `calendar_find_slots`, `get_contact` and `get_sms_thread`.
  Self-contained documents under `ui://`, so the CSP below is genuinely empty.
- **Audience is unverified**, as above.

---

## The submission form, answered

Everything below is ready to paste. The three items only you can do are marked
**YOU**.

| Field | Value |
| --- | --- |
| Plugin name | New Coworker |
| Short description | Your AI coworker: look up customers, read texts and calls, send messages, and book appointments. |
| MCP server URL (Universal) | `https://www.newcoworker.com/api/mcp/chatgpt` |
| Website | `https://www.newcoworker.com` |
| Documentation | `https://www.newcoworker.com/integrations/chatgpt` |
| Reviewer test plan | `https://www.newcoworker.com/integrations/chatgpt/review-test-plan` |
| Privacy policy | `https://www.newcoworker.com/privacy` |
| Terms | `https://www.newcoworker.com/terms` |
| Category | Productivity / Business |
| Authentication | OAuth 2.1, dynamic client registration, PKCE S256 |
| CSP: connectDomains | (none) |
| CSP: resourceDomains | (none) |
| Logo | **YOU** (PNG, 256x256 or larger, max 10 KB) |
| Verified developer identity | **YOU** |
| Demo account credentials | **YOU** (see below) |

### Starter prompts

1. What is going on with my business today?
2. Find the customer I texted about a quote last week.
3. Show me my conversation with [customer name].
4. What open times do I have on Thursday?
5. Summarize my recent calls.

### Test cases, and the demo account

Both live in [CHATGPT-SUBMISSION-TESTS.md](CHATGPT-SUBMISSION-TESTS.md),
paste-ready, with the seed data the cases assume.

One correction worth carrying: the submission form's **negative** cases are not
refusals. They are prompts the app should **not trigger on at all**, near
misses where a verb or noun overlaps something we really do ("book me a
flight", "text my wife"). An earlier draft here had them as refusals, which
answers a different question than the form asks.

### The demo account (YOU)

Requirements from the guidelines, all of which cause rejection if missed:

- works with **no MFA**, no email confirmation, no private network,
- **email pre-confirmed**, so a reviewer never sees a verification wall,
- seeded with believable but fake contacts, conversations and calls,
- the business's outbound number points somewhere we control, so a reviewer
  testing a send does not text a real person,
- a **second login on the same business with the staff role**, for step 4 of
  the test plan, which is where a reviewer sees permissions actually enforced.

Verify it end to end from a fresh incognito window before submitting.
**Credentials go in the password manager and the submission form. Never in this
repo.**
