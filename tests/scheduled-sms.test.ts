import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  SCHEDULED_SMS_BATCH_SIZE,
  dispatchBody,
  processDueScheduledSms,
  scheduledSmsTierAllowed,
  type ScheduledSmsSupabase
} from "../supabase/functions/_shared/scheduled_sms";

type DbResult = { data: unknown; error: { message: string } | null };

const ROW = {
  id: "sched-1",
  business_id: "biz-1",
  to_e164: "+15551234567",
  body: "Reminder: your appointment is tomorrow at 10am."
};

function makeSupabase(overrides: {
  claim?: DbResult;
  business?: DbResult;
  telnyxSettings?: DbResult;
  channelSettings?: DbResult;
  priorLog?: DbResult;
  rpc?: (fn: string, args: Record<string, unknown>) => DbResult;
  updateResult?: DbResult;
  updateThrows?: unknown;
  insertResult?: DbResult;
  contacts?: DbResult | Array<DbResult | Error | string>;
  contactsThrows?: unknown;
}) {
  const updateEq =
    overrides.updateThrows !== undefined
      ? vi.fn().mockRejectedValue(overrides.updateThrows)
      : vi.fn().mockResolvedValue(overrides.updateResult ?? { data: null, error: null });
  const update = vi.fn().mockReturnValue({ eq: updateEq });
  const insert = vi.fn().mockResolvedValue(overrides.insertResult ?? { data: null, error: null });
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    if (fn === "claim_due_scheduled_sms") {
      return overrides.claim ?? { data: [ROW], error: null };
    }
    if (overrides.rpc) return overrides.rpc(fn, args);
    if (fn === "sms_is_opted_out") return { data: false, error: null };
    if (fn === "try_reserve_sms_outbound_slot") {
      return { data: { ok: true, source: "included" }, error: null };
    }
    return { data: null, error: null };
  });
  const from = vi.fn((table: string) => ({
    select: vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        or: vi.fn().mockReturnValue({
          limit: vi.fn(async () => {
            if (table === "contacts") {
              if (overrides.contactsThrows !== undefined) throw overrides.contactsThrows;
              if (Array.isArray(overrides.contacts)) {
                const next = overrides.contacts.shift();
                if (next instanceof Error || typeof next === "string") throw next;
                return next ?? { data: [], error: null };
              }
              return overrides.contacts ?? { data: [], error: null };
            }
            return { data: [], error: null };
          })
        }),
        maybeSingle: vi.fn(async () => {
          if (table === "businesses") {
            return overrides.business ?? { data: { tier: "standard" }, error: null };
          }
          if (table === "business_telnyx_settings") {
            return (
              overrides.telnyxSettings ?? {
                data: {
                  telnyx_messaging_profile_id: "prof_biz",
                  telnyx_sms_from_e164: "+15550001111"
                },
                error: null
              }
            );
          }
          if (table === "business_channel_settings") {
            return overrides.channelSettings ?? { data: null, error: null };
          }
          if (table === "sms_outbound_log") {
            return overrides.priorLog ?? { data: null, error: null };
          }
          return { data: null, error: null };
        })
      })
    }),
    update,
    insert
  }));
  return {
    supabase: { from, rpc } as unknown as ScheduledSmsSupabase,
    from,
    rpc,
    update,
    updateEq,
    insert
  };
}

function okFetch(mid = "msg_1") {
  return vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    text: vi.fn().mockResolvedValue(JSON.stringify({ data: { id: mid } }))
  }) as unknown as typeof fetch;
}

const baseOpts = {
  telnyxApiKey: "key_1",
  defaultMessagingProfileId: "prof_env",
  defaultFromE164: "+15559990000"
};

