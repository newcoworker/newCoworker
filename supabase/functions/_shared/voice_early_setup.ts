/**
 * Ask the tenant voice bridge to open (or close) a Gemini Live session
 * before the media socket exists.
 *
 * The bridge packs `vps/voice-bridge` only, so it cannot import this file.
 * `earlySetupCanonical` is duplicated in
 * `vps/voice-bridge/src/early-session.ts`. The unit test signs here and
 * verifies there, which fails if the two canonical strings drift.
 */

export type EarlySetupAction = "early_setup" | "early_cancel";

export type EarlySetupFields = {
  v: 1;
  action: EarlySetupAction;
  call_control_id: string;
  business_id: string;
  to_e164: string;
  from_e164: string;
  direction: "inbound" | "outbound";
  exp: number;
  nonce: string;
};

export function earlySetupCanonical(payload: EarlySetupFields): string {
  return JSON.stringify({
    v: payload.v,
    action: payload.action,
    call_control_id: payload.call_control_id,
    business_id: payload.business_id,
    to_e164: payload.to_e164,
    from_e164: payload.from_e164,
    direction: payload.direction,
    exp: payload.exp,
    nonce: payload.nonce
  });
}

function b64url(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function signEarlySetup(payload: EarlySetupFields, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(earlySetupCanonical(payload))
  );
  return b64url(sig);
}

/** First non-empty bridge origin: route, then settings, then the env fallback. */
export function bridgeHttpOrigin(...candidates: Array<string | null | undefined>): string {
  for (const candidate of candidates) {
    const trimmed = (candidate ?? "").trim();
    if (trimmed) return trimmed;
  }
  return "";
}

/** Media origin is wss/ws. The early-setup route is plain HTTP on the same host. */
export function earlyVoiceUrl(origin: string, action: EarlySetupAction): string {
  const base = origin
    .trim()
    .replace(/\/+$/, "")
    .replace(/^wss:/i, "https:")
    .replace(/^ws:/i, "http:");
  const path = action === "early_cancel" ? "/voice/early-cancel" : "/voice/early-setup";
  return `${base}${path}`;
}

export async function postEarlyVoiceSetup(args: {
  origin: string;
  secret: string;
  action: EarlySetupAction;
  callControlId: string;
  businessId: string;
  toE164: string;
  fromE164: string;
  direction: "inbound" | "outbound";
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  nowMs?: number;
  nonce?: string;
}): Promise<"ok" | "rejected" | "unreachable" | "skipped"> {
  const origin = args.origin.trim();
  const secret = args.secret.trim();
  if (!origin || !secret) return "skipped";
  const nowMs = args.nowMs ?? Date.now();
  const payload: EarlySetupFields = {
    v: 1,
    action: args.action,
    call_control_id: args.callControlId,
    business_id: args.businessId,
    to_e164: args.toE164,
    from_e164: args.fromE164,
    direction: args.direction,
    exp: Math.floor(nowMs / 1000) + 120,
    nonce: args.nonce ?? crypto.randomUUID().replace(/-/g, "")
  };
  const mac = await signEarlySetup(payload, secret);
  const fetchImpl = args.fetchImpl ?? fetch;
  const timeoutMs = args.timeoutMs ?? 1_200;
  try {
    const res = await fetchImpl(earlyVoiceUrl(origin, args.action), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...payload, mac }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return "rejected";
    return "ok";
  } catch {
    return "unreachable";
  }
}
