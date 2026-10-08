/**
 * Pre-open a Gemini Live session while the phone is still ringing, then
 * either hand it to the media socket or close it without billing.
 *
 * Gemini's own limits (Live API session management, 2026):
 *   - a WebSocket connection lasts about 10 minutes, with a GoAway about
 *     60 seconds before the server drops it
 *   - audio-only sessions without context compression last about 15 minutes
 *   - idle sockets have been observed to die around 2 to 3 minutes without
 *     a GoAway
 * An outbound ring is at most 30 seconds (`timeoutSecs: 30` on the dial).
 * Hold a pre-opened session only while it still has idle life left past a
 * safety margin. Past that, close it and let the answer path connect again.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

/** How long a pre-opened session may sit with no media before we close it. */
export const GEMINI_LIVE_PREOPEN_IDLE_BUDGET_MS = 90_000;
/** Reconnect instead of reusing a session this close to the idle budget. */
export const GEMINI_LIVE_RECONNECT_MARGIN_MS = 20_000;
/** Outbound dial ring (`timeoutSecs: 30`) plus a little webhook slack. */
export const OUTBOUND_RING_WAIT_MS = 35_000;
/** Inbound answer plus the media socket coming up. */
export const INBOUND_ANSWER_WAIT_MS = 15_000;
/** Shortest call still worth opening. Matches the bridge session floor. */
export const MIN_USEFUL_CALL_MS = 30_000;

export type EarlySetupAction = "early_setup" | "early_cancel";
export type EarlyCallDirection = "inbound" | "outbound";

export type EarlySetupFields = {
  v: 1;
  action: EarlySetupAction;
  call_control_id: string;
  business_id: string;
  to_e164: string;
  from_e164: string;
  direction: EarlyCallDirection;
  exp: number;
  nonce: string;
};

/**
 * Canonical bytes for the early-setup MAC. The edge signer in
 * `supabase/functions/_shared/voice_early_setup.ts` must build the same
 * string. Key order is the contract.
 */
function earlySetupCanonical(payload: EarlySetupFields): string {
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

function b64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function signEarlySetupMac(payload: EarlySetupFields, secret: string): string {
  return b64url(createHmac("sha256", secret).update(earlySetupCanonical(payload)).digest());
}

export function verifyEarlySetupMac(
  payload: EarlySetupFields,
  mac: string,
  secret: string
): boolean {
  if (!secret || !mac) return false;
  const expected = signEarlySetupMac(payload, secret);
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(mac, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Do not pre-open when the session cap would run out during the ring and
 * leave nothing useful once someone answers. The answer path connects then.
 */
export function shouldPreopenGeminiSession(args: {
  sessionMaxMs: number;
  waitBudgetMs: number;
  minUsefulCallMs: number;
}): boolean {
  if (!(args.sessionMaxMs > 0) || !(args.minUsefulCallMs > 0)) return false;
  return args.sessionMaxMs - args.waitBudgetMs >= args.minUsefulCallMs;
}

/**
 * `timeLeft` on a Live API GoAway. The SDK has sent a duration string
 * (`"60s"`), a millisecond number, and a `{ seconds, nanos }` object.
 * Unparseable values return null so the caller can treat the socket as
 * about to die.
 */
export function parseGoAwayTimeLeftMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value < 0) return null;
    return value >= 10_000 ? Math.round(value) : Math.round(value * 1000);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    const seconds = /^(\d+(?:\.\d+)?)s$/.exec(trimmed);
    if (seconds) return Math.round(Number(seconds[1]) * 1000);
    const millis = /^(\d+(?:\.\d+)?)ms$/.exec(trimmed);
    if (millis) return Math.round(Number(millis[1]));
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) return parseGoAwayTimeLeftMs(Number(trimmed));
    return null;
  }
  if (value && typeof value === "object") {
    const seconds = (value as { seconds?: unknown }).seconds;
    const nanos = (value as { nanos?: unknown }).nanos;
    if (typeof seconds === "number" || typeof nanos === "number") {
      const s = typeof seconds === "number" && Number.isFinite(seconds) ? seconds : 0;
      const n = typeof nanos === "number" && Number.isFinite(nanos) ? nanos : 0;
      return Math.max(0, Math.round(s * 1000 + n / 1e6));
    }
  }
  return null;
}

/**
 * Bounded queue for audio that arrives before the other side is ready.
 * Caller audio drops the oldest frame (keep the latest speech). Model audio
 * drops the newest frame (keep the start of the greeting).
 */
export function createChunkHold<T>(
  maxChunks: number,
  overflow: "drop-oldest" | "drop-newest"
): {
  push: (chunk: T) => number;
  drain: () => T[];
  readonly size: number;
} {
  const chunks: T[] = [];
  return {
    push(chunk: T): number {
      if (maxChunks <= 0) return 1;
      if (chunks.length < maxChunks) {
        chunks.push(chunk);
        return 0;
      }
      if (overflow === "drop-newest") return 1;
      chunks.shift();
      chunks.push(chunk);
      return 1;
    },
    drain(): T[] {
      return chunks.splice(0, chunks.length);
    },
    get size(): number {
      return chunks.length;
    }
  };
}

