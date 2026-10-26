/**
 * Tell the app that an inbound call's transcript was just saved.
 *
 * The bridge already has APP_BASE_URL and ROWBOAT_GATEWAY_TOKEN. It does
 * not have the cron secret, so this posts to the gateway-token route.
 * One retry, then give up. Each attempt is aborted after a few seconds so a
 * stalled app cannot hold a socket open. Never throws: a follow-up miss
 * must not take down the media pipe. Callers should not await this from
 * teardown. Spend metering and reservation release run after teardown, and
 * this POST is the slow enroll, not part of settling the call.
 */

/** Long enough for the enroll queries, short enough that a hang is a hang. */
const INBOUND_CALL_NOTIFY_TIMEOUT_MS = 8_000;

export type InboundCallCompletedNotifyInput = {
  appBaseUrl: string;
  gatewayToken: string;
  businessId: string;
  transcriptId: string;
  status: string;
  fetchImpl?: typeof fetch;
  /** Test hook. Production uses INBOUND_CALL_NOTIFY_TIMEOUT_MS. */
  timeoutMs?: number;
};

export async function notifyInboundCallCompleted(
  input: InboundCallCompletedNotifyInput
): Promise<void> {
  if (input.status !== "completed") return;
  const base = input.appBaseUrl.trim().replace(/\/+$/, "");
  const token = input.gatewayToken.trim();
  if (!base || !token || !input.businessId || !input.transcriptId) return;

  const timeoutMs = input.timeoutMs ?? INBOUND_CALL_NOTIFY_TIMEOUT_MS;
  const send = async () => {
    const res = await (input.fetchImpl ?? fetch)(
      `${base}/api/internal/inbound-call-completed`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          businessId: input.businessId,
          transcriptId: input.transcriptId
        }),
        signal: AbortSignal.timeout(timeoutMs)
      }
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`${res.status} ${body.slice(0, 200)}`);
    }
  };

  try {
    await send();
  } catch (err) {
    console.error(
      "voice-bridge: inbound-call-completed notify failed, retrying",
      err instanceof Error ? err.message : String(err)
    );
    try {
      await send();
    } catch (err2) {
      console.error(
        "voice-bridge: inbound-call-completed notify retry failed",
        err2 instanceof Error ? err2.message : String(err2)
      );
    }
  }
}
