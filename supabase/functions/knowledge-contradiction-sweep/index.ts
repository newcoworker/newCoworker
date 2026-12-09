/**
 * Supabase Edge Function: knowledge-contradiction-sweep
 *
 * Cron bridge for the daily tenant knowledge-contradiction scan.
 * pg_cron hits this with `Authorization: Bearer <INTERNAL_CRON_SECRET>`;
 * we validate the bearer, then forward to the Next.js internal endpoint
 * which holds the sweep logic (notification dispatch needs the Node
 * runtime), same indirection as data-retention-sweep.
 *
 * Environment:
 *   INTERNAL_CRON_SECRET    (required), shared with cron and Next.js app
 *   NEXT_PUBLIC_APP_URL     (required), base URL of the Next.js deployment
 */
import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { assertCronAuth } from "../_shared/cron_auth.ts";

const TARGET_PATH = "/api/internal/knowledge-contradiction-sweep";
const REQUEST_TIMEOUT_MS = 290_000;

serve(async (req: Request) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }
  if (!(await assertCronAuth(req))) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  // Same kill switch as the Next.js sweep. Unset means off, so a cron
  // tick does not reach the app until the secret is explicitly enabled.
  // A dry-run body still forwards: review does not send alerts.
  const alertsFlag = (Deno.env.get("KNOWLEDGE_CONTRADICTION_ALERTS_ENABLED") ?? "").trim().toLowerCase();
  const alertsOn = alertsFlag === "1" || alertsFlag === "true" || alertsFlag === "on" || alertsFlag === "yes"; // pragma: allowlist secret
  let dryRun = false;
  try {
    const body = (await req.clone().json()) as { dryRun?: unknown };
    dryRun = body?.dryRun === true; // pragma: allowlist secret
  } catch {
    dryRun = false;
  }
  if (!dryRun && !alertsOn) {
    return json({ ok: true, skipped: true, reason: "alerts_disabled" }, 200); // pragma: allowlist secret
  }

  const appUrl = (Deno.env.get("NEXT_PUBLIC_APP_URL") ?? "").trim();
  const cronSecret = (Deno.env.get("INTERNAL_CRON_SECRET") ?? "").trim();
  if (!appUrl || !cronSecret) {
    return json(
      {
        ok: false,
        error: "server_misconfigured",
        missing: { appUrl: !appUrl, cronSecret: !cronSecret }
      },
      500
    );
  }

  const target = new URL(TARGET_PATH, appUrl).toString();

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(target, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cronSecret}`,
        // Attribution for public.cron_sweep_runs: marks this run as
        // pg_cron-driven, so a route that also accepts the same bearer from
        // elsewhere cannot mask a dead cron job. See src/lib/cron/sweep-run.ts.
        "X-Cron-Job": "knowledge-contradiction-sweep",
        // CSRF gate: src/proxy.ts allows server-to-server bearer POSTs only
        // when Origin matches NEXT_PUBLIC_APP_URL.
        Origin: appUrl
      },
      body: JSON.stringify({ dryRun }),
      signal: controller.signal
    });
    const text = await res.text();
    const contentType = res.headers.get("content-type") ?? "application/json";
    return new Response(text, {
      status: res.status,
      headers: { "Content-Type": contentType }
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("knowledge-contradiction-sweep bridge failure", { target, message });
    return json({ ok: false, error: "bridge_failure" }, 502);
  } finally {
    clearTimeout(timeout);
  }
});

function json(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}