export type EarlySessionIdentity = {
  businessId: string;
  toE164: string;
  fromE164: string;
};

export type EarlyBootResult<T> = { ok: true; session: T } | { ok: false };

type SlotPhase = "opening" | "ready" | "attached" | "abandoned" | "skipped";

type Slot<T> = {
  id: string;
  identity: EarlySessionIdentity;
  phase: SlotPhase;
  callStartedAtMs: number;
  openedAtMs: number | null;
  setupCompleteAtMs: number | null;
  goAwayTimeLeftMs: number | null;
  closed: boolean;
  didClose: boolean;
  abandonReason: string;
  promise: Promise<EarlyBootResult<T>>;
  timer: { cancel: () => void } | null;
};

export type EarlyClosable = {
  teardown: () => Promise<void>;
  getUsage?: () => { promptTokens: number; outputTokens: number } | null;
};

export function createEarlySessionRegistry<T extends EarlyClosable>(opts?: {
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => { cancel: () => void };
  idleBudgetMs?: number;
  reconnectMarginMs?: number;
  tombstoneMs?: number;
  onAbandon?: (info: { id: string; reason: string; session: T | null }) => void;
}): {
  begin: (
    id: string,
    identity: EarlySessionIdentity,
    factory: () => Promise<EarlyBootResult<T>>
  ) => void;
  noteSetupComplete: (id: string) => void;
  noteGoAway: (id: string, timeLeftMs: number | null) => void;
  noteClosed: (id: string) => void;
  adopt: (id: string, identity: EarlySessionIdentity) => Promise<T | null>;
  abandon: (id: string, reason: string) => Promise<{ closed: boolean }>;
  timing: (id: string) => { msFromCallStartToSetup: number | null };
} {
  const now = opts?.now ?? (() => Date.now());
  const schedule =
    opts?.schedule ??
    ((fn, ms) => {
      const timer = setTimeout(fn, ms);
      return { cancel: () => clearTimeout(timer) };
    });
  const idleBudgetMs = opts?.idleBudgetMs ?? GEMINI_LIVE_PREOPEN_IDLE_BUDGET_MS;
  const marginMs = opts?.reconnectMarginMs ?? GEMINI_LIVE_RECONNECT_MARGIN_MS;
  const tombstoneMs = opts?.tombstoneMs ?? 180_000;
  const slots = new Map<string, Slot<T>>();

  function forgetLater(id: string, phase: SlotPhase): void {
    schedule(() => {
      const slot = slots.get(id);
      if (slot && slot.phase === phase) slots.delete(id);
    }, tombstoneMs);
  }

  async function closeOnce(slot: Slot<T>): Promise<boolean> {
    if (slot.didClose) return false;
    slot.didClose = true;
    slot.timer?.cancel();
    slot.timer = null;
    let session: T | null = null;
    try {
      const result = await slot.promise;
      if (result.ok) {
        session = result.session;
        await result.session.teardown();
      }
    } catch (err) {
      console.error("voice-bridge: early session close failed", slot.id, err);
    }
    try {
      opts?.onAbandon?.({ id: slot.id, reason: slot.abandonReason, session });
    } catch (err) {
      console.error("voice-bridge: early session abandon hook failed", slot.id, err);
    }
    return session !== null;
  }

  function reusable(slot: Slot<T>, atMs: number): boolean {
    if (slot.closed) return false;
    if (slot.goAwayTimeLeftMs !== null && slot.goAwayTimeLeftMs < marginMs) return false;
    const opened = slot.openedAtMs ?? slot.callStartedAtMs;
    if (atMs - opened > idleBudgetMs - marginMs) return false;
    return true;
  }

  return {
    begin(id, identity, factory) {
      const existing = slots.get(id);
      // A cancel that won the race, or a setup already in flight, must not
      // open a second Live session for the same call.
      if (existing) return;
      const slot: Slot<T> = {
        id,
        identity,
        phase: "opening",
        callStartedAtMs: now(),
        openedAtMs: null,
        setupCompleteAtMs: null,
        goAwayTimeLeftMs: null,
        closed: false,
        didClose: false,
        abandonReason: "",
        promise: Promise.resolve({ ok: false }),
        timer: null
      };
      slots.set(id, slot);
      slot.promise = factory()
        .then((result) => {
          if (slot.phase === "abandoned") {
            void closeOnce(slot);
            return result;
          }
          if (!result.ok) {
            // adopt() is already waiting on this promise and marks the slot
            // skipped itself. Do not clobber `attached` here.
            if (slot.phase !== "attached") {
              slot.phase = "skipped";
              slot.timer?.cancel();
              forgetLater(id, "skipped");
            }
            return result;
          }
          // Set even when media already attached, or adopt() would judge
          // idle age from call start and drop a session that just opened.
          slot.openedAtMs = now();
          if (slot.phase === "opening") slot.phase = "ready";
          return result;
        })
        .catch((err) => {
          console.error("voice-bridge: early session setup failed", id, err);
          if (slot.phase === "opening") slot.phase = "skipped";
          if (slot.phase === "abandoned") void closeOnce(slot);
          return { ok: false } as EarlyBootResult<T>;
        });
      slot.timer = schedule(() => {
        void abandon(id, "idle_budget");
      }, idleBudgetMs);
    },

    noteSetupComplete(id) {
      const slot = slots.get(id);
      if (!slot || slot.setupCompleteAtMs !== null) return;
      slot.setupCompleteAtMs = now();
    },

    noteGoAway(id, timeLeftMs) {
      const slot = slots.get(id);
      if (!slot) return;
      // A GoAway we could not parse still means the socket is about to die.
      slot.goAwayTimeLeftMs = timeLeftMs ?? 0;
    },

    noteClosed(id) {
      const slot = slots.get(id);
      if (!slot) return;
      slot.closed = true;
    },

    async adopt(id, identity) {
      const slot = slots.get(id);
      if (!slot) {
        // Media attached before setup landed (or pre-open was skipped and no
        // setup is coming). The caller boots a normal session on this null
        // return; tombstone the call so a late begin() does not open a
        // second Live session for it.
        const tombstone: Slot<T> = {
          id,
          identity,
          phase: "abandoned",
          callStartedAtMs: now(),
          openedAtMs: null,
          setupCompleteAtMs: null,
          goAwayTimeLeftMs: null,
          closed: false,
          didClose: true,
          abandonReason: "attached_without_preopen",
          promise: Promise.resolve({ ok: false }),
          timer: null
        };
        slots.set(id, tombstone);
        forgetLater(id, "abandoned");
        return null;
      }
      if (slot.phase === "abandoned" || slot.phase === "skipped") return null;
      if (
        slot.identity.businessId !== identity.businessId ||
        slot.identity.toE164 !== identity.toE164 ||
        slot.identity.fromE164 !== identity.fromE164
      ) {
        await abandon(id, "identity_mismatch");
        return null;
      }
      if (slot.phase === "attached") return null;
      slot.phase = "attached";
      slot.timer?.cancel();
      slot.timer = null;
      const result = await slot.promise;
      // abandon() will not touch a slot once it is attached, so a cancel that
      // arrives while this await is in flight leaves the live call in charge.
      if (!result.ok) {
        slot.phase = "skipped";
        forgetLater(id, "skipped");
        return null;
      }
      if (!reusable(slot, now())) {
        slot.phase = "abandoned";
        slot.abandonReason = slot.closed
          ? "session_closed"
          : slot.goAwayTimeLeftMs !== null && slot.goAwayTimeLeftMs < marginMs
            ? "go_away"
            : "idle_budget";
        await closeOnce(slot);
        forgetLater(id, "abandoned");
        return null;
      }
      // The session now belongs to the media path. Evict the slot after the
      // tombstone window so the registry does not grow for the life of the
      // process; a duplicate begin/adopt inside the window is still rejected.
      forgetLater(id, "attached");
      return result.session;
    },

    abandon(id, reason) {
      return abandon(id, reason);
    },

    timing(id) {
      const slot = slots.get(id);
      if (!slot || slot.setupCompleteAtMs === null) return { msFromCallStartToSetup: null };
      return { msFromCallStartToSetup: slot.setupCompleteAtMs - slot.callStartedAtMs };
    }
  };

  async function abandon(id: string, reason: string): Promise<{ closed: boolean }> {
    let slot = slots.get(id);
    if (!slot) {
      // Cancel arrived before setup. Remember it so a late setup does not
      // open a session for a call that already ended.
      const tombstone: Slot<T> = {
        id,
        identity: { businessId: "", toE164: "", fromE164: "" },
        phase: "abandoned",
        callStartedAtMs: now(),
        openedAtMs: null,
        setupCompleteAtMs: null,
        goAwayTimeLeftMs: null,
        closed: false,
        didClose: true,
        abandonReason: reason,
        promise: Promise.resolve({ ok: false }),
        timer: null
      };
      slots.set(id, tombstone);
      forgetLater(id, "abandoned");
      return { closed: false };
    }
    if (slot.phase === "attached" || slot.phase === "abandoned" || slot.phase === "skipped") {
      return { closed: false };
    }
    slot.phase = "abandoned";
    slot.abandonReason = reason;
    slot.timer?.cancel();
    slot.timer = null;
    const closed = await closeOnce(slot);
    forgetLater(id, "abandoned");
    return { closed };
  }
}
