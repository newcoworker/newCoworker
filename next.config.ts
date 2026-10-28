import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";
// Imported rather than re-declared, per the single-home rule this constant
// documents. It has no dependencies, so it is safe to pull into the config.
import {
  META_PIXEL_CONNECT_ORIGIN,
  META_PIXEL_SCRIPT_ORIGIN
} from "./src/lib/marketing/meta-pixel";
import { SITE_URL } from "./src/lib/marketing/site-url";

const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

const projectRoot = path.dirname(fileURLToPath(import.meta.url));

// Baseline HTTP security headers applied to every response. These are the
// unambiguously-safe set that does not risk breaking the app's inline
// scripts/styles or third-party integrations (Stripe, Supabase, Vercel):
//   - HSTS: force HTTPS for 2 years incl. subdomains (preload-eligible).
//   - X-Content-Type-Options: stop MIME sniffing.
//   - X-Frame-Options + CSP frame-ancestors: block clickjacking (no framing).
//   - Referrer-Policy: don't leak full URLs cross-origin.
//   - Permissions-Policy: deny powerful browser features the dashboard never uses.
//   - CSP base-uri/object-src: neutralize <base> hijack and legacy plugin embeds.
// A full script/style CSP is intentionally deferred to a separately tuned,
// browser-tested rollout (it requires per-integration allowlisting and a
// Report-Only bake to avoid breaking Stripe Checkout / Supabase auth).
// The STRICT policy we would like to enforce, shipped Report-Only so it
// changes nothing for users while telling us exactly what stands in the way.
//
// It is strict ON PURPOSE, in particular `script-src 'self'` with no
// `unsafe-inline`. Production currently serves ~18 inline <script> blocks (the
// Next hydration payload) with no nonce, so this WILL report on every page
// view. That is the measurement: a report-only policy that already allowed
// `unsafe-inline` would report nothing and teach us nothing.
//
// Enforcing it needs per-request nonces, which Next threads through its own
// inline scripts only for dynamically rendered routes. The marketing pages are
// `force-static` on purpose, so nonces there would trade away static
// generation. That trade is a separate decision, and this header exists to
// price it rather than to pre-empt it.
//
// Reports go to a hard-capped sink (`/api/security/csp-report`) that never
// touches the database. See that route for the cost reasoning.
const cspReportOnly = [
  "default-src 'self'",
  // connect.facebook.net is the Meta Pixel loader (fbevents.js and the
  // signals config). Public marketing pages and the Get Started page
  // (/onboard). The enforced policy below does
  // not set script-src, so this line is what keeps the report-only policy
  // from flagging every marketing page view. The inline bootstrap is still
  // reported, same as Next's own inline scripts, until nonces exist.
  `script-src 'self' ${META_PIXEL_SCRIPT_ORIGIN}`,
  // public/sw.js. Without this, worker-src falls back to script-src, which
  // happens to allow it today; naming it explicitly means a future tightening
  // of script-src cannot silently kill push delivery, whose only symptom
  // would be alerts that stop arriving on devices we do not own.
  "worker-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  // https: already allows the pixel image. The explicit facebook origin is
  // the one the noscript tag and the JS beacon use, so a later tightening
  // of the scheme cannot drop it silently.
  `img-src 'self' data: blob: https: ${META_PIXEL_CONNECT_ORIGIN}`,
  "font-src 'self' data:",
  // www.facebook.com/tr is the PageView beacon (image and sendBeacon).
  // connect.facebook.net is also fetched as XHR for the pixel config.
  `connect-src 'self' https://*.supabase.co wss://*.supabase.co ${META_PIXEL_SCRIPT_ORIGIN} ${META_PIXEL_CONNECT_ORIGIN}`,
  "form-action 'self' https://checkout.stripe.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'",
  "report-uri /api/security/csp-report"
].join("; ");

const securityHeaders = [
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), browsing-topics=()" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'" },
  { key: "Content-Security-Policy-Report-Only", value: cspReportOnly },
  // Overrides the `Access-Control-Allow-Origin: *` that the hosting platform
  // adds to statically served assets. We never set that header in application
  // code, but it was going out on /robots.txt, /llms.txt and files under
  // public/ (verified in production), which a scanner reads as a wildcard CORS
  // misconfiguration.
  //
  // Naming our own origin rather than removing the header, because a headers()
  // rule can set a value but cannot delete one. The practical effect is the
  // same as having no header: a cross-origin browser read is refused either
  // way. Nothing depends on the wildcard, since no authenticated surface
  // returns this header at all and `Access-Control-Allow-Credentials` is never
  // sent anywhere.
  //
  // Crawlers are unaffected: CORS is a browser policy, and server-side
  // fetchers (which is what reads robots.txt and llms.txt) ignore it entirely.
  { key: "Access-Control-Allow-Origin", value: SITE_URL }
];