describe("scheduled SMS dispatch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("scheduledSmsTierAllowed gates on standard/enterprise, except a held MCP text on Starter", () => {
    expect(scheduledSmsTierAllowed("standard")).toBe(true);
    expect(scheduledSmsTierAllowed("enterprise")).toBe(true);
    expect(scheduledSmsTierAllowed("starter")).toBe(false);
    expect(scheduledSmsTierAllowed(null)).toBe(false);
    expect(scheduledSmsTierAllowed(undefined)).toBe(false);
    // A held MCP text is a deferral of a send the owner already asked for,
    // not the Standard queue-for-later perk, so it still dispatches on Starter.
    expect(scheduledSmsTierAllowed("starter", "mcp")).toBe(true);
    expect(scheduledSmsTierAllowed("standard", "mcp")).toBe(true);
    expect(scheduledSmsTierAllowed("enterprise", "mcp")).toBe(true);
    expect(scheduledSmsTierAllowed(null, "mcp")).toBe(false);
    expect(scheduledSmsTierAllowed(undefined, "mcp")).toBe(false);
    // Every other creator still fails on Starter.
    expect(scheduledSmsTierAllowed("starter", "owner")).toBe(false);
    expect(scheduledSmsTierAllowed("starter", "sms_coworker")).toBe(false);
    expect(scheduledSmsTierAllowed("starter", "warm_call_followup")).toBe(false);
  });

  it("throws when the claim RPC errors", async () => {
    const { supabase } = makeSupabase({ claim: { data: null, error: { message: "db down" } } });
    await expect(processDueScheduledSms(supabase, baseOpts)).rejects.toThrow(
      "claim_due_scheduled_sms: db down"
    );
  });

  it("returns empty on an empty (or non-array) claim", async () => {
    const empty = makeSupabase({ claim: { data: [], error: null } });
    expect(await processDueScheduledSms(empty.supabase, baseOpts)).toEqual({
      claimed: 0,
      outcomes: []
    });

    const nonArray = makeSupabase({ claim: { data: null, error: null } });
    expect(await processDueScheduledSms(nonArray.supabase, baseOpts)).toEqual({
      claimed: 0,
      outcomes: []
    });
  });

  describe("body encoding on the way out", () => {
    // The reminder the schedule_text tool queues, in the shape it queues it:
    // long enough to bill as more than one segment, and quoting a clock time,
    // so Intl's U+202F is sitting between "6:30" and "PM".
    const TIMED = `Reminder: your call with Amy is at 6:30\u202FPM today. ${"Reply here if anything changes. ".repeat(9)}`;

    it("normalizes a body the texting coworker queued", () => {
      const out = dispatchBody({ ...ROW, body: TIMED, created_by: "sms_coworker" });
      expect(out).toContain("6:30 PM");
      expect(out).not.toContain("\u202F");
      // The point of the exercise: GSM-7 instead of UCS-2, which is 153
      // characters per segment instead of 67.
      expect(/[^\x00-\x7F]/.test(out)).toBe(false);
    });

    it("normalizes a warm-call follow-up queued for quiet hours", () => {
      const out = dispatchBody({ ...ROW, body: TIMED, created_by: "warm_call_followup" });
      expect(out).toContain("6:30 PM");
      expect(out).not.toContain("\u202F");
    });

    it("normalizes a held MCP text the same way, its body is model-written too", () => {
      const out = dispatchBody({ ...ROW, body: TIMED, created_by: "mcp" });
      expect(out).toContain("6:30 PM");
      expect(out).not.toContain("\u202F");
      expect(/[^\x00-\x7F]/.test(out)).toBe(false);
    });

    it("leaves a body the owner typed exactly as written", () => {
      // Their composer already warns them about encoding as they type; quietly
      // rewriting someone's own words is a different decision.
      expect(dispatchBody({ ...ROW, body: TIMED, created_by: "owner" })).toBe(TIMED);
      expect(dispatchBody({ ...ROW, body: TIMED })).toBe(TIMED);
    });

    it("meters, sends, and logs a coworker row on the normalized body", async () => {
      const { supabase, rpc, insert } = makeSupabase({
        claim: {
          data: [{ ...ROW, body: TIMED, created_by: "sms_coworker" }],
          error: null
        }
      });
      const fetchFn = okFetch("msg_norm");

      await processDueScheduledSms(supabase, { ...baseOpts, fetchFn });

      const clean = `${TIMED.replace(/\u202F/g, " ").trim()} Reply STOP to opt out.`;
      // 3 segments, not the 6 the identical-looking text costs as UCS-2, and
      // the meter, the wire, and the log all have to see the same string or
      // the tenant is billed for bytes that were never sent. The STOP line
      // is appended because this number has no earlier opt-out footer.
      expect(rpc).toHaveBeenCalledWith("try_reserve_sms_outbound_slot", {
        p_business_id: "biz-1",
        p_text_units: 3,
        p_destination_e164: "+15551234567"
      });
      const [, init] = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(JSON.parse((init as { body: string }).body).text).toBe(clean);
      expect(insert).toHaveBeenCalledWith(expect.objectContaining({ body: clean }));
    });

    it("does not send a cut-off coworker text", async () => {
      const { supabase, update } = makeSupabase({
        claim: {
          data: [{ ...ROW, body: "Hi Pat, I am", created_by: "sms_coworker" }],
          error: null
        }
      });
      const fetchFn = okFetch();
      const result = await processDueScheduledSms(supabase, { ...baseOpts, fetchFn });
      expect(result.outcomes).toEqual([
        { id: "sched-1", status: "failed", detail: "incomplete_sms:dangling_word" }
      ]);
      expect(fetchFn).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ status: "failed", error: "incomplete_sms:dangling_word" })
      );
    });

    it("appends the footer on a warm-call follow-up that is the first text", async () => {
      const { supabase } = makeSupabase({
        claim: {
          data: [
            {
              ...ROW,
              body: "Hi Doug, Brian from North here, just tried you. Call or text me back anytime.",
              created_by: "warm_call_followup"
            }
          ],
          error: null
        }
      });
      const fetchFn = okFetch("msg_warm");
      await processDueScheduledSms(supabase, { ...baseOpts, fetchFn });
      const [, init] = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(JSON.parse((init as { body: string }).body).text).toBe(
        "Hi Doug, Brian from North here, just tried you. Call or text me back anytime. Reply STOP to opt out."
      );
    });

    it("meters and sends an owner row verbatim, at its real UCS-2 cost", async () => {
      const { supabase, rpc, insert } = makeSupabase({
        claim: { data: [{ ...ROW, body: TIMED, created_by: "owner" }], error: null }
      });
      const fetchFn = okFetch("msg_verbatim");

      await processDueScheduledSms(supabase, { ...baseOpts, fetchFn });

      expect(rpc).toHaveBeenCalledWith("try_reserve_sms_outbound_slot", {
        p_business_id: "biz-1",
        p_text_units: 6,
        p_destination_e164: "+15551234567"
      });
      const [, init] = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(JSON.parse((init as { body: string }).body).text).toBe(TIMED);
      expect(insert).toHaveBeenCalledWith(expect.objectContaining({ body: TIMED }));
    });
  });

  it("dispatches a due row: reserves, sends, logs, marks sent", async () => {
    const { supabase, rpc, insert, update, updateEq } = makeSupabase({});
    const fetchFn = okFetch("msg_42");

    const result = await processDueScheduledSms(supabase, { ...baseOpts, fetchFn });

    expect(result).toEqual({ claimed: 1, outcomes: [{ id: "sched-1", status: "sent" }] });
    expect(rpc).toHaveBeenCalledWith("claim_due_scheduled_sms", {
      p_limit: SCHEDULED_SMS_BATCH_SIZE
    });
    expect(rpc).toHaveBeenCalledWith("try_reserve_sms_outbound_slot", {
      p_business_id: "biz-1",
      p_text_units: 1,
      p_destination_e164: "+15551234567"
    });
    const [url, init] = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("https://api.telnyx.com/v2/messages");
    const body = JSON.parse((init as { body: string }).body);
    expect(body).toEqual({
      to: "+15551234567",
      text: ROW.body,
      messaging_profile_id: "prof_biz",
      from: "+15550001111"
    });
    expect((init as { headers: Record<string, string> }).headers["Idempotency-Key"]).toBe(
      "scheduled_sms-sched-1"
    );
    expect(insert).toHaveBeenCalledWith({
      business_id: "biz-1",
      to_e164: "+15551234567",
      from_e164: "+15550001111",
      body: ROW.body,
      source: "owner_scheduled",
      run_id: null,
      flow_id: null,
      telnyx_message_id: "msg_42",
      channel: "sms",
      scheduled_sms_id: "sched-1"
    });
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ status: "sent", telnyx_message_id: "msg_42", error: null })
    );
    expect(updateEq).toHaveBeenCalledWith("id", "sched-1");
  });

  it("rewrites an unbacked booking claim through the platform route (scheduled_sms path)", async () => {
    const claimRow = {
      ...ROW,
      body: "You're all set, Sabrina! Brett will call you tomorrow, Thursday 12/3, at 12:00 PM Mountain time"
    };
    const { supabase, insert } = makeSupabase({ claim: { data: [claimRow], error: null } });
    const telnyx = okFetch("msg_sched");
    const fetchFn = vi.fn(async (url: unknown, init?: unknown) => {
      if (String(url).includes("/api/internal/availability-confirmation")) {
        const sent = JSON.parse((init as { body: string }).body);
        expect(sent.path).toBe("scheduled_sms");
        expect(sent.customerPhone).toBe("+15551234567");
        return {
          ok: true,
          json: async () => ({
            ok: true,
            data: {
              reply:
                "Thanks, I've passed Thursday, December 3 at 12:00 PM to the team and they'll confirm shortly.",
              rewritten: true,
              reason: "no_upcoming_booking"
            }
          })
        };
      }
      return (telnyx as unknown as (u: unknown, i?: unknown) => Promise<unknown>)(url, init);
    }) as unknown as typeof fetch;

    const result = await processDueScheduledSms(supabase, {
      ...baseOpts,
      fetchFn,
      platformUrl: "https://app.example",
      cronBearer: "secret"
    });

    expect(result).toEqual({ claimed: 1, outcomes: [{ id: "sched-1", status: "sent" }] });
    const [url, init] = (telnyx as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("https://api.telnyx.com/v2/messages");
    const body = JSON.parse((init as { body: string }).body);
    expect(body.text).toContain("Thanks, I've passed");
    expect(body.text).not.toContain("You're all set");
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining("Thanks, I've passed") })
    );
  });

  it("leaves a backed booking claim untouched", async () => {
    const claimRow = {
      ...ROW,
      body: "You're all set, Sabrina! Brett will call you tomorrow, Thursday 12/3, at 12:00 PM Mountain time"
    };
    const { supabase } = makeSupabase({ claim: { data: [claimRow], error: null } });
    const telnyx = okFetch("msg_backed");
    const fetchFn = vi.fn(async (url: unknown, init?: unknown) => {
      if (String(url).includes("/api/internal/availability-confirmation")) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            data: { reply: claimRow.body, rewritten: false, reason: "existing_booking" }
          })
        };
      }
      return (telnyx as unknown as (u: unknown, i?: unknown) => Promise<unknown>)(url, init);
    }) as unknown as typeof fetch;

    const result = await processDueScheduledSms(supabase, {
      ...baseOpts,
      fetchFn,
      platformUrl: "https://app.example",
      cronBearer: "secret"
    });

    expect(result).toEqual({ claimed: 1, outcomes: [{ id: "sched-1", status: "sent" }] });
    const [, init] = (telnyx as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(JSON.parse((init as { body: string }).body).text).toBe(claimRow.body);
  });

  it("sends an asserted booking as scheduled when the platform URL is not configured", async () => {
    const claimRow = {
      ...ROW,
      body: "You're all set, Sabrina! Brett will call you tomorrow, Thursday 12/3, at 12:00 PM Mountain time"
    };
    const { supabase } = makeSupabase({ claim: { data: [claimRow], error: null } });
    const fetchFn = okFetch("msg_noguard");

    const result = await processDueScheduledSms(supabase, { ...baseOpts, fetchFn });

    expect(result).toEqual({ claimed: 1, outcomes: [{ id: "sched-1", status: "sent" }] });
    // The only fetch is the Telnyx send: no route to check against, so
    // the row sends as scheduled.
    expect((fetchFn as ReturnType<typeof vi.fn>).mock.calls.map(([u]) => String(u))).toEqual([
      "https://api.telnyx.com/v2/messages"
    ]);
    const [, init] = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(JSON.parse((init as { body: string }).body).text).toBe(claimRow.body);
  });

  it("checks a plain text against the guard with no fetchFn when the platform URL is configured", async () => {
    // platformUrl and cronBearer are set but no fetchFn is passed: the
    // guard call spreads no fetchFn, and a plain text states no booking
    // so the route is never called. The row still sends through the
    // stubbed global fetch, which only ever sees the Telnyx send.
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(okFetch("msg_nofetch") as unknown as typeof fetch);
    try {
      const { supabase } = makeSupabase({
        claim: { data: [{ ...ROW, body: "Good morning!" }], error: null }
      });
      const result = await processDueScheduledSms(supabase, {
        ...baseOpts,
        platformUrl: "https://app.example",
        cronBearer: "secret"
      });
      expect(result).toEqual({ claimed: 1, outcomes: [{ id: "sched-1", status: "sent" }] });
      expect(fetchSpy.mock.calls.map(([u]) => String(u))).toEqual([
        "https://api.telnyx.com/v2/messages"
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("a held MCP text logs source mcp, not owner_scheduled", async () => {
    // TQYI: a Starter tenant's held MCP text dispatches at 9:00 AM, but the
    // outbound log said "owner_scheduled" ("You · scheduled") while an
    // immediate MCP send logs "mcp_chatgpt" ("ChatGPT"). The dispatch must
    // log the same source family as the immediate path.
    const mcpRow = {
      ...ROW,
      to_e164: "+15550001111",
      body: "Good morning!",
      created_by: "mcp"
    };
    const { supabase, insert } = makeSupabase({
      claim: { data: [mcpRow], error: null },
      business: { data: { tier: "starter" }, error: null }
    });
    const fetchFn = okFetch("msg_mcp");

    const result = await processDueScheduledSms(supabase, { ...baseOpts, fetchFn });

    expect(result).toEqual({ claimed: 1, outcomes: [{ id: "sched-1", status: "sent" }] });
    expect(insert).toHaveBeenCalledWith({
      business_id: "biz-1",
      to_e164: "+15550001111",
      from_e164: "+15550001111",
      body: "Good morning!",
      source: "mcp",
      run_id: null,
      flow_id: null,
      telnyx_message_id: "msg_mcp",
      channel: "sms",
      scheduled_sms_id: "sched-1"
    });
  });

  it("short-circuits a reclaimed row whose send already reached Telnyx", async () => {
    const { supabase, rpc, update } = makeSupabase({
      priorLog: { data: { telnyx_message_id: "msg_prior" }, error: null }
    });
    const fetchFn = okFetch();

    const result = await processDueScheduledSms(supabase, { ...baseOpts, fetchFn });
    expect(result.outcomes[0]).toEqual({ id: "sched-1", status: "sent" });
    // No second metered slot, no second Telnyx call, just re-mark sent.
    expect(rpc).not.toHaveBeenCalledWith("try_reserve_sms_outbound_slot", expect.anything());
    expect(fetchFn).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ status: "sent", telnyx_message_id: "msg_prior" })
    );

    // Prior log without a message id still short-circuits (null id re-marked).
    const noMid = makeSupabase({ priorLog: { data: {}, error: null } });
    const result2 = await processDueScheduledSms(noMid.supabase, { ...baseOpts, fetchFn: okFetch() });
    expect(result2.outcomes[0]).toEqual({ id: "sched-1", status: "sent" });
    expect(noMid.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: "sent", telnyx_message_id: null })
    );
  });

  it("honors a custom batch size and falls back to env messaging config", async () => {
    const { supabase, rpc } = makeSupabase({
      telnyxSettings: { data: null, error: null }
    });
    const fetchFn = okFetch();

    const result = await processDueScheduledSms(supabase, {
      ...baseOpts,
      batchSize: 5,
      fetchFn
    });
    expect(result.outcomes[0]).toEqual({ id: "sched-1", status: "sent" });
    expect(rpc).toHaveBeenCalledWith("claim_due_scheduled_sms", { p_limit: 5 });
    const body = JSON.parse(
      ((fetchFn as ReturnType<typeof vi.fn>).mock.calls[0][1] as { body: string }).body
    );
    expect(body.messaging_profile_id).toBe("prof_env");
    expect(body.from).toBe("+15559990000");
  });

  it("passes businessId through to the claim when scoping to one tenant", async () => {
    const { supabase, rpc } = makeSupabase({});
    const fetchFn = okFetch();

    const result = await processDueScheduledSms(supabase, {
      ...baseOpts,
      businessId: "biz-1",
      fetchFn
    });
    expect(result.outcomes[0]).toEqual({ id: "sched-1", status: "sent" });
    expect(rpc).toHaveBeenCalledWith("claim_due_scheduled_sms", {
      p_limit: SCHEDULED_SMS_BATCH_SIZE,
      p_business_id: "biz-1"
    });
  });

  it("sends RCS-first when the tenant has an approved agent (enterprise-only)", async () => {
    const { supabase } = makeSupabase({
      business: { data: { tier: "enterprise" }, error: null },
      channelSettings: { data: { rcs_agent_id: "agent_1", rcs_enabled: true }, error: null }
    });
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: vi.fn().mockResolvedValue(JSON.stringify({ data: { id: "rcs_9" } }))
    }) as unknown as typeof fetch;

    const result = await processDueScheduledSms(supabase, { ...baseOpts, fetchFn });
    expect(result.outcomes[0]).toEqual({ id: "sched-1", status: "sent" });
    const [url] = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("https://api.telnyx.com/v2/messages/rcs");
  });

  it("omits from and marks sent without a message id on unparseable Telnyx body", async () => {
    const { supabase, insert, update } = makeSupabase({
      telnyxSettings: {
        data: { telnyx_messaging_profile_id: "prof_biz", telnyx_sms_from_e164: "" },
        error: null
      }
    });
    // Force the env fallback from-number to empty too so `from` is omitted.
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: vi.fn().mockResolvedValue("not json")
    }) as unknown as typeof fetch;

    const result = await processDueScheduledSms(supabase, {
      ...baseOpts,
      defaultFromE164: "",
      fetchFn
    });
    expect(result.outcomes[0]).toEqual({ id: "sched-1", status: "sent" });
    const body = JSON.parse(
      ((fetchFn as ReturnType<typeof vi.fn>).mock.calls[0][1] as { body: string }).body
    );
    expect(body.from).toBeUndefined();
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ from_e164: null, telnyx_message_id: null }));
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ telnyx_message_id: null }));
  });

  it("marks sent with a null message id when the Telnyx body has no id", async () => {
    const { supabase, update } = makeSupabase({});
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: vi.fn().mockResolvedValue(JSON.stringify({ data: {} }))
    }) as unknown as typeof fetch;

    const result = await processDueScheduledSms(supabase, { ...baseOpts, fetchFn });
    expect(result.outcomes[0]).toEqual({ id: "sched-1", status: "sent" });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ telnyx_message_id: null }));
  });

  it("tolerates a failed outbound-log insert (send already delivered)", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { supabase } = makeSupabase({
      insertResult: { data: null, error: { message: "log down" } }
    });
    const result = await processDueScheduledSms(supabase, { ...baseOpts, fetchFn: okFetch() });
    expect(result.outcomes[0]).toEqual({ id: "sched-1", status: "sent" });
    expect(errSpy).toHaveBeenCalledWith("scheduled_sms outbound log failed", "sched-1", "log down");
    errSpy.mockRestore();
  });

  it("fails the row when the business lookup errors or tier is not allowed", async () => {
    const lookupFail = makeSupabase({ business: { data: null, error: { message: "boom" } } });
    expect(
      (await processDueScheduledSms(lookupFail.supabase, baseOpts)).outcomes[0]
    ).toEqual({ id: "sched-1", status: "failed", detail: "business_lookup:boom" });
    expect(lookupFail.update).toHaveBeenCalledWith({
      status: "failed",
      error: "business_lookup:boom"
    });

    const starter = makeSupabase({ business: { data: { tier: "starter" }, error: null } });
    expect((await processDueScheduledSms(starter.supabase, baseOpts)).outcomes[0]).toEqual({
      id: "sched-1",
      status: "failed",
      detail: "tier_not_allowed"
    });

    const ghost = makeSupabase({ business: { data: null, error: null } });
    expect((await processDueScheduledSms(ghost.supabase, baseOpts)).outcomes[0]).toEqual({
      id: "sched-1",
      status: "failed",
      detail: "tier_not_allowed"
    });
  });

  it("dispatches a held MCP text on Starter, and still fails other creators there", async () => {
    // The hold is a deferral of a send the owner already asked for, not the
    // Standard queue-for-later perk, so a created_by='mcp' row still goes
    // out on Starter even though the tier gate would stop an owner row.
    const mcp = makeSupabase({
      business: { data: { tier: "starter" }, error: null },
      claim: { data: [{ ...ROW, created_by: "mcp" }], error: null }
    });
    const fetchFn = okFetch("msg_mcp");
    const result = await processDueScheduledSms(mcp.supabase, { ...baseOpts, fetchFn });
    expect(result.outcomes).toEqual([{ id: "sched-1", status: "sent" }]);
    expect(fetchFn).toHaveBeenCalled();

    const coworker = makeSupabase({
      business: { data: { tier: "starter" }, error: null },
      claim: { data: [{ ...ROW, created_by: "sms_coworker" }], error: null }
    });
    expect((await processDueScheduledSms(coworker.supabase, baseOpts)).outcomes[0]).toEqual({
      id: "sched-1",
      status: "failed",
      detail: "tier_not_allowed"
    });
  });

  it("cancels the row for an opted-out recipient and fails on opt-out lookup errors", async () => {
    const optedOut = makeSupabase({
      rpc: (fn) =>
        fn === "sms_is_opted_out" ? { data: true, error: null } : { data: null, error: null }
    });
    expect((await processDueScheduledSms(optedOut.supabase, baseOpts)).outcomes[0]).toEqual({
      id: "sched-1",
      status: "canceled",
      detail: "recipient_opted_out"
    });
    expect(optedOut.update).toHaveBeenCalledWith({
      status: "canceled",
      error: "recipient_opted_out"
    });

    const lookupFail = makeSupabase({
      rpc: (fn) =>
        fn === "sms_is_opted_out"
          ? { data: null, error: { message: "rpc down" } }
          : { data: null, error: null }
    });
    expect((await processDueScheduledSms(lookupFail.supabase, baseOpts)).outcomes[0]).toEqual({
      id: "sched-1",
      status: "failed",
      detail: "opt_out_lookup:rpc down"
    });
  });

  it("cancels a contact who asked not to be contacted, and fails closed when that lookup breaks", async () => {
    const flagged = makeSupabase({
      contacts: { data: [{ do_not_contact: true }], error: null }
    });
    expect((await processDueScheduledSms(flagged.supabase, baseOpts)).outcomes[0]).toEqual({
      id: "sched-1",
      status: "canceled",
      detail: "do_not_contact"
    });
    expect(flagged.update).toHaveBeenCalledWith({
      status: "canceled",
      error: "do_not_contact"
    });

    const lookupFail = makeSupabase({
      contacts: { data: null, error: { message: "db down" } }
    });
    expect((await processDueScheduledSms(lookupFail.supabase, baseOpts)).outcomes[0]).toEqual({
      id: "sched-1",
      status: "failed",
      detail: "do_not_contact_lookup:do_not_contact lookup: db down"
    });

    const threw = makeSupabase({ contactsThrows: "nope" });
    expect((await processDueScheduledSms(threw.supabase, baseOpts)).outcomes[0]).toEqual({
      id: "sched-1",
      status: "failed",
      detail: "do_not_contact_lookup:nope"
    });
  });

  it("cancels a row to a number flagged unreachable after a wrong-person call", async () => {
    const flagged = makeSupabase({
      contacts: { data: [{ phone_unreachable_at: "2026-11-20T00:00:00.000Z" }], error: null }
    });
    expect((await processDueScheduledSms(flagged.supabase, baseOpts)).outcomes[0]).toEqual({
      id: "sched-1",
      status: "canceled",
      detail: "phone_unreachable"
    });
    expect(flagged.update).toHaveBeenCalledWith({
      status: "canceled",
      error: "phone_unreachable"
    });
  });

  it("fails closed when the unreachable lookup breaks", async () => {
    // The contacts mock answers queries in order: the do-not-contact lookup
    // first, then the unreachable lookup. The first entry lets the row past
    // do-not-contact; the second breaks the unreachable lookup.
    const lookupFail = makeSupabase({
      contacts: [
        { data: [], error: null },
        { data: null, error: { message: "db down" } }
      ]
    });
    expect((await processDueScheduledSms(lookupFail.supabase, baseOpts)).outcomes[0]).toEqual({
      id: "sched-1",
      status: "failed",
      detail: "phone_unreachable_lookup:phone_unreachable lookup: db down"
    });

    const threw = makeSupabase({
      contacts: [{ data: [], error: null }, new Error("nope")]
    });
    expect((await processDueScheduledSms(threw.supabase, baseOpts)).outcomes[0]).toEqual({
      id: "sched-1",
      status: "failed",
      detail: "phone_unreachable_lookup:nope"
    });

    // A non-Error throw takes the String(err) side of the catch.
    const threwString = makeSupabase({
      contacts: [{ data: [], error: null }, "boom"]
    });
    expect((await processDueScheduledSms(threwString.supabase, baseOpts)).outcomes[0]).toEqual({
      id: "sched-1",
      status: "failed",
      detail: "phone_unreachable_lookup:boom"
    });
  });

  it("fails the row when messaging is not configured", async () => {
    const noKey = makeSupabase({});
    expect(
      (await processDueScheduledSms(noKey.supabase, { ...baseOpts, telnyxApiKey: "" }))
        .outcomes[0]
    ).toEqual({ id: "sched-1", status: "failed", detail: "no_messaging" });

    const noProfile = makeSupabase({ telnyxSettings: { data: null, error: null } });
    expect(
      (
        await processDueScheduledSms(noProfile.supabase, {
          ...baseOpts,
          defaultMessagingProfileId: ""
        })
      ).outcomes[0]
    ).toEqual({ id: "sched-1", status: "failed", detail: "no_messaging" });
  });

  it("fails on reserve errors and on the SMS cap (alerting once when configured)", async () => {
    const reserveErr = makeSupabase({
      rpc: (fn) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_reserve_sms_outbound_slot") {
          return { data: null, error: { message: "rpc down" } };
        }
        return { data: null, error: null };
      }
    });
    expect((await processDueScheduledSms(reserveErr.supabase, baseOpts)).outcomes[0]).toEqual({
      id: "sched-1",
      status: "failed",
      detail: "sms_reserve:rpc down"
    });

    // Cap hit with notify config: the once-per-period alert posts through the
    // notifications function.
    const alertCalls: Array<[string, Record<string, unknown>]> = [];
    const capped = makeSupabase({
      rpc: (fn, args) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_reserve_sms_outbound_slot") {
          return { data: { ok: false, reason: "monthly_sms_limit" }, error: null };
        }
        if (fn === "mark_usage_cap_alert") {
          alertCalls.push([fn, args]);
          return { data: true, error: null };
        }
        return { data: null, error: null };
      }
    });
    const fetchFn = vi.fn().mockResolvedValue({ ok: true, status: 200 }) as unknown as typeof fetch;
    expect(
      (
        await processDueScheduledSms(capped.supabase, {
          ...baseOpts,
          notifyUrl: "https://x.supabase.co/functions/v1/notifications",
          notifyBearer: "cron-secret",
          fetchFn
        })
      ).outcomes[0]
    ).toEqual({ id: "sched-1", status: "failed", detail: "sms_cap:monthly_sms_limit" });
    expect(alertCalls).toHaveLength(1);
    expect((fetchFn as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(
      "https://x.supabase.co/functions/v1/notifications"
    );

    // Cap hit WITHOUT notify config: no alert attempted.
    const cappedSilent = makeSupabase({
      rpc: (fn) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_reserve_sms_outbound_slot") {
          return { data: null, error: null };
        }
        return { data: null, error: null };
      }
    });
    expect(
      (await processDueScheduledSms(cappedSilent.supabase, baseOpts)).outcomes[0]
    ).toEqual({ id: "sched-1", status: "failed", detail: "sms_cap:monthly_sms_limit" });

    // Cap hit with notify config but no injected fetch: the alert posts via
    // the global fetch.
    const cappedGlobal = makeSupabase({
      rpc: (fn) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_reserve_sms_outbound_slot") {
          return { data: { ok: false, reason: "monthly_sms_limit" }, error: null };
        }
        if (fn === "mark_usage_cap_alert") return { data: true, error: null };
        return { data: null, error: null };
      }
    });
    const globalFetch = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200 }) as unknown as typeof fetch;
    vi.stubGlobal("fetch", globalFetch);
    try {
      expect(
        (
          await processDueScheduledSms(cappedGlobal.supabase, {
            ...baseOpts,
            notifyUrl: "https://x.supabase.co/functions/v1/notifications",
            notifyBearer: "cron-secret"
          })
        ).outcomes[0]
      ).toEqual({ id: "sched-1", status: "failed", detail: "sms_cap:monthly_sms_limit" });
      expect(globalFetch).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }

    // Cap hit, but auto-reload grants a pack and the retry reserve succeeds:
    // the text goes out and the owner is not told texting is paused.
    let reserves = 0;
    const recovered = makeSupabase({
      rpc: (fn) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_reserve_sms_outbound_slot") {
          reserves += 1;
          if (reserves === 1) {
            return { data: { ok: false, reason: "monthly_sms_limit" }, error: null };
          }
          return { data: { ok: true, source: "bonus" }, error: null };
        }
        if (fn === "mark_usage_cap_alert") return { data: true, error: null };
        return { data: null, error: null };
      }
    });
    const recoverFetch = vi.fn(async (url: string) => {
      if (String(url).includes("usage-pack-auto-reload-now")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: { outcome: "granted" } })
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: { id: "msg_recovered" } })
      };
    }) as unknown as typeof fetch;
    expect(
      (
        await processDueScheduledSms(recovered.supabase, {
          ...baseOpts,
          notifyUrl: "https://x.supabase.co/functions/v1/notifications",
          notifyBearer: "cron-secret",
          platformUrl: "https://app.example",
          cronBearer: "cron-secret",
          fetchFn: recoverFetch
        })
      ).outcomes[0]
    ).toEqual({ id: "sched-1", status: "sent" });
    expect(recovered.rpc).not.toHaveBeenCalledWith("mark_usage_cap_alert", expect.anything());

    // Non-cap refusal reason: failed but no alert.
    const throttled = makeSupabase({
      rpc: (fn) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_reserve_sms_outbound_slot") {
          return { data: { ok: false, reason: "throttled" }, error: null };
        }
        return { data: null, error: null };
      }
    });
    expect(
      (
        await processDueScheduledSms(throttled.supabase, {
          ...baseOpts,
          notifyUrl: "https://x.supabase.co/functions/v1/notifications",
          notifyBearer: "cron-secret",
          fetchFn: okFetch()
        })
      ).outcomes[0]
    ).toEqual({ id: "sched-1", status: "failed", detail: "sms_cap:throttled" });
  });

  it("releases the metered slot (refunding bonus) when Telnyx rejects the send", async () => {
    const releaseCalls: Array<Record<string, unknown>> = [];
    const { supabase } = makeSupabase({
      rpc: (fn, args) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_reserve_sms_outbound_slot") {
          return { data: { ok: true, source: "bonus" }, error: null };
        }
        if (fn === "release_sms_outbound_slot") {
          releaseCalls.push(args);
          return { data: null, error: null };
        }
        return { data: null, error: null };
      }
    });
    const fetchFn = vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      text: vi.fn().mockResolvedValue("nope")
    }) as unknown as typeof fetch;

    expect(
      (await processDueScheduledSms(supabase, { ...baseOpts, fetchFn })).outcomes[0]
    ).toEqual({ id: "sched-1", status: "failed", detail: "telnyx_422" });
    expect(releaseCalls).toEqual([{ p_business_id: "biz-1", p_refund_bonus: true, p_text_units: 1 }]);

    const charged: Array<Record<string, unknown>> = [];
    const { supabase: chargedDb } = makeSupabase({
      rpc: (fn, args) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_reserve_sms_outbound_slot") {
          return { data: { ok: true, source: "plan", charge_id: "chg-sched" }, error: null };
        }
        if (fn === "release_sms_outbound_slot") {
          charged.push(args);
          return { data: null, error: null };
        }
        return { data: null, error: null };
      }
    });
    expect(
      (await processDueScheduledSms(chargedDb, { ...baseOpts, fetchFn })).outcomes[0]
    ).toEqual({ id: "sched-1", status: "failed", detail: "telnyx_422" });
    expect(charged).toEqual([
      {
        p_business_id: "biz-1",
        p_refund_bonus: false,
        p_text_units: 1,
        p_charge_id: "chg-sched"
      }
    ]);
  });

  it("refunds the reserve charge id when Telnyx rejects a scheduled send", async () => {
    const releaseCalls: Array<Record<string, unknown>> = [];
    const { supabase } = makeSupabase({
      rpc: (fn, args) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_reserve_sms_outbound_slot") {
          return { data: { ok: true, source: "split", charge_id: "ch-sched" }, error: null };
        }
        if (fn === "release_sms_outbound_slot") {
          releaseCalls.push(args);
          return { data: null, error: null };
        }
        return { data: null, error: null };
      }
    });
    const fetchFn = vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      text: vi.fn().mockResolvedValue("nope")
    }) as unknown as typeof fetch;

    expect(
      (await processDueScheduledSms(supabase, { ...baseOpts, fetchFn })).outcomes[0]
    ).toEqual({ id: "sched-1", status: "failed", detail: "telnyx_422" });
    expect(releaseCalls).toEqual([
      {
        p_business_id: "biz-1",
        p_refund_bonus: true,
        p_text_units: 1,
        p_charge_id: "ch-sched"
      }
    ]);
  });

  it("releases the slot when fetch itself throws and logs release failures", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const releaseCalls: Array<Record<string, unknown>> = [];
    const { supabase } = makeSupabase({
      rpc: (fn, args) => {
        if (fn === "sms_is_opted_out") return { data: false, error: null };
        if (fn === "try_reserve_sms_outbound_slot") {
          return { data: { ok: true, source: "included" }, error: null };
        }
        if (fn === "release_sms_outbound_slot") {
          releaseCalls.push(args);
          return { data: null, error: { message: "release down" } };
        }
        return { data: null, error: null };
      }
    });
    const fetchFn = vi.fn().mockRejectedValue(new Error("network down")) as unknown as typeof fetch;

    expect(
      (await processDueScheduledSms(supabase, { ...baseOpts, fetchFn })).outcomes[0]
    ).toEqual({ id: "sched-1", status: "failed", detail: "network down" });
    expect(releaseCalls).toEqual([{ p_business_id: "biz-1", p_refund_bonus: false, p_text_units: 1 }]);
    expect(errSpy).toHaveBeenCalledWith("release_sms_outbound_slot", "sched-1", "release down");
    errSpy.mockRestore();
  });

  it("stringifies non-Error send throws", async () => {
    const { supabase } = makeSupabase({});
    const fetchFn = vi.fn().mockRejectedValue("socket reset") as unknown as typeof fetch;
    expect(
      (await processDueScheduledSms(supabase, { ...baseOpts, fetchFn })).outcomes[0]
    ).toEqual({ id: "sched-1", status: "failed", detail: "socket reset" });
  });

  it("uses the global fetch when no fetchFn is injected", async () => {
    const { supabase } = makeSupabase({});
    const globalFetch = okFetch("msg_global");
    vi.stubGlobal("fetch", globalFetch);
    try {
      const result = await processDueScheduledSms(supabase, baseOpts);
      expect(result.outcomes[0]).toEqual({ id: "sched-1", status: "sent" });
      expect(globalFetch).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("catches unexpected per-row throws (incl. non-Error) without wedging the batch", async () => {
    const rows = [ROW, { ...ROW, id: "sched-2" }];
    const updateEq = vi.fn().mockResolvedValue({ data: null, error: null });
    let call = 0;
    const supabase = {
      from: vi.fn((table: string) => {
        if (table === "scheduled_sms") {
          return { update: vi.fn().mockReturnValue({ eq: updateEq }) };
        }
        call += 1;
        if (call === 1) throw new Error("boom");
        throw "string boom";
      }),
      rpc: vi.fn(async (fn: string) =>
        fn === "claim_due_scheduled_sms" ? { data: rows, error: null } : { data: null, error: null }
      )
    } as unknown as ScheduledSmsSupabase;

    const result = await processDueScheduledSms(supabase, baseOpts);
    expect(result.outcomes).toEqual([
      { id: "sched-1", status: "failed", detail: "boom" },
      { id: "sched-2", status: "failed", detail: "string boom" }
    ]);
  });

  it("logs but survives mark failures (error result and thrown)", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const markErr = makeSupabase({
      updateResult: { data: null, error: { message: "mark down" } }
    });
    expect(
      (await processDueScheduledSms(markErr.supabase, { ...baseOpts, fetchFn: okFetch() }))
        .outcomes[0]
    ).toEqual({ id: "sched-1", status: "sent" });
    expect(errSpy).toHaveBeenCalledWith("scheduled_sms mark failed", "sched-1", "mark down");

    const markThrow = makeSupabase({ updateThrows: new Error("update exploded") });
    expect(
      (await processDueScheduledSms(markThrow.supabase, { ...baseOpts, fetchFn: okFetch() }))
        .outcomes[0]
    ).toEqual({ id: "sched-1", status: "sent" });
    expect(errSpy).toHaveBeenCalledWith("scheduled_sms mark threw", "sched-1", "update exploded");

    const markThrowString = makeSupabase({ updateThrows: "mark string boom" });
    expect(
      (await processDueScheduledSms(markThrowString.supabase, { ...baseOpts, fetchFn: okFetch() }))
        .outcomes[0]
    ).toEqual({ id: "sched-1", status: "sent" });
    expect(errSpy).toHaveBeenCalledWith("scheduled_sms mark threw", "sched-1", "mark string boom");

    errSpy.mockRestore();
  });
});
