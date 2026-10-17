/**
 * Start the next worker invocation.
 *
 * The worker route returns as soon as it has accepted the job id. The long
 * step runs in `after()` on that new invocation, so this fetch does not
 * sit inside the previous step's timeout. The cron bearer stays on the
 * server. The browser never sees it.
 *
 * A lost response leaves the row running with a free lease. The stall
 * sweep sends this same kick again. It does not run the step itself.
 */

export type KickResult = { ok: true } | { ok: false; skipped: string };

function adminOpsWorkerUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const base = (env.NEXT_PUBLIC_APP_URL ?? env.APP_BASE_URL ?? "").trim().replace(/\/$/, "");
  if (!base) return null;
  return `${base}/api/internal/admin-ops-worker`;
}

export async function kickAdminOpsWorker(
  jobId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<KickResult> {
  const secret = (env.INTERNAL_CRON_SECRET ?? "").trim();
  if (!secret) return { ok: false, skipped: "INTERNAL_CRON_SECRET is not set" };
  const url = adminOpsWorkerUrl(env);
  if (!url) return { ok: false, skipped: "NEXT_PUBLIC_APP_URL is not set" };
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${secret}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({ jobId })
  });
  if (!response.ok) return { ok: false, skipped: `worker returned ${response.status}` };
  return { ok: true };
}
