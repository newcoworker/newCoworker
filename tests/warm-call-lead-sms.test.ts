import { describe, expect, it, vi } from "vitest";
import {
  loadWarmCallOwnerIdentity,
  sendWarmCallLeadFollowUp,
  type WarmLeadFollowUpArgs
} from "../supabase/functions/_shared/warm_call_lead_sms";

type Result = { data: unknown; error: { message: string } | null };
type Spec = Result | "throw";

const QUIET = {
  steps: [
    {
      type: "send_sms",
      when: { var: "warm_call_outcome_continue", equals: "yes" },
      quietHours: { timezone: "America/Phoenix", noSendAfter: "20:00", resumeAt: "08:00" }
    }
  ]
};

function okFetch(body = '{"data":{"id":"msg_1"}}'): typeof fetch {
  return (async () =>
    ({
      ok: true,
      status: 200,
      text: async () => body
    }) as Response) as unknown as typeof fetch;
}

function harness(over: {
  tables?: Record<string, Spec>;
  rpc?: Record<string, Spec>;
  insert?: Record<string, Spec>;
} = {}) {
  const inserts: Array<{ table: string; values: Record<string, unknown> }> = [];
  const rpcs: string[] = [];
  const rpcCalls: Array<{ name: string; args: unknown }> = [];
  const tables: Record<string, Spec> = {
    business_telnyx_settings: {
      data: { telnyx_messaging_profile_id: "prof", telnyx_sms_from_e164: "+15550001111" },
      error: null
    },
    businesses: {
      data: { name: "North", owner_name: "Harbor Realty Team", tier: "standard" },
      error: null
    },
    ai_flow_team_members: { data: { name: "Brian" }, error: null },
    ai_flow_runs: { data: { flow_id: "flow-1" }, error: null },
    ai_flows: { data: { definition: { steps: [] } }, error: null },
    contacts: { data: [], error: null },
    ...over.tables
  };
  const rpcMap: Record<string, Spec> = {
    voice_claim_warm_lead_followup: { data: true, error: null },
    voice_release_warm_lead_followup: { data: null, error: null },
    sms_is_opted_out: { data: false, error: null },
    try_reserve_sms_outbound_slot: { data: { ok: true, source: "plan" }, error: null },
    release_sms_outbound_slot: { data: null, error: null },
    ...over.rpc
  };
  const read = (spec: Spec | undefined): Result => {
    if (spec === "throw") throw new Error("down");
    return spec ?? { data: null, error: null };
  };
  const db = {
    from(table: string) {
      const spec = tables[table];
      const api = {
        select() {
          return api;
        },
        eq() {
          return api;
        },
        or() {
          return api;
        },
        in() {
          return Promise.resolve({ data: null, error: null });
        },
        limit() {
          // Do-not-contact awaits limit(). The roster lookup awaits
          // limit().maybeSingle(). Work starts only on the path that is
          // awaited, so a throw is not an unhandled rejection.
          const run = () => Promise.resolve().then(() => read(spec));
          return {
            then(onFulfilled: (value: Result) => unknown, onRejected?: (reason: unknown) => unknown) {
              return run().then(onFulfilled, onRejected);
            },
            maybeSingle: () => run()
          };
        },
        maybeSingle() {
          return Promise.resolve().then(() => read(spec));
        },
        insert(values: Record<string, unknown>) {
          inserts.push({ table, values });
          const ins = over.insert?.[table];
          const settle = () => {
            if (ins === "throw") throw new Error("insert down");
            return ins ?? { data: { id: "log-1" }, error: null };
          };
          // Await insert() (quiet-hours queue) or insert().select().single()
          // (the log). Only the path the caller awaits may reject.
          return {
            then(onFulfilled: (value: Result) => unknown, onRejected?: (reason: unknown) => unknown) {
              return Promise.resolve().then(settle).then(onFulfilled, onRejected);
            },
            select: () => ({ single: () => Promise.resolve().then(settle) })
          };
        },
        update() {
          return { in: () => Promise.resolve({ data: null, error: null }) };
        },
        delete() {
          return { in: () => Promise.resolve({ data: null, error: null }) };
        }
      };
      return api;
    },
    rpc(name: string, args?: unknown) {
      rpcs.push(name);
      rpcCalls.push({ name, args });
      const spec = rpcMap[name];
      if (spec === "throw") return Promise.reject(new Error(`${name} down`));
      return Promise.resolve(spec ?? { data: null, error: null });
    }
  };
  return { db, inserts, rpcs, rpcCalls };
}

