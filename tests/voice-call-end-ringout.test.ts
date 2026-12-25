import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { outboundSessionContext } from "../supabase/functions/_shared/voice_outbound";
import {
  sendRingoutOwnerSms,
  type RingoutOwnerSmsDb
} from "../supabase/functions/_shared/voice_ringout_owner_sms";
import {
  suppressedSmsCallControlIdsFromStepResults,
  suppressedSmsVoiceSummaryTeamEvidence,
  VOICE_OWNER_SUMMARY_SENT_EVENT,
  type SuppressedSmsCandidate
} from "../supabase/functions/_shared/sms_suppressed_backstop";
import {
  callerSpokeOnCall,
  derivePlaceCallOutcome
} from "../supabase/functions/_shared/ai_flows/call_outcome";

const __dirname = dirname(fileURLToPath(import.meta.url));
const callEndSrc = readFileSync(
  join(__dirname, "../supabase/functions/telnyx-voice-call-end/index.ts"),
  "utf8"
);

const BIZ = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";
const CALL = "v3:ringout-test";
const OWNER = "+16025550101";
const COPY = "+16025550102";
const LEAD = "+14805551212";
const FROM = "+16025550999";
const PROFILE = "40000000-0000-4000-8000-000000000001";

// Amy-only FOLLOW-UP header (lead-alert category header, 2026-12-08).
const FU = "FOLLOW-UP\n***\n";
const WITH_NOTE = `AI follow-up call to Pat Example (${LEAD}): rang out, no answer, and sent text.`;
const NO_NOTE = `AI follow-up call to Pat Example (${LEAD}): rang out, no answer.`;

type QueryResult = { data: unknown; error: { message: string } | null };

function sessionContext(note?: string, copyE164?: string) {
  return outboundSessionContext({
    toE164: LEAD,
    notifyE164: OWNER,
    persona: null,
    captureFields: null,
    ...(note ? { noAnswerSummaryNote: note } : {}),
    ...(copyE164 ? { copyNotifyE164: copyE164 } : {})
  });
}

function harness(over: {
  alreadyClaimed?: boolean;
  claim?: "throw" | "error";
  release?: "throw" | "error";
  settings?: QueryResult | "throw";
  contact?: QueryResult | "throw";
  log?: { error: { message: string } | null } | "throw";
  /** system_logs insert outcome (the durable summary-sent row). */
  systemLog?: { error: { message: string } | null } | "throw";
  fetchStatus?: number;
  fetchBody?: string;
  fetchThrow?: boolean;
  /** Throw from the nth Telnyx send attempt (1-based), instead of the first. */
  fetchThrowOn?: number;
  /** Return the error status from the nth Telnyx send attempt (1-based). */
  fetchStatusOn?: number;
  /** Monthly cap: the reserve refuses instead of granting a slot. */
  reserve?: "capped";
  /** Cap the nth try_reserve_sms_outbound_slot call (1-based), instead of all. */
  reserveCappedOn?: number;
} = {}) {
  const inserts: Record<string, unknown>[] = [];
  const systemLogInserts: Record<string, unknown>[] = [];
  const contactFilters: string[] = [];
  const rpcs: string[] = [];
  let claimed = over.alreadyClaimed === true;
  let fetchAttempts = 0;
  let reserveAttempts = 0;
  const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    fetchAttempts += 1;
    if (over.fetchThrowOn === fetchAttempts || (over.fetchThrow && fetchAttempts === 1)) {
      throw new Error("network down");
    }
    const errorAttempt = over.fetchStatusOn ?? 1;
    if (fetchAttempts === errorAttempt && over.fetchStatus && over.fetchStatus >= 400) {
      return new Response(over.fetchBody ?? "nope", { status: over.fetchStatus });
    }
    return new Response(over.fetchBody ?? JSON.stringify({ data: { id: "msg_1" } }), {
      status: 200
    });
  });
  const supabase: RingoutOwnerSmsDb = {
    async rpc(fn) {
      rpcs.push(fn);
      if (fn === "voice_claim_ringout_owner_sms") {
        if (over.claim === "throw") throw new Error("claim down");
        if (over.claim === "error") return { data: null, error: { message: "claim db" } };
        if (claimed) return { data: false, error: null };
        claimed = true;
        return { data: true, error: null };
      }
      if (fn === "voice_release_ringout_owner_sms") {
        if (over.release === "throw") throw new Error("release down");
        if (over.release === "error") return { data: null, error: { message: "release db" } };
        claimed = false;
        return { data: null, error: null };
      }
      if (fn === "try_reserve_sms_outbound_slot") {
        reserveAttempts += 1;
        if (over.reserve === "capped" || over.reserveCappedOn === reserveAttempts) {
          return {
            data: { ok: false, reason: "monthly_sms_limit", window_start: "2026-11-01T00:00:00Z" },
            error: null
          };
        }
        return {
          data: { ok: true, source: "plan", window_start: "2026-11-01T00:00:00Z" },
          error: null
        };
      }
      if (fn === "release_sms_outbound_slot") {
        return { data: null, error: null };
      }
      return { data: null, error: { message: `unexpected ${fn}` } };
    },
    from(table: string) {
      const builder = {
        select() {
          return builder;
        },
        eq() {
          return builder;
        },
        or(filters: string) {
          contactFilters.push(`${table}:${filters}`);
          return builder;
        },
        async limit(): Promise<QueryResult> {
          if (over.contact === "throw") throw new Error("contacts down");
          return over.contact ?? { data: [{ display_name: "Pat Example" }], error: null };
        },
        async maybeSingle(): Promise<QueryResult> {
          if (over.settings === "throw") throw new Error("settings down");
          return (
            over.settings ?? {
              data: { telnyx_sms_from_e164: FROM, telnyx_messaging_profile_id: PROFILE },
              error: null
            }
          );
        },
        async insert(row: Record<string, unknown>) {
          if (table === "system_logs") {
            if (over.systemLog === "throw") throw new Error("system log down");
            systemLogInserts.push(row);
            return over.systemLog ?? { error: null };
          }
          if (over.log === "throw") throw new Error("log down");
          inserts.push(row);
          return over.log ?? { error: null };
        }
      };
      return builder;
    }
  };
  return { supabase, fetchImpl, inserts, systemLogInserts, contactFilters, rpcs };
}

