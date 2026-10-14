/**
 * Connected-mailbox fetch for the voice tool description.
 *
 * The bridge does not hold workspace OAuth rows. It asks the platform
 * (POST /api/internal/mail-senders, this box's gateway bearer) for the
 * addresses send_follow_up_email may name. A failure returns [] so call
 * setup continues; the tool description then forbids claiming that only
 * one mailbox is connected.
 */

/** Short enough that a slow platform never holds up Gemini Live setup. */
export const VOICE_MAIL_SENDERS_TIMEOUT_MS = 4_000;

/** Addresses from a platform payload. Non-strings and blanks are dropped. */
export function mailSenderAddresses(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const data = (payload as { data?: { addresses?: unknown } }).data;
  if (!data || !Array.isArray(data.addresses)) return [];
  const out: string[] = [];
  for (const item of data.addresses) {
    if (typeof item !== "string") continue;
    const email = item.trim().toLowerCase();
    if (!email) continue;
    out.push(email);
  }
  return out;
}

export async function loadVoiceMailSenders(params: {
  appBaseUrl: string | undefined;
  gatewayToken: string | undefined;
  businessId: string;
  fetchImpl?: typeof fetch;
}): Promise<string[]> {
  const base = (params.appBaseUrl ?? "").trim().replace(/\/+$/, "");
  const token = (params.gatewayToken ?? "").trim();
  if (!base || !token) return [];
  const fetchImpl = params.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${base}/api/internal/mail-senders`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ businessId: params.businessId }),
      signal: AbortSignal.timeout(VOICE_MAIL_SENDERS_TIMEOUT_MS)
    });
    if (!res.ok) {
      console.warn("voice-bridge: mail senders answered", res.status);
      return [];
    }
    const payload = await res.json().catch(() => null);
    return mailSenderAddresses(payload);
  } catch (err) {
    console.warn(
      "voice-bridge: mail senders unreachable (continuing without)",
      err instanceof Error ? err.message : String(err)
    );
    return [];
  }
}
