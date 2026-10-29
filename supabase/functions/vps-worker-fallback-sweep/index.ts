/**
 * Supabase Edge Function: vps-worker-fallback-sweep
 *
 * Cron bridge for the shared VPS worker fallback sweeper. pg_cron hits this
 * every 2 minutes with Authorization: Bearer <INTERNAL_CRON_SECRET>; we
 * validate the bearer, then forward to the Next.js internal worker (which
 * needs the Node runtime for the Supabase client), the same indirection as
 * the coworker-jobs and data-retention sweeps.
 *
 * The sweeper only flips fallback_active flags and logs transitions; it
 * never executes runs. See src/lib/vps/worker-heartbeat.ts for the flag
 * contract.
 *
 * Environment:
 *   INTERNAL_CRON_SECRET    (required): shared with cron and Next.js app
 *   NEXT_PUBLIC_APP_URL     (required): base URL of the Next.js deployment
 */
import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
import { assertCronAuth } from "../_shared/cron_auth.ts";

const TARGET_PATH = "/api/internal/vps-worker-fallback-sweep";
// Matches the Next route's maxDuration ceiling.
const REQUEST_TIMEOUT_MS = 290_000;

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

serve(async (req: Request) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }
  if (!(await assertCronAuth(req))) {
    return json({ ok: false, error: "unauthorized" }, 401);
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
        // pg_cron-driven, so a route that also accepts the same bearer <redacted>
        // elsewhere cannot mask a dead cron job. See src/lib/cron/sweep-run.ts.
        "X-Cron-Job": "vps-worker-fallback-sweep",
        // CSRF gate: src/proxy.ts allows server-to-server bearer <redacted> only
        // when Origin matches NEXT_PUBLIC_APP_URL.
        Origin: appUrl
      },
      body: "{}",
      signal: controller.signal
    });
    const text = await res.text();
    return new Response(text, {
      status: res.status,
      headers: { "Content-Type": "application/json" }
    });
  } catch (err) {
    // Log the detail server-side only: the response carries a generic
    // code, never the error message or stack, so internal details
    // (target URL shape, fetch internals) do not leak to the caller.
    const message = err instanceof Error ? err.message : String(err);
    console.error("vps-worker-fallback-sweep bridge failure", {
      target,
      message
    });
    return json({ ok: false, error: "bridge_failure" }, 502);
  } finally {
    clearTimeout(timeout);
  }
});
