/**
 * Sales-mode prompt fetch, the voice twin of the SMS worker's block.
 *
 * The playbook, prices, and tool flags live on the platform (plan config
 * is not on the box). The bridge asks
 * POST /api/internal/sales-mode-context with this box's gateway bearer.
 * Off, or any failure, answers null so call setup never waits on it and
 * a tenant who leaves sales mode off keeps the old prompt.
 */
export const VOICE_SALES_MODE_TIMEOUT_MS = 5_000;

export type VoiceSalesSurface = "voice_inbound" | "voice_outbound";

export async function loadVoiceSalesModePrompt(params: {
  appBaseUrl: string | undefined;
  gatewayToken: string | undefined;
  businessId: string;
  surface: VoiceSalesSurface;
  fetchImpl?: typeof fetch;
}): Promise<string | null> {
  const base = (params.appBaseUrl ?? "").trim().replace(/\/+$/, "");
  const token = (params.gatewayToken ?? "").trim();
  if (!base || !token) return null;
  const fetchImpl = params.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${base}/api/internal/sales-mode-context`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ businessId: params.businessId, surface: params.surface }),
      signal: AbortSignal.timeout(VOICE_SALES_MODE_TIMEOUT_MS)
    });
    if (!res.ok) {
      console.warn("voice-bridge: sales mode context answered", res.status);
      return null;
    }
    const payload = (await res.json().catch(() => null)) as {
      data?: { prompt?: string | null };
    } | null;
    const prompt = payload?.data?.prompt;
    return typeof prompt === "string" && prompt.trim().length > 0 ? prompt.trim() : null;
  } catch (err) {
    console.warn(
      "voice-bridge: sales mode context unreachable (continuing without)",
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}
