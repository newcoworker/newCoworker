/**
 * When a send is refused for the monthly SMS cap, try one synchronous
 * auto-reload and then reserve again.
 *
 * The cap alert and a skipped send are the wrong outcome while a pack
 * purchase is the thing that should unblock the text: the owner is told
 * texting is paused, the once-per-window alert is spent, and the message
 * is dropped. This asks the Next app to buy the pack (or to notice one
 * already in flight) and retries the reserve before any of that happens.
 *
 * Missing platform URL or cron bearer returns null immediately, which is
 * the old "alert and stop" behavior. A reload that cannot help (rule off,
 * card declined) also returns null after one reserve retry, so a real
 * outage still alerts.
 */

export type SmsReserve = {
  ok?: boolean;
  reason?: string;
  source?: string;
  window_start?: string | null;
  charge_id?: string | null;
};

type RpcResult = { data: unknown; error: { message: string } | null };

/** How long to wait for an in-flight pack purchase before the last reserve. */
const RELOAD_WAIT_MS = 1500;

function denoEnv(name: string): string {
  const deno = (globalThis as { Deno?: { env?: { get?: (key: string) => string | undefined } } })
    .Deno;
  const env = deno?.env;
  if (!env || typeof env.get !== "function") return "";
  return (env.get(name) ?? "").trim();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * POST /api/internal/usage-pack-auto-reload-now and retry the reserve.
 *
 * `granted` and `in_flight` wait once, because the grant can commit a
 * moment after the charge returns. Any other outcome retries the reserve
 * once with no wait, which catches a pack that landed before this call.
 */
async function recoverMonthlySmsReserve(opts: {
  businessId: string;
  appUrl: string;
  bearer: string;
  reserve: () => Promise<SmsReserve | null>;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<SmsReserve | null> {
  const appUrl = opts.appUrl.trim().replace(/\/$/, "");
  const bearer = opts.bearer.trim();
  if (!appUrl || !bearer) return null;
  const fetchFn = opts.fetchFn ?? fetch;
  const wait = opts.sleep ?? sleep;
  let outcome = "unavailable";
  try {
    const res = await fetchFn(`${appUrl}/api/internal/usage-pack-auto-reload-now`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bearer}`,
        Origin: appUrl
      },
      body: JSON.stringify({ businessId: opts.businessId, category: "sms" })
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: { outcome?: string } };
    outcome = body.data?.outcome ?? "unavailable";
  } catch {
    return null;
  }
  const again = await opts.reserve();
  if (again?.ok) return again;
  if (outcome === "granted" || outcome === "in_flight") {
    await wait(RELOAD_WAIT_MS);
    const third = await opts.reserve();
    if (third?.ok) return third;
  }
  return null;
}

/**
 * Reserve retry used by every metered SMS sender.
 *
 * On Deno (the workers) the platform URL and cron bearer come from the
 * function env when the caller does not pass them. On Node the caller
 * passes process.env, because there is no Deno global.
 */
export async function retrySmsReserveAfterAutoReload(opts: {
  businessId: string;
  textUnits: number;
  destinationE164: string;
  rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<RpcResult>;
  appUrl?: string;
  bearer?: string;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<SmsReserve | null> {
  return recoverMonthlySmsReserve({
    businessId: opts.businessId,
    appUrl: opts.appUrl ?? denoEnv("NEXT_PUBLIC_APP_URL"),
    bearer: opts.bearer ?? denoEnv("INTERNAL_CRON_SECRET"),
    fetchFn: opts.fetchFn,
    sleep: opts.sleep,
    reserve: async () => {
      const { data, error } = await opts.rpc("try_reserve_sms_outbound_slot", {
        p_business_id: opts.businessId,
        p_text_units: opts.textUnits,
        p_destination_e164: opts.destinationE164
      });
      if (error || data === null || typeof data !== "object") return null;
      return data as SmsReserve;
    }
  });
}