function args(over: {
  context?: unknown;
  answered?: boolean;
  businessId?: string;
  callControlId?: string;
  leadE164?: string;
} = {}) {
  return {
    businessId: over.businessId ?? BIZ,
    callControlId: over.callControlId ?? CALL,
    leadE164: over.leadE164 ?? LEAD,
    context: "context" in over ? over.context : sessionContext("and sent text"),
    answered: over.answered ?? false
  };
}

async function send(h: ReturnType<typeof harness>, a = args()) {
  return sendRingoutOwnerSms(
    { supabase: h.supabase, apiKey: "KEY", fetchImpl: h.fetchImpl as unknown as typeof fetch },
    a
  );
}

function sentText(h: ReturnType<typeof harness>): string {
  return sentTextAt(h, 0);
}

function sentTextAt(h: ReturnType<typeof harness>, index: number): string {
  const init = h.fetchImpl.mock.calls[index]?.[1] as RequestInit | undefined;
  const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
  return body.text ?? "";
}

describe("sendRingoutOwnerSms", () => {
  it("texts the owner once, with the note, and logs it as a call summary", async () => {
    const h = harness();
    const first = await send(h);
    const second = await send(h);
    expect(first).toEqual({ sent: true, reason: "sent" });
    expect(second).toEqual({ sent: false, reason: "duplicate" });
    expect(h.fetchImpl).toHaveBeenCalledTimes(1);
    expect(sentText(h)).toBe(FU + WITH_NOTE);
    const init = h.fetchImpl.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>)["Idempotency-Key"]).toBe(
      "ringout-owner-v3-ringout-test"
    );
    expect(h.contactFilters).toEqual([
      `contacts:customer_e164.eq.${LEAD},alias_e164s.cs.{${LEAD}}`
    ]);
    expect(h.inserts).toEqual([
      {
        business_id: BIZ,
        to_e164: OWNER,
        from_e164: FROM,
        body: FU + WITH_NOTE,
        source: "voice_owner_summary",
        run_id: null,
        flow_id: null,
        telnyx_message_id: "msg_1",
        channel: "sms"
      }
    ]);
    expect(h.rpcs.filter((fn) => fn === "voice_claim_ringout_owner_sms")).toHaveLength(2);
    expect(h.rpcs).not.toContain("voice_release_ringout_owner_sms");
    expect(h.rpcs).toContain("try_reserve_sms_outbound_slot");
  });

  it("texts the assigned-agent copy too, with its own idempotency key and log row", async () => {
    const h = harness();
    const result = await send(h, args({ context: sessionContext("and sent text", COPY) }));
    expect(result).toEqual({ sent: true, reason: "sent" });
    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
    expect(sentTextAt(h, 0)).toBe(FU + WITH_NOTE);
    expect(sentTextAt(h, 1)).toBe(FU + WITH_NOTE);
    const copyInit = h.fetchImpl.mock.calls[1][1] as RequestInit;
    expect((copyInit.headers as Record<string, string>)["Idempotency-Key"]).toBe(
      "ringout-copy-v3-ringout-test"
    );
    expect(h.inserts).toEqual([
      {
        business_id: BIZ,
        to_e164: OWNER,
        from_e164: FROM,
        body: FU + WITH_NOTE,
        source: "voice_owner_summary",
        run_id: null,
        flow_id: null,
        telnyx_message_id: "msg_1",
        channel: "sms"
      },
      {
        business_id: BIZ,
        to_e164: COPY,
        from_e164: FROM,
        body: FU + WITH_NOTE,
        source: "voice_owner_summary",
        run_id: null,
        flow_id: null,
        telnyx_message_id: "msg_1",
        channel: "sms"
      }
    ]);
    expect(h.rpcs).not.toContain("voice_release_ringout_owner_sms");
  });

  it("does not double-text when the copy number equals the owner number", async () => {
    const h = harness();
    const result = await send(h, args({ context: sessionContext("and sent text", OWNER) }));
    expect(result).toEqual({ sent: true, reason: "sent" });
    expect(h.fetchImpl).toHaveBeenCalledTimes(1);
    expect(h.inserts).toHaveLength(1);
  });

  it("keeps the claim when the copy send throws, so a redelivery cannot re-text the owner", async () => {
    const h = harness({ fetchThrowOn: 2 });
    const first = await send(h, args({ context: sessionContext("and sent text", COPY) }));
    expect(first).toEqual({ sent: true, reason: "sent_copy_failed" });
    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
    expect(h.inserts).toHaveLength(1);
    expect(h.rpcs).not.toContain("voice_release_ringout_owner_sms");
  });

  it("a redelivery after a copy failure does not text the owner again", async () => {
    const h = harness({ fetchThrowOn: 2 });
    const first = await send(h, args({ context: sessionContext("and sent text", COPY) }));
    expect(first).toEqual({ sent: true, reason: "sent_copy_failed" });
    expect(h.rpcs).not.toContain("voice_release_ringout_owner_sms");
    const retry = await send(h, args({ context: sessionContext("and sent text", COPY) }));
    expect(retry).toEqual({ sent: false, reason: "duplicate" });
    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
    expect(h.inserts).toHaveLength(1);
  });

  it("reports sent_copy_failed and keeps the claim when the cap refuses the copy send", async () => {
    const h = harness({ reserveCappedOn: 2 });
    const result = await send(h, args({ context: sessionContext("and sent text", COPY) }));
    expect(result).toEqual({ sent: true, reason: "sent_copy_failed" });
    expect(h.fetchImpl).toHaveBeenCalledTimes(1);
    expect(h.inserts).toHaveLength(1);
    expect(h.rpcs).not.toContain("voice_release_ringout_owner_sms");
  });

  it("keeps the claim when Telnyx rejects the copy send, so a later event is a duplicate", async () => {
    const h = harness({ fetchStatusOn: 2, fetchStatus: 500, fetchBody: "nope" });
    const result = await send(h, args({ context: sessionContext("and sent text", COPY) }));
    expect(result).toEqual({ sent: true, reason: "sent_copy_failed" });
    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
    expect(h.inserts).toHaveLength(1);
    expect(h.rpcs).not.toContain("voice_release_ringout_owner_sms");
    const retry = await send(h, args({ context: sessionContext("and sent text", COPY) }));
    expect(retry).toEqual({ sent: false, reason: "duplicate" });
    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
    expect(h.inserts).toHaveLength(1);
  });

  it("texts once without the trailing clause when the session has no note", async () => {
    const h = harness();
    const result = await send(h, args({ context: sessionContext() }));
    expect(result).toEqual({ sent: true, reason: "sent" });
    expect(sentText(h)).toBe(FU + NO_NOTE);
    expect(h.inserts[0]?.body).toBe(FU + NO_NOTE);
    expect(h.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not text when the call was answered, a machine or voicemail, or transferred", async () => {
    const machine = sessionContext("and sent text");
    const cases = [
      args({ answered: true }),
      args({ context: { ...machine, machine_detected: true } }),
      args({ context: { ...machine, voicemail_spoken: true } }),
      args({ context: { ...machine, transfer_initiated: true } })
    ];
    for (const a of cases) {
      const h = harness();
      expect(await send(h, a)).toEqual({ sent: false, reason: "skipped" });
      expect(h.fetchImpl).not.toHaveBeenCalled();
      expect(h.rpcs).toEqual([]);
      expect(h.inserts).toEqual([]);
    }
  });

  it("does not text when the session has no summary recipient", async () => {
    const h = harness();
    const result = await send(h, args({ context: { outbound: true } }));
    expect(result).toEqual({ sent: false, reason: "skipped" });
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it("skips a blank business id or call id before claiming", async () => {
    const blankBiz = harness();
    expect(await send(blankBiz, args({ businessId: "  " }))).toEqual({
      sent: false,
      reason: "skipped"
    });
    const blankCall = harness();
    expect(await send(blankCall, args({ callControlId: "  " }))).toEqual({
      sent: false,
      reason: "skipped"
    });
    expect(blankBiz.rpcs).toEqual([]);
    expect(blankCall.fetchImpl).not.toHaveBeenCalled();
  });

  it("does not text without an API key, and does not claim", async () => {
    const h = harness();
    const result = await sendRingoutOwnerSms(
      { supabase: h.supabase, apiKey: "  ", fetchImpl: h.fetchImpl as unknown as typeof fetch },
      args()
    );
    expect(result).toEqual({ sent: false, reason: "no_api_key" });
    expect(h.rpcs).toEqual([]);
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it("does not text when tenant SMS settings are missing or unusable", async () => {
    const thrown = harness({ settings: "throw" });
    expect(await send(thrown)).toEqual({ sent: false, reason: "settings_error" });
    const errored = harness({ settings: { data: null, error: { message: "settings db" } } });
    expect(await send(errored)).toEqual({ sent: false, reason: "no_sms_sender" });
    const missing = harness({ settings: { data: null, error: null } });
    expect(await send(missing)).toEqual({ sent: false, reason: "no_sms_sender" });
    const notObject = harness({ settings: { data: 1, error: null } });
    expect(await send(notObject)).toEqual({ sent: false, reason: "no_sms_sender" });
    const noProfile = harness({
      settings: {
        data: { telnyx_messaging_profile_id: null, telnyx_sms_from_e164: FROM },
        error: null
      }
    });
    expect(await send(noProfile)).toEqual({ sent: false, reason: "no_sms_sender" });
    const blankProfile = harness({
      settings: {
        data: { telnyx_messaging_profile_id: "  ", telnyx_sms_from_e164: FROM },
        error: null
      }
    });
    expect(await send(blankProfile)).toEqual({ sent: false, reason: "no_sms_sender" });
    const noFrom = harness({
      settings: {
        data: { telnyx_messaging_profile_id: PROFILE, telnyx_sms_from_e164: null },
        error: null
      }
    });
    expect(await send(noFrom)).toEqual({ sent: false, reason: "no_sms_sender" });
    for (const h of [thrown, errored, missing, notObject, noProfile, blankProfile, noFrom]) {
      expect(h.fetchImpl).not.toHaveBeenCalled();
      expect(h.rpcs).not.toContain("voice_claim_ringout_owner_sms");
    }
  });

  it("still texts when the lead name cannot be read, using the phone alone", async () => {
    const cases: Array<QueryResult | "throw"> = [
      "throw",
      { data: null, error: { message: "contacts db" } },
      { data: { display_name: "Pat Example" }, error: null },
      { data: [], error: null },
      { data: [{ display_name: 12 }], error: null },
      { data: [{ display_name: "   " }], error: null }
    ];
    for (const contact of cases) {
      const h = harness({ contact });
      const result = await send(h, args({ context: sessionContext() }));
      expect(result).toEqual({ sent: true, reason: "sent" });
      expect(sentText(h)).toBe(FU + `AI follow-up call to ${LEAD}: rang out, no answer.`);
    }
    const noPhone = harness();
    expect(await send(noPhone, args({ context: sessionContext(), leadE164: "  " }))).toEqual({
      sent: true,
      reason: "sent"
    });
    expect(sentText(noPhone)).toBe(FU + "AI follow-up call: rang out, no answer.");
    expect(noPhone.contactFilters).toEqual([]);
  });

  it("keeps a spaced display name, trimmed", async () => {
    const h = harness({ contact: { data: [{ display_name: "  Pat Example  " }], error: null } });
    expect(await send(h, args({ context: sessionContext() }))).toEqual({ sent: true, reason: "sent" });
    expect(sentText(h)).toBe(FU + NO_NOTE);
  });

  it("does not send when the claim fails or another delivery already owns it", async () => {
    const thrown = harness({ claim: "throw" });
    expect(await send(thrown)).toEqual({ sent: false, reason: "claim_failed" });
    const errored = harness({ claim: "error" });
    expect(await send(errored)).toEqual({ sent: false, reason: "claim_failed" });
    const owned = harness({ alreadyClaimed: true });
    expect(await send(owned)).toEqual({ sent: false, reason: "duplicate" });
    for (const h of [thrown, errored, owned]) {
      expect(h.fetchImpl).not.toHaveBeenCalled();
      expect(h.inserts).toEqual([]);
    }
  });

  it("reports monthly_sms_limit and releases the claim when the cap refuses the send", async () => {
    const h = harness({ reserve: "capped" });
    const result = await send(h);
    expect(result).toEqual({ sent: false, reason: "monthly_sms_limit" });
    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect(h.inserts).toEqual([]);
    expect(h.rpcs).toContain("voice_release_ringout_owner_sms");
  });

  it("releases the claim when Telnyx rejects or the send throws, so a later event can retry", async () => {    const rejected = harness({ fetchStatus: 500, fetchBody: "nope" });
    expect(await send(rejected)).toEqual({ sent: false, reason: "send_failed" });
    expect(rejected.rpcs).toContain("voice_release_ringout_owner_sms");
    expect(rejected.inserts).toEqual([]);
    const retry = await send(rejected);
    expect(retry).toEqual({ sent: true, reason: "sent" });
    expect(rejected.fetchImpl).toHaveBeenCalledTimes(2);

    const releaseErr = harness({ fetchStatus: 422, fetchBody: "bad", release: "error" });
    expect(await send(releaseErr)).toEqual({ sent: false, reason: "send_failed" });
    expect(releaseErr.inserts).toEqual([]);

    const threw = harness({ fetchThrow: true, release: "throw" });
    expect(await send(threw)).toEqual({ sent: false, reason: "send_failed" });
    expect(threw.inserts).toEqual([]);
  });

  it("still reports sent when the history row fails, and stores a null message id", async () => {
    const logErr = harness({ log: { error: { message: "log db" } } });
    expect(await send(logErr)).toEqual({ sent: true, reason: "sent" });
    const logThrow = harness({ log: "throw" });
    expect(await send(logThrow)).toEqual({ sent: true, reason: "sent" });

    const bodies = ["not-json", "{}", "{\"data\":{}}", "{\"data\":{\"id\":\"\"}}"];
    for (const fetchBody of bodies) {
      const h = harness({ fetchBody });
      expect(await send(h)).toEqual({ sent: true, reason: "sent" });
      expect(h.inserts[0]?.telnyx_message_id).toBeNull();
    }
  });

  it("writes the durable summary-sent row the backstop ties to the owning call", async () => {
    const h = harness();
    expect(await send(h)).toEqual({ sent: true, reason: "sent" });
    // A redelivery is a duplicate and writes no second row.
    expect(await send(h)).toEqual({ sent: false, reason: "duplicate" });
    expect(h.systemLogInserts).toEqual([
      {
        business_id: BIZ,
        source: "telnyx-voice-call-end",
        level: "info",
        event: VOICE_OWNER_SUMMARY_SENT_EVENT,
        message: `Owner summary sent for call ${CALL} to ${OWNER}.`,
        payload: {
          idempotency_key: `voice_owner_summary:${CALL}:${OWNER}`,
          call_control_id: CALL,
          notify_e164: OWNER,
          ringout: true
        }
      }
    ]);
    // That row is exactly the evidence the suppressed-SMS backstop
    // counts for the run that placed this call, and only that call: a
    // summary naming some other call still leaves the lead unhandled.
    const candidate: SuppressedSmsCandidate = {
      id: "job-1",
      businessId: BIZ,
      customerE164: LEAD,
      inboundText: "Partner referral, please call the buyer.",
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      replyDecisionFinalAt: new Date(Date.now() - 60_000).toISOString(),
      suppressingRunIds: ["run-1"],
      status: "done",
      lastError: "suppressed_by_ai_flow",
      suppressReply: true
    };
    const row = h.systemLogInserts[0];
    const evidenceRow = {
      businessId: row.business_id as string,
      event: row.event as string,
      payload: row.payload,
      createdAt: new Date().toISOString()
    };
    expect(suppressedSmsVoiceSummaryTeamEvidence(candidate, [CALL], [evidenceRow])).toBe(true);
    expect(
      suppressedSmsVoiceSummaryTeamEvidence(candidate, ["someone-elses-call"], [evidenceRow])
    ).toBe(false);
  });

  it("writes a summary-sent row per recipient, owner first", async () => {
    const h = harness();
    const result = await send(h, args({ context: sessionContext("and sent text", COPY) }));
    expect(result).toEqual({ sent: true, reason: "sent" });
    expect(
      h.systemLogInserts.map(
        (row) => (row.payload as { notify_e164?: unknown }).notify_e164
      )
    ).toEqual([OWNER, COPY]);
    expect(
      h.systemLogInserts.map(
        (row) => (row.payload as { idempotency_key?: unknown }).idempotency_key
      )
    ).toEqual([
      `voice_owner_summary:${CALL}:${OWNER}`,
      `voice_owner_summary:${CALL}:${COPY}`
    ]);

    // A copy failure still leaves the owner's durable row behind.
    const copyFailed = harness({ fetchThrowOn: 2 });
    expect(
      await send(copyFailed, args({ context: sessionContext("and sent text", COPY) }))
    ).toEqual({ sent: true, reason: "sent_copy_failed" });
    expect(copyFailed.systemLogInserts).toHaveLength(1);
  });

  it("keys the summary-sent row like the bridge, normalizing the recipient", async () => {
    // Same key derivation as ownerSummaryIdempotencyKey in the voice
    // bridge, so both writers record the same durable row per
    // (call, recipient) however the number was stored.
    const cases: Array<[string, string]> = [
      ["6025550101", "+16025550101"],
      ["44207123456", "44207123456"],
      [" +442071234567 ", "+442071234567"]
    ];
    for (const [notifyE164, keyNumber] of cases) {
      const h = harness();
      const result = await send(
        h,
        args({ context: { ai_takeover: { notify_e164: notifyE164 } } })
      );
      expect(result).toEqual({ sent: true, reason: "sent" });
      const payload = h.systemLogInserts[0]?.payload as {
        idempotency_key?: unknown;
        notify_e164?: unknown;
      };
      expect(payload.idempotency_key).toBe(`voice_owner_summary:${CALL}:${keyNumber}`);
      expect(payload.notify_e164).toBe(notifyE164.trim());
    }
  });

  it("still reports sent when the summary-sent log row fails or throws", async () => {
    // Logging is best-effort: it must never fail the send or turn the
    // hangup webhook into a redelivery. The backstop then has no
    // summary evidence for this call and alerts past grace instead.
    const logErr = harness({ systemLog: { error: { message: "system log db" } } });
    expect(await send(logErr)).toEqual({ sent: true, reason: "sent" });
    expect(logErr.fetchImpl).toHaveBeenCalledTimes(1);
    const logThrow = harness({ systemLog: "throw" });
    expect(await send(logThrow)).toEqual({ sent: true, reason: "sent" });
    expect(logThrow.fetchImpl).toHaveBeenCalledTimes(1);
    expect(logThrow.rpcs).not.toContain("voice_release_ringout_owner_sms");
  });
});

describe("telnyx-voice-call-end unanswered hangup", () => {
  it("sends the ring-out text from the unanswered branch only", () => {
    const start = callEndSrc.indexOf("if (!answered) {");
    const end = callEndSrc.indexOf('jsonOk("outbound_no_answer_released")');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const branch = callEndSrc.slice(start, end);
    expect(branch).toContain("sendRingoutOwnerSms");
    expect(branch).toContain("voice_release_reservation_on_answer_fail");
    expect(callEndSrc.slice(end)).not.toContain("sendRingoutOwnerSms");
    expect(callEndSrc.match(/sendRingoutOwnerSms/g)).toHaveLength(2);
  });
});

describe("derivePlaceCallOutcome", () => {
  it("scores a silent connected call as no_answer for the cadence", () => {
    // Pat Example, Nov 25 8:31 AM MST: 15 s, AI greeting only, zero
    // caller turns, no machine verdict. The no-answer text must fire.
    expect(
      derivePlaceCallOutcome({
        transferInitiated: false,
        machine: false,
        answered: true,
        callerSpoke: false
      })
    ).toBe("no_answer");
  });

  it("keeps answered when the caller spoke at least once", () => {
    expect(
      derivePlaceCallOutcome({
        transferInitiated: false,
        machine: false,
        answered: true,
        callerSpoke: true
      })
    ).toBe("answered");
  });

  it("keeps answered when caller speech is unknown (missing transcript row)", () => {
    // A missing row means the hangup raced the bridge finalize. Unknown is
    // not silence: never downgrade on missing data.
    expect(
      derivePlaceCallOutcome({
        transferInitiated: false,
        machine: false,
        answered: true,
        callerSpoke: null
      })
    ).toBe("answered");
  });

  it("a machine verdict still rides no_answer even when the caller spoke", () => {
    // The machine greeting itself is recorded as a caller turn, so caller
    // speech must not override the AMD stamp.
    expect(
      derivePlaceCallOutcome({
        transferInitiated: false,
        machine: true,
        answered: true,
        callerSpoke: true
      })
    ).toBe("no_answer");
  });

  it("a transfer still wins over silence and a machine verdict", () => {
    expect(
      derivePlaceCallOutcome({
        transferInitiated: true,
        machine: true,
        answered: true,
        callerSpoke: false
      })
    ).toBe("transferred");
  });

  it("an unanswered leg stays no_answer", () => {
    expect(
      derivePlaceCallOutcome({
        transferInitiated: false,
        machine: false,
        answered: false,
        callerSpoke: null
      })
    ).toBe("no_answer");
  });
});

type ScriptedResult = { data?: unknown; error?: { message: string } | null };

/** Chainable fake supabase for the transcript reads: one scripted result per terminal await. */
function transcriptDb(results: ScriptedResult[], over: { throwOnFrom?: boolean } = {}) {
  let idx = 0;
  const calls: Array<{ table: string; name: string; args: unknown[] }> = [];
  const next = (): ScriptedResult => results[idx++] ?? { data: null, error: null };
  const from = (table: string) => {
    if (over.throwOnFrom) throw new Error("db down");
    const builder: Record<string, unknown> = {};
    for (const m of ["select", "eq"]) {
      builder[m] = (...args: unknown[]) => {
        calls.push({ table, name: m, args });
        return builder;
      };
    }
    builder["maybeSingle"] = async () => {
      calls.push({ table, name: "maybeSingle", args: [] });
      return next();
    };
    builder["limit"] = async (...args: unknown[]) => {
      calls.push({ table, name: "limit", args });
      return next();
    };
    return builder;
  };
  return { db: { from }, calls };
}

async function muted<T>(fn: () => Promise<T>): Promise<T> {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    return await fn();
  } finally {
    err.mockRestore();
  }
}

describe("callerSpokeOnCall", () => {
  const TRANSCRIPT = { id: "tr-1", status: "completed" };

  /** Instant sleep that records every pause, so settle timing stays a pin. */
  function instantSleep() {
    const sleeps: number[] = [];
    return {
      sleeps,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      }
    };
  }

  it("returns true when at least one caller turn has non-empty content", async () => {
    const { db, calls } = transcriptDb([
      { data: TRANSCRIPT, error: null },
      {
        data: [{ content: "   " }, { content: null }, { content: "Hello?" }],
        error: null
      }
    ]);
    expect(await callerSpokeOnCall(db, CALL)).toBe(true);
    expect(calls).toContainEqual({
      table: "voice_call_transcripts",
      name: "eq",
      args: ["call_control_id", CALL]
    });
    expect(calls).toContainEqual({
      table: "voice_call_transcript_turns",
      name: "eq",
      args: ["transcript_id", "tr-1"]
    });
    expect(calls).toContainEqual({
      table: "voice_call_transcript_turns",
      name: "eq",
      args: ["role", "caller"]
    });
    expect(calls).toContainEqual({
      table: "voice_call_transcript_turns",
      name: "limit",
      args: [1000]
    });
  });

  it("returns false for the silent call: transcript present, zero non-empty caller turns", async () => {
    const { db } = transcriptDb([
      { data: TRANSCRIPT, error: null },
      { data: [{ content: "   " }, { content: "" }, { content: null }], error: null }
    ]);
    expect(await callerSpokeOnCall(db, CALL)).toBe(false);
  });

  it("returns false when the transcript has no caller turns at all", async () => {
    const empty = transcriptDb([
      { data: TRANSCRIPT, error: null },
      { data: [], error: null }
    ]);
    expect(await callerSpokeOnCall(empty.db, CALL)).toBe(false);
    const nullData = transcriptDb([
      { data: TRANSCRIPT, error: null },
      { data: null, error: null }
    ]);
    expect(await callerSpokeOnCall(nullData.db, CALL)).toBe(false);
  });

  it("returns null when the transcript row is missing (hangup raced the finalize)", async () => {
    const { db, calls } = transcriptDb([{ data: null, error: null }]);
    expect(await callerSpokeOnCall(db, CALL)).toBeNull();
    expect(calls.filter((c) => c.table === "voice_call_transcript_turns")).toEqual([]);
    const noId = transcriptDb([{ data: {}, error: null }]);
    expect(await callerSpokeOnCall(noId.db, CALL)).toBeNull();
  });

  it("returns null on a transcript lookup error, without reading turns", async () => {
    const { db, calls } = transcriptDb([{ data: null, error: { message: "transcripts db" } }]);
    expect(await muted(() => callerSpokeOnCall(db, CALL))).toBeNull();
    expect(calls.filter((c) => c.table === "voice_call_transcript_turns")).toEqual([]);
  });

  it("returns null on a turns lookup error", async () => {
    const { db } = transcriptDb([
      { data: TRANSCRIPT, error: null },
      { data: null, error: { message: "turns db" } }
    ]);
    expect(await muted(() => callerSpokeOnCall(db, CALL))).toBeNull();
  });

  it("returns null when the client throws", async () => {
    const { db } = transcriptDb([], { throwOnFrom: true });
    expect(await muted(() => callerSpokeOnCall(db, CALL))).toBeNull();
  });

  it("selects the transcript status along with the id", async () => {
    const { db, calls } = transcriptDb([
      { data: { id: "tr-1", status: "completed" }, error: null },
      { data: [], error: null }
    ]);
    expect(await callerSpokeOnCall(db, CALL)).toBe(false);
    expect(calls).toContainEqual({
      table: "voice_call_transcripts",
      name: "select",
      args: ["id, status"]
    });
  });

  it("returns false for a completed row with zero non-empty caller turns", async () => {
    const { db } = transcriptDb([
      { data: { id: "tr-1", status: "completed" }, error: null },
      { data: [{ content: "   " }, { content: null }], error: null }
    ]);
    expect(await callerSpokeOnCall(db, CALL)).toBe(false);
  });

  it("returns null while the row stays in_progress, and the call stays answered", async () => {
    // The hangup webhook raced the bridge finalize: the caller's only words
    // may not be saved yet, so unknown must never score as silence.
    const { sleeps, sleep } = instantSleep();
    const { db } = transcriptDb([
      { data: { id: "tr-1", status: "in_progress" }, error: null },
      { data: [], error: null },
      { data: { id: "tr-1", status: "in_progress" }, error: null },
      { data: { id: "tr-1", status: "in_progress" }, error: null },
      { data: { id: "tr-1", status: "in_progress" }, error: null }
    ]);
    const spoke = await callerSpokeOnCall(db, CALL, { sleep });
    expect(spoke).toBeNull();
    expect(sleeps).toEqual([1000, 1000, 1000]);
    expect(
      derivePlaceCallOutcome({
        transferInitiated: false,
        machine: false,
        answered: true,
        callerSpoke: spoke
      })
    ).toBe("answered");
  });

  it("returns false when the row completes on the second read with zero caller turns", async () => {
    const { sleeps, sleep } = instantSleep();
    const { db } = transcriptDb([
      { data: { id: "tr-1", status: "in_progress" }, error: null },
      { data: [], error: null },
      { data: { id: "tr-1", status: "completed" }, error: null },
      { data: [], error: null }
    ]);
    expect(await callerSpokeOnCall(db, CALL, { sleep })).toBe(false);
    expect(sleeps).toEqual([1000]);
  });

  it("returns true right away when an in_progress row already has a caller turn", async () => {
    const { sleeps, sleep } = instantSleep();
    const { db } = transcriptDb([
      { data: { id: "tr-1", status: "in_progress" }, error: null },
      { data: [{ content: "Hello?" }], error: null }
    ]);
    expect(await callerSpokeOnCall(db, CALL, { sleep })).toBe(true);
    expect(sleeps).toEqual([]);
  });

  it("returns null for an errored row", async () => {
    const { db } = transcriptDb([
      { data: { id: "tr-1", status: "errored" }, error: null },
      { data: [], error: null }
    ]);
    expect(await callerSpokeOnCall(db, CALL)).toBeNull();
  });

  it("returns null for a row with no status: unknown, never silence", async () => {
    // A status-less row takes the unknown path, not the completed path.
    const { db } = transcriptDb([
      { data: { id: "tr-1" }, error: null },
      { data: [], error: null }
    ]);
    expect(await callerSpokeOnCall(db, CALL)).toBeNull();
  });

  it("returns null when the row is gone on the settle re-read", async () => {
    const { sleeps, sleep } = instantSleep();
    const { db } = transcriptDb([
      { data: { id: "tr-1", status: "in_progress" }, error: null },
      { data: [], error: null },
      { data: null, error: null }
    ]);
    expect(await callerSpokeOnCall(db, CALL, { sleep })).toBeNull();
    expect(sleeps).toEqual([1000]);
  });

  it("returns null when the settle turns read errors", async () => {
    const { sleeps, sleep } = instantSleep();
    const { db } = transcriptDb([
      { data: { id: "tr-1", status: "in_progress" }, error: null },
      { data: [], error: null },
      { data: { id: "tr-1", status: "completed" }, error: null },
      { data: null, error: { message: "turns db" } }
    ]);
    expect(await muted(() => callerSpokeOnCall(db, CALL, { sleep }))).toBeNull();
    expect(sleeps).toEqual([1000]);
  });

  it("returns null when the row errors on the settle re-read", async () => {
    const { sleeps, sleep } = instantSleep();
    const { db } = transcriptDb([
      { data: { id: "tr-1", status: "in_progress" }, error: null },
      { data: [], error: null },
      { data: { id: "tr-1", status: "errored" }, error: null }
    ]);
    expect(await callerSpokeOnCall(db, CALL, { sleep })).toBeNull();
    expect(sleeps).toEqual([1000]);
  });

  it("uses the real 1 s pause per settle read when no sleep is injected", async () => {
    // Production path: no opts, so the default setTimeout sleep runs. One
    // real second; the row completes on the second read.
    const { db } = transcriptDb([
      { data: { id: "tr-1", status: "in_progress" }, error: null },
      { data: [], error: null },
      { data: { id: "tr-1", status: "completed" }, error: null },
      { data: [], error: null }
    ]);
    expect(await callerSpokeOnCall(db, CALL)).toBe(false);
  });
});

describe("telnyx-voice-call-end silent connected call", () => {
  it("derives the cadence outcome from caller turns in the flow_run branch only", () => {
    const start = callEndSrc.indexOf("} else if (obCtx.flow_run) {");
    const end = callEndSrc.indexOf("if (!answered) {", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const branch = callEndSrc.slice(start, end);
    expect(branch).toContain("callerSpokeOnCall");
    expect(branch).toContain("derivePlaceCallOutcome");
    expect(branch).toContain("resumeFlowRunWithCallOutcome");
    // The warm-call path decides on its own flags and never consults turns.
    const warmStart = callEndSrc.indexOf("if (warmHangup) {");
    const warmEnd = callEndSrc.indexOf("} else if (obCtx.flow_run) {", warmStart);
    expect(warmStart).toBeGreaterThan(0);
    expect(warmEnd).toBeGreaterThan(warmStart);
    expect(callEndSrc.slice(warmStart, warmEnd)).not.toContain("callerSpokeOnCall");
    expect(callEndSrc.slice(warmStart, warmEnd)).not.toContain("derivePlaceCallOutcome");
  });
});

describe("telnyx-voice-call-end greeting beep stamp", () => {
  it("stamps greeting_beep_detected_at when greeting.ended reports a beep", () => {
    // Nov 30 2026 (Pat Example): a provisional machine stamp with no beep
    // is not proof of a voicemail, so the owner summary needs a beep stamp
    // to tell a mailbox from a screener. The greeting branch already stamps
    // greeting_prompt_ended_at for prompt_ended; a beep_detected greeting
    // gets the parallel stamp, so the close handler can read it as proof.
    // Scoped to the greeting branch so a stamp elsewhere in the file cannot
    // stand in for this one.
    const start = callEndSrc.indexOf("if (!AMD_DETECTION_EVENTS.has(eventType)) {");
    const end = callEndSrc.indexOf('const verdict = classifyAmdResult(payload["result"]);', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const branch = callEndSrc.slice(start, end);
    expect(branch).toContain("greeting_beep_detected_at");
    expect(branch).toContain("voice_session_context_merge");
    // The stamp lands on the beep path, not on the prompt_ended noted path:
    // prompt_ended is the first pause in a greeting, not the beep. The
    // noted block returns before the stamp, so the stamp sits past it.
    const notedStart = branch.indexOf('if (greeting === "noted") {');
    const notedReturn = branch.indexOf('return jsonOk("amd_greeting_noted");', notedStart);
    expect(notedStart).toBeGreaterThan(0);
    expect(notedReturn).toBeGreaterThan(notedStart);
    expect(branch.slice(notedStart, notedReturn)).not.toContain("greeting_beep_detected_at");
    expect(branch.indexOf("greeting_beep_detected_at")).toBeGreaterThan(notedReturn);
  });
});