// /widget/frame is the ONE page that must be embeddable in an <iframe> on
// OTHER sites (the website chat widget). Browsers enforce the INTERSECTION
// of every CSP header on a response, so the global `frame-ancestors 'none'`
// above would override the per-tenant frame-ancestors the frame route sets
// dynamically (from chat_widget_settings.allowed_origins) no matter what we
// add, the global rule's matcher must EXCLUDE the path entirely. Everything
// else from the baseline set that doesn't block framing is re-applied here.
const widgetFrameHeaders = [
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), browsing-topics=()" },
  // No frame-ancestors here: the route handler emits it per tenant. The
  // widget is a public embed, keep it out of search results.
  { key: "X-Robots-Tag", value: "noindex" }
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Stops `next dev` from writing its managed "nextjs-agent-rules" block into
  // AGENTS.md / CLAUDE.md. Next appends that block whenever it detects an AI
  // coding agent, and the block it writes contains an em dash, which the
  // no-em-dash rule bans. It also left those files permanently dirty during
  // local dev, so the block kept turning up staged alongside unrelated work
  // (caught by hand on PR #1498, one revert away from shipping).
  //
  // Editing the block in place does not help: `upsertAgentRulesBlock` in
  // node_modules/next/dist/server/lib/generate-agent-files.js REPLACES
  // everything between the markers on every run, so a sanitized copy is
  // overwritten. This flag is Next's own documented opt-out (config-schema.js
  // declares `agentRules`, start-server.js gates the write on
  // `agentRules !== false`, and Next's own log line points here).
  //
  // The version-matched Next docs the block advertises are still readable at
  // node_modules/next/dist/docs/ for any agent that wants them.
  agentRules: false,
  turbopack: {
    root: projectRoot
  },
  // `ssh2` pulls in native/optional deps (e.g. `cpu-features`) and ships a
  // `crypto.js` file that Turbopack cannot statically analyse for ESM. It must
  // stay as a runtime `require()` on the server, it is only reached from
  // server-only routes (orchestrator / provisioning), never from the browser.
  // `esbuild` is the same shape: its package require()s a platform binary and
  // a README that Turbopack tries to parse. The email-worker deploy loads it
  // at runtime on the server only.
  serverExternalPackages: ["ssh2", "esbuild"],
  // `/api/brand-logo` reads public/logo.png with a path built at runtime, which
  // the bundler cannot trace on its own, so the file would be missing from the
  // deployed function. Force it in.
  //
  // The admin redeploy routes tar a `vps/*` tree at request time
  // (`packVpsServiceSource` in src/lib/vps/vps-service-redeploy.ts). Nothing
  // imports those files, so the tracer omits them and the route fails with
  // "not found in this deployment bundle". Next reads this map from
  // next.config only. Keys are normalized App Router paths: a `*` does not
  // cross a slash, so `/api/admin/vps/*` would miss `[businessId]`. The fleet
  // list route does not pack a tree, so it has no entry.
  outputFileTracingIncludes: {
    "/api/brand-logo": ["./public/logo.png"],
    "/api/admin/vps/[businessId]/redeploy-voice-bridge": [
      "./vps/voice-bridge/**/*"
    ],
    "/api/admin/vps/[businessId]/redeploy-chat-worker": [
      "./vps/chat-worker/**/*",
      "./vps/scripts/heartbeat.sh"
    ],
    "/api/admin/vps/[businessId]/redeploy-aiflow-render": [
      "./vps/aiflow-render/**/*"
    ],
    "/api/admin/vps/[businessId]/redeploy-coworker-worker": [
      "./vps/coworker-worker/**/*"
    ],
    "/api/admin/vps/[businessId]/redeploy-outreach-worker": [
      "./vps/outreach-worker/**/*"
    ],
    "/api/admin/vps/[businessId]/redeploy-social-post-worker": [
      "./vps/social-post-worker/**/*"
    ],
    "/api/admin/vps/[businessId]/redeploy-email-campaign-worker": [
      "./vps/email-campaign-worker/**/*"
    ],
    // Full client redeploy packs the whole vps/ tree from this deployment.
    "/api/internal/admin-ops-worker": [
      "./vps/**/*",
      "./cloudflare/email-worker/**/*",
      "./node_modules/postal-mime/**/*",
      "./node_modules/esbuild/**/*",
      "./node_modules/@esbuild/**/*"
    ],
    // The fleet page reads wrangler.toml to name the worker it is showing.
    "/api/admin/ops/email-worker": ["./cloudflare/email-worker/wrangler.toml"]
  },
  async rewrites() {
    return {
      // beforeFiles runs ahead of the static-file lookup, which is the whole
      // point: it lets /logo.png be answered by a Next route while the actual
      // file stays in public/ for the build-time OG card to read.
      //
      // Without this, the platform serves public/logo.png directly and
      // replaces our Access-Control-Allow-Origin with `*` on any request
      // carrying an Origin header. That wildcard was the last open CASA
      // finding.
      beforeFiles: [{ source: "/logo.png", destination: "/api/brand-logo" }],
      afterFiles: [],
      fallback: []
    };
  },
  async headers() {
    return [
      // Negative lookahead: every path EXCEPT /widget/frame gets the
      // full baseline (incl. the no-framing pair). See widgetFrameHeaders.
      { source: "/((?!widget/frame).*)", headers: securityHeaders },
      { source: "/widget/frame", headers: widgetFrameHeaders }
    ];
  }
};

export default withNextIntl(nextConfig);
