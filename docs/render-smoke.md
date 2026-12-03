# Render smoke check

A pre-merge check so a page like the web-chat outage (#2412: a function
passed to a client list component) can never merge. In CI it builds the
app, starts it against a local Supabase with seeded test businesses on
Starter, Standard and Enterprise, signs in as each, and requests every
dashboard route, failing on any server render error.

## Run it locally

```bash
supabase start
npm run build
NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321 \
NEXT_PUBLIC_SUPABASE_ANON_KEY=$(supabase status --output json | jq -r .ANON_KEY) \
SUPABASE_SERVICE_ROLE_KEY=$(supabase status --output json | jq -r .SERVICE_ROLE_KEY) \
npm start > /tmp/render-smoke-app.log 2>&1 &
SUPABASE_URL=http://127.0.0.1:54321 \
SUPABASE_SERVICE_ROLE_KEY=$(supabase status --output json | jq -r .SERVICE_ROLE_KEY) \
SUPABASE_ANON_KEY=$(supabase status --output json | jq -r .ANON_KEY) \
RENDER_SMOKE_SERVER_LOG=/tmp/render-smoke-app.log \
npx tsx scripts/ci/render-smoke.ts
```

It prints a table of route by tier and exits non-zero on any failure.
Unit tests for the helpers live in `tests/render-smoke.test.ts`:
`npx vitest run tests/render-smoke.test.ts`.

## What it checks

- Routes: every dashboard route in `RENDER_SMOKE_ROUTES`
  (`scripts/ci/render-smoke-lib.ts`): `/dashboard`, webchat, Messenger,
  WhatsApp, messages, customers, calls, agents, aiflows, analytics,
  bookings, billing, settings and its main subpages (account, business,
  channels, coworker, number, sidebar, team), notifications, memory,
  tasks, plus the public `/pricing` and `/es/pricing`.
- Per tier (Starter, Standard, Enterprise). A pass is HTTP 200 with no
  error-boundary markers, or an expected redirect for a plan-gated page
  (never a bounce back to `/login`, which means the session was rejected).
- Error markers: the branded error-page headings from `messages`
  ("Something went wrong on our side" / "Algo salió mal de nuestro lado"),
  "Application error", and the error digest labels ("Error reference:" /
  "Referencia del error:"). Markers are matched as RENDERED markup, not bare
  substrings: the `errorPage` messages ship to the client on every page
  (`GLOBAL_CLIENT_MESSAGE_PATHS`), so the bare strings appear in a healthy
  page's messages bundle. The heading only counts inside an `<h1>`, and the
  digest label only when followed by a real digest value (never the
  "{digest}" placeholder). The bare word "digest" is not a marker: it
  appears in normal content (calls "AI digest", aiflows portal digest,
  notification digest labels). One more marker is the React rejection of a
  function passed from a server component to a client component
  ("passed directly to Client Components", #2412): the HTML render
  succeeds (SSR calls the function fine), so no error boundary appears in
  the visible HTML; the rejection surfaces in the RSC payload embedded in
  the page, which the check scans as part of the body. Known limitation:
  the #2412 bug class (a function passed from a server page to a client
  component) is a client hydration error with no server-side signal in a
  plain HTML fetch, so this check passes on the broken commit 4d3df5b9^.
  Catching that class needs a browser-based hydration check; see the PR
  body for the proof runs. A bare `RSC: 1` fetch was tried and reverted:
  the app redirects every such request (HTTP 307), so it cannot be used
  as a payload probe without the full router-state headers.
- The app server log is scanned for "Error:" lines written while the
  check ran.

## Seed data

Minimal and deterministic, in `scripts/ci/render-smoke.ts`: one business
per tier (owner email `render-smoke-<tier>@example.com`), one contact,
one web chat session, one Messenger conversation, one WhatsApp
conversation, one call and one text thread per business, so pages with
lists render list components instead of empty states. Auth users are
created with the admin API and signed in through the normal auth API;
the session is sent as an `@supabase/ssr` cookie (`base64-` + base64url
JSON session, chunked at 3180 chars), built by
`buildSsrSessionCookies` in `scripts/ci/render-smoke-lib.ts`. No seam
inside `src/`; the fixtures and setup script live under `scripts/ci/`
and never enter the production bundle.

## Safety

The script refuses to run against a non-local Supabase URL or app URL
(`isLocalSupabaseUrl` / `isLocalAppUrl` in the lib): plain http on a
loopback host only. No production keys or hosts anywhere.

## CI

The `render-smoke` job in `.github/workflows/ci.yml` runs the heavy
steps (Supabase, build, app, check) only when the PR touches
`src/app`, `src/components`, `src/lib`, `messages`, package files, the
job itself, or the check script. On other PRs it reports success without
the heavy work. It is not part of the merge gate until it has been green
on 10 runs: its check name is in `EXCLUDED_CHECKS` in
`.github/scripts/e2e-gate.sh`; NCPO removes it from that list when the
10-run bar is met.

## Follow-ups (not covered)

- Admin pages (`/admin/...`) are not rendered by this check: they need an
  admin fixture with MFA, which is not simple to set up locally. That is
  a follow-up, not part of this PR.
- The settings `danger` subpage is not in the route list (destructive-action
  page, not a render target).