function args(over: Partial<WarmLeadFollowUpArgs> = {}): WarmLeadFollowUpArgs {
  return {
    businessId: "biz-1",
    callControlId: "leg-owner",
    runId: "run-1",
    leadE164: "+15551212000",
    leadFirst: "Doug",
    ownerE164: "+15557676000",
    storedOwnerFirst: "New",
    fallbackBusinessName: "North",
    summary: null,
    apiKey: "key",
    nowMs: Date.parse("2026-01-15T18:00:00.000Z"),
    fetchImpl: okFetch(),
    ...over
  };
}

describe("sendWarmCallLeadFollowUp", () => {
  it("skips before any claim when the request cannot be sent", async () => {
    const blank = harness();
    expect(await sendWarmCallLeadFollowUp(blank.db, args({ businessId: "  " }))).toEqual({
      status: "skipped",
      reason: "no_business"
    });
    expect(await sendWarmCallLeadFollowUp(blank.db, args({ callControlId: " " }))).toEqual({
      status: "skipped",
      reason: "no_leg"
    });
    expect(await sendWarmCallLeadFollowUp(blank.db, args({ leadE164: "doug" }))).toEqual({
      status: "skipped",
      reason: "no_lead"
    });
    expect(await sendWarmCallLeadFollowUp(blank.db, args({ apiKey: " " }))).toEqual({
      status: "skipped",
      reason: "no_api_key"
    });
    expect(blank.rpcs).toEqual([]);
  });

  it("skips when messaging is missing or would text our own number", async () => {
    const thrown = harness({ tables: { business_telnyx_settings: "throw" } });
    expect((await sendWarmCallLeadFollowUp(thrown.db, args())).reason).toBe("settings_error");
    const erred = harness({
      tables: { business_telnyx_settings: { data: null, error: { message: "no" } } }
    });
    expect((await sendWarmCallLeadFollowUp(erred.db, args())).reason).toBe("no_messaging");
    const missing = harness({
      tables: { business_telnyx_settings: { data: null, error: null } }
    });
    expect((await sendWarmCallLeadFollowUp(missing.db, args())).reason).toBe("no_messaging");
    const weird = harness({
      tables: { business_telnyx_settings: { data: 4, error: null } }
    });
    expect((await sendWarmCallLeadFollowUp(weird.db, args())).reason).toBe("no_messaging");
    const nullFields = harness({
      tables: {
        business_telnyx_settings: {
          data: { telnyx_messaging_profile_id: null, telnyx_sms_from_e164: null },
          error: null
        }
      }
    });
    expect((await sendWarmCallLeadFollowUp(nullFields.db, args())).reason).toBe("no_messaging");
    const noProfile = harness({
      tables: {
        business_telnyx_settings: {
          data: { telnyx_messaging_profile_id: "  ", telnyx_sms_from_e164: "+15550001111" },
          error: null
        }
      }
    });
    expect((await sendWarmCallLeadFollowUp(noProfile.db, args())).reason).toBe("no_messaging");
    const self = harness({
      tables: {
        business_telnyx_settings: {
          data: { telnyx_messaging_profile_id: "prof", telnyx_sms_from_e164: "+15551212000" },
          error: null
        }
      }
    });
    expect((await sendWarmCallLeadFollowUp(self.db, args())).reason).toBe("self_number");
    expect(self.rpcs).not.toContain("voice_claim_warm_lead_followup");
  });

  it("does not send when the claim fails or was already taken", async () => {
    const threw = harness({ rpc: { voice_claim_warm_lead_followup: "throw" } });
    expect((await sendWarmCallLeadFollowUp(threw.db, args())).reason).toBe("claim_failed");
    const erred = harness({
      rpc: { voice_claim_warm_lead_followup: { data: null, error: { message: "claim" } } }
    });
    expect((await sendWarmCallLeadFollowUp(erred.db, args())).reason).toBe("claim_failed");
    const taken = harness({
      rpc: { voice_claim_warm_lead_followup: { data: false, error: null } }
    });
    expect((await sendWarmCallLeadFollowUp(taken.db, args())).reason).toBe("already_claimed");
  });

  it("keeps the claim when the lead opted out or is do-not-contact", async () => {
    const opted = harness({ rpc: { sms_is_opted_out: { data: true, error: null } } });
    expect((await sendWarmCallLeadFollowUp(opted.db, args())).reason).toBe("opt_out");
    expect(opted.rpcs).not.toContain("voice_release_warm_lead_followup");
    const flagged = harness({
      tables: { contacts: { data: [{ do_not_contact: true }], error: null } }
    });
    expect((await sendWarmCallLeadFollowUp(flagged.db, args())).reason).toBe("do_not_contact");
    expect(flagged.rpcs).not.toContain("voice_release_warm_lead_followup");
  });

  it("keeps the claim when the lead is tag-only do-not-contact", async () => {
    const tagged = harness({
      tables: {
        contacts: {
          data: [{ do_not_contact: false, tags: ["Opted out", "Do Not Contact"] }],
          error: null
        }
      }
    });
    expect((await sendWarmCallLeadFollowUp(tagged.db, args())).reason).toBe("do_not_contact");
    expect(tagged.rpcs).not.toContain("voice_release_warm_lead_followup");
  });

  it("releases the claim when an opt-out or do-not-contact lookup fails", async () => {
    const optThrow = harness({ rpc: { sms_is_opted_out: "throw" } });
    expect((await sendWarmCallLeadFollowUp(optThrow.db, args())).reason).toBe("opt_out_lookup_failed");
    expect(optThrow.rpcs).toContain("voice_release_warm_lead_followup");
    const optReleaseErr = harness({
      rpc: {
        sms_is_opted_out: "throw",
        voice_release_warm_lead_followup: { data: null, error: { message: "rel" } }
      }
    });
    expect((await sendWarmCallLeadFollowUp(optReleaseErr.db, args())).reason).toBe(
      "opt_out_lookup_failed"
    );
    const optReleaseThrow = harness({
      rpc: { sms_is_opted_out: "throw", voice_release_warm_lead_followup: "throw" }
    });
    expect((await sendWarmCallLeadFollowUp(optReleaseThrow.db, args())).reason).toBe(
      "opt_out_lookup_failed"
    );
    const dnc = harness({
      tables: { contacts: { data: null, error: { message: "contacts" } } }
    });
    expect((await sendWarmCallLeadFollowUp(dnc.db, args())).reason).toBe(
      "do_not_contact_lookup_failed"
    );
  });

  it("sends a logged generic note from the roster name, with no link", async () => {
    const { db, inserts } = harness();
    const fetchImpl = vi.fn(okFetch());
    const result = await sendWarmCallLeadFollowUp(db, args({ fetchImpl: fetchImpl as unknown as typeof fetch }));
    expect(result).toEqual({ status: "sent" });
    const body = JSON.parse((fetchImpl.mock.calls[0][1] as RequestInit).body as string).text as string;
    expect(body).toContain("Hi Doug, Brian from North here, just tried you.");
    expect(body).toContain("Reply STOP to opt out.");
    expect(body).not.toContain("http");
    const log = inserts.find((row) => row.table === "sms_outbound_log")!.values;
    expect(log).toMatchObject({
      source: "ai_flow",
      run_id: "run-1",
      flow_id: "flow-1",
      telnyx_message_id: "msg_1",
      channel: "sms",
      from_e164: "+15550001111"
    });
  });

  it("does not repeat the footer, and does not send Camalott's cut-off rewrite", async () => {
    const { db } = harness({
      tables: {
        sms_outbound_log: {
          data: [{ body: "Hi Camalott, this is Brian from North. Reply STOP to opt out." }],
          error: null
        }
      }
    });
    const fetchImpl = vi.fn(okFetch());
    const result = await sendWarmCallLeadFollowUp(
      db,
      args({
        leadFirst: "Camalott",
        fetchImpl: fetchImpl as unknown as typeof fetch,
        summary:
          "The call went to a voicemail system indicating the number was not available, and no business was discussed.",
        rewrite: async () => "Hi Camalott, I tried reaching you earlier, but my call went"
      })
    );
    expect(result).toEqual({ status: "sent" });
    const body = JSON.parse((fetchImpl.mock.calls[0][1] as RequestInit).body as string).text as string;
    expect(body).toContain("just tried you");
    expect(body).not.toContain("my call went");
    expect(body).not.toContain("Reply STOP");
    expect(body).not.toContain("http");
  });

  it("sends from the profile or a stored name when the roster does not", async () => {
    const profile = harness({
      tables: {
        ai_flow_team_members: { data: null, error: null },
        businesses: { data: { name: "North", owner_name: "Amy Laidlaw", tier: "standard" }, error: null }
      }
    });
    const fetchImpl = vi.fn(okFetch());
    await sendWarmCallLeadFollowUp(profile.db, args({ fetchImpl: fetchImpl as unknown as typeof fetch, storedOwnerFirst: "New" }));
    const body = JSON.parse((fetchImpl.mock.calls[0][1] as RequestInit).body as string).text as string;
    expect(body).toContain("Amy from North");
    const stored = harness({
      tables: {
        ai_flow_team_members: { data: { name: null }, error: null },
        businesses: { data: { name: null, owner_name: null, tier: "standard" }, error: null }
      }
    });
    const fetchStored = vi.fn(okFetch());
    await sendWarmCallLeadFollowUp(
      stored.db,
      args({
        fetchImpl: fetchStored as unknown as typeof fetch,
        storedOwnerFirst: "Brian",
        fallbackBusinessName: "North"
      })
    );
    const storedBody = JSON.parse((fetchStored.mock.calls[0][1] as RequestInit).body as string).text as string;
    expect(storedBody).toContain("Brian from North");
    await sendWarmCallLeadFollowUp(stored.db, args({ ownerE164: "  ", storedOwnerFirst: "Brian" }));
  });

  it("falls back when the name lookups fail", async () => {
    const threw = harness({
      tables: { businesses: "throw", ai_flow_team_members: "throw" }
    });
    const fetchImpl = vi.fn(okFetch("not-json"));
    await sendWarmCallLeadFollowUp(
      threw.db,
      args({ fetchImpl: fetchImpl as unknown as typeof fetch, storedOwnerFirst: "Brian" })
    );
    const body = JSON.parse(String((fetchImpl.mock.calls[0][1] as RequestInit).body)).text as string;
    expect(body).toContain("Brian from North");
    const badBiz = harness({
      tables: {
        businesses: { data: 1, error: null },
        ai_flow_team_members: { data: null, error: { message: "roster" } }
      }
    });
    await sendWarmCallLeadFollowUp(badBiz.db, args({ storedOwnerFirst: "Brian" }));
    const noBiz = harness({
      tables: {
        businesses: { data: null, error: { message: "biz" } },
        ai_flow_team_members: { data: 2, error: null }
      }
    });
    await sendWarmCallLeadFollowUp(noBiz.db, args({ storedOwnerFirst: "Brian" }));
  });

  it("rewrites a real summary and falls back when the rewrite is unusable", async () => {
    const good = harness();
    const fetchImpl = vi.fn(okFetch());
    const rewrite = vi.fn(async () => "Hi Doug, I just left you a note about the marketing coworker. Call or text me back anytime!");
    await sendWarmCallLeadFollowUp(
      good.db,
      args({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        summary:
          "Brian called Doug about using an AI coworker for marketing and explained the offer.",
        rewrite
      })
    );
    const body = JSON.parse(String((fetchImpl.mock.calls[0][1] as RequestInit).body)).text as string;
    expect(body).toContain("I just left you a note");
    expect(rewrite).toHaveBeenCalled();
    const rejected = harness();
    const fetchRejected = vi.fn(okFetch());
    await sendWarmCallLeadFollowUp(
      rejected.db,
      args({
        fetchImpl: fetchRejected as unknown as typeof fetch,
        summary: "Brian explained the product and asked Doug to call.",
        rewrite: async () => "Brian explained it and asked him to call."
      })
    );
    const rejectedBody = JSON.parse(String((fetchRejected.mock.calls[0][1] as RequestInit).body)).text as string;
    expect(rejectedBody).toContain("just tried you");
    const boom = harness();
    const fetchBoom = vi.fn(okFetch('{"data":{}}'));
    await sendWarmCallLeadFollowUp(
      boom.db,
      args({
        fetchImpl: fetchBoom as unknown as typeof fetch,
        summary: "Brian explained the product.",
        rewrite: async () => {
          throw new Error("model down");
        }
      })
    );
    const boomBody = JSON.parse(String((fetchBoom.mock.calls[0][1] as RequestInit).body)).text as string;
    expect(boomBody).toContain("just tried you");
    const noRewrite = harness();
    const fetchPlain = vi.fn(okFetch());
    await sendWarmCallLeadFollowUp(
      noRewrite.db,
      args({
        fetchImpl: fetchPlain as unknown as typeof fetch,
        summary: "reached voicemail, nothing discussed",
        rewrite: async () => "should not run"
      })
    );
    expect(JSON.parse(String((fetchPlain.mock.calls[0][1] as RequestInit).body)).text).toContain(
      "just tried you"
    );
  });

  it("queues inside quiet hours and releases the claim if the queue fails", async () => {
    const inside = Date.parse("2026-01-15T04:00:00.000Z");
    const queued = harness({
      tables: { ai_flows: { data: { definition: QUIET }, error: null } }
    });
    const fetchImpl = vi.fn(okFetch());
    const result = await sendWarmCallLeadFollowUp(
      queued.db,
      args({ nowMs: inside, fetchImpl: fetchImpl as unknown as typeof fetch })
    );
    expect(result).toEqual({ status: "queued", reason: "quiet_hours" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(queued.inserts[0].values.created_by).toBe("warm_call_followup");
    expect(String(queued.inserts[0].values.body)).toContain("Reply STOP to opt out.");
    const failed = harness({
      tables: { ai_flows: { data: { definition: QUIET }, error: null } },
      insert: { scheduled_sms: { data: null, error: { message: "queue" } } }
    });
    expect(
      (await sendWarmCallLeadFollowUp(failed.db, args({ nowMs: inside }))).reason
    ).toBe("queue_failed");
    expect(failed.rpcs).toContain("voice_release_warm_lead_followup");
    const threw = harness({
      tables: { ai_flows: { data: { definition: QUIET }, error: null } },
      insert: { scheduled_sms: "throw" }
    });
    expect((await sendWarmCallLeadFollowUp(threw.db, args({ nowMs: inside }))).reason).toBe(
      "queue_failed"
    );
  });

  it("sends now when quiet hours cannot be read", async () => {
    const cases: Record<string, Spec>[] = [
      { ai_flow_runs: { data: null, error: { message: "run" } } },
      { ai_flow_runs: { data: null, error: null } },
      { ai_flow_runs: { data: 4, error: null } },
      { ai_flow_runs: { data: {}, error: null } },
      { ai_flow_runs: { data: { flow_id: null }, error: null } },
      { ai_flow_runs: { data: { flow_id: "  " }, error: null } },
      { ai_flows: { data: null, error: { message: "flow" } } },
      { ai_flows: { data: 4, error: null } },
      { ai_flows: { data: { definition: { steps: [{ type: "notify_owner" }] } }, error: null } },
      { ai_flow_runs: "throw" }
    ];
    for (const tables of cases) {
      const { db } = harness({ tables });
      expect((await sendWarmCallLeadFollowUp(db, args())).status).toBe("sent");
    }
    const blankRun = harness();
    const sent = await sendWarmCallLeadFollowUp(blankRun.db, args({ runId: "  ", nowMs: undefined }));
    expect(sent.status).toBe("sent");
    expect(blankRun.inserts.find((row) => row.table === "sms_outbound_log")!.values.run_id).toBeNull();
    expect(blankRun.inserts.find((row) => row.table === "sms_outbound_log")!.values.flow_id).toBeNull();
  });

  it("keeps the claim when the cap refuses, and releases it when the reserve fails", async () => {
    const cap = harness({
      rpc: { try_reserve_sms_outbound_slot: { data: { ok: false }, error: null } }
    });
    expect((await sendWarmCallLeadFollowUp(cap.db, args())).reason).toBe("sms_cap:monthly_sms_limit");
    expect(cap.rpcs).not.toContain("voice_release_warm_lead_followup");
    const named = harness({
      rpc: {
        try_reserve_sms_outbound_slot: { data: { ok: false, reason: "paused" }, error: null }
      }
    });
    expect((await sendWarmCallLeadFollowUp(named.db, args())).reason).toBe("sms_cap:paused");
    const erred = harness({
      rpc: { try_reserve_sms_outbound_slot: { data: null, error: { message: "cap" } } }
    });
    expect((await sendWarmCallLeadFollowUp(erred.db, args())).reason).toBe("sms_reserve_failed");
    const threw = harness({ rpc: { try_reserve_sms_outbound_slot: "throw" } });
    expect((await sendWarmCallLeadFollowUp(threw.db, args())).reason).toBe("sms_reserve_failed");
  });

  it("releases the slot and the claim when Telnyx rejects or throws", async () => {
    const rejected = harness({
      rpc: { try_reserve_sms_outbound_slot: { data: { ok: true, source: "bonus" }, error: null } }
    });
    const fetchImpl = (async () =>
      ({ ok: false, status: 400, text: async () => "no" }) as Response) as unknown as typeof fetch;
    expect(
      (await sendWarmCallLeadFollowUp(rejected.db, args({ fetchImpl }))).reason
    ).toBe("telnyx_400");
    expect(rejected.rpcs).toContain("release_sms_outbound_slot");
    expect(rejected.rpcs).toContain("voice_release_warm_lead_followup");
    const charged = harness({
      rpc: {
        try_reserve_sms_outbound_slot: {
          data: { ok: true, source: "plan", charge_id: "chg-warm" },
          error: null
        }
      }
    });
    expect(
      (await sendWarmCallLeadFollowUp(charged.db, args({ fetchImpl }))).reason
    ).toBe("telnyx_400");
    expect(charged.rpcCalls).toContainEqual({
      name: "release_sms_outbound_slot",
      args: {
        p_business_id: "biz-1",
        p_refund_bonus: false,
        p_text_units: expect.any(Number),
        p_charge_id: "chg-warm"
      }
    });
    const boom = harness({
      rpc: {
        try_reserve_sms_outbound_slot: { data: { ok: true, source: "plan" }, error: null },
        release_sms_outbound_slot: "throw",
        voice_release_warm_lead_followup: { data: null, error: { message: "rel" } }
      }
    });
    const throwingFetch = (async () => {
      throw new Error("network");
    }) as unknown as typeof fetch;
    expect((await sendWarmCallLeadFollowUp(boom.db, args({ fetchImpl: throwingFetch }))).reason).toBe(
      "telnyx_error"
    );
    const slotErr = harness({
      rpc: { release_sms_outbound_slot: { data: null, error: { message: "slot" } } }
    });
    await sendWarmCallLeadFollowUp(slotErr.db, args({ fetchImpl }));
  });

  it("still reports sent when the history row fails", async () => {
    const erred = harness({
      insert: { sms_outbound_log: { data: null, error: { message: "log" } } }
    });
    expect((await sendWarmCallLeadFollowUp(erred.db, args())).status).toBe("sent");
    const noId = harness({
      insert: { sms_outbound_log: { data: {}, error: null } }
    });
    expect((await sendWarmCallLeadFollowUp(noId.db, args())).status).toBe("sent");
    const nullData = harness({
      insert: { sms_outbound_log: { data: null, error: null } }
    });
    expect((await sendWarmCallLeadFollowUp(nullData.db, args())).status).toBe("sent");
    const threw = harness({ insert: { sms_outbound_log: "throw" } });
    expect((await sendWarmCallLeadFollowUp(threw.db, args())).status).toBe("sent");
  });

  it("omits a blank from-number and can send RCS", async () => {
    const pool = harness({
      tables: {
        business_telnyx_settings: {
          data: { telnyx_messaging_profile_id: "prof", telnyx_sms_from_e164: "  " },
          error: null
        }
      }
    });
    const fetchImpl = vi.fn(okFetch());
    await sendWarmCallLeadFollowUp(pool.db, args({ fetchImpl: fetchImpl as unknown as typeof fetch }));
    const payload = JSON.parse(String((fetchImpl.mock.calls[0][1] as RequestInit).body));
    expect(payload.from).toBeUndefined();
    expect(pool.inserts.find((row) => row.table === "sms_outbound_log")!.values.from_e164).toBeNull();
    const rcs = harness({
      tables: {
        businesses: {
          data: { name: "North", owner_name: "Brian", tier: "enterprise" },
          error: null
        },
        business_channel_settings: {
          data: { rcs_enabled: true, rcs_agent_id: "agent-1" },
          error: null
        }
      }
    });
    const rcsFetch = vi.fn(okFetch());
    await sendWarmCallLeadFollowUp(rcs.db, args({ fetchImpl: rcsFetch as unknown as typeof fetch }));
    expect(String(rcsFetch.mock.calls[0][0])).toContain("/messages/rcs");
    expect(rcs.inserts.find((row) => row.table === "sms_outbound_log")!.values.channel).toBe("rcs");
  });

  it("sends SMS when the RCS lookup throws", async () => {
    const { db } = harness({ tables: { businesses: "throw" } });
    const result = await sendWarmCallLeadFollowUp(db, args({ storedOwnerFirst: "Brian" }));
    expect(result.status).toBe("sent");
  });
});

describe("loadWarmCallOwnerIdentity", () => {
  it("returns the resolved name", async () => {
    const { db } = harness();
    expect(
      await loadWarmCallOwnerIdentity(db, {
        businessId: "biz-1",
        ownerE164: "+15557676000",
        storedFirst: "New",
        fallbackBusinessName: "North"
      })
    ).toEqual({ ownerFirst: "Brian", businessName: "North" });
  });
});
