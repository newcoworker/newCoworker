import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/residency/read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/residency/read")>();
  return { ...actual, isVpsReadMode: vi.fn(async () => false) };
});

import { listMessagesForCustomer } from "@/lib/db/sms-history";
import {
  buildMissedCallAutotextMessage,
  sendMissedCallAutotext,
  type AutotextSupabase
} from "../supabase/functions/_shared/missed_call_autotext";
import { composeIntakeLeadSms } from "../vps/voice-bridge/src/intake";
import { deliverBridgeOperationalSms } from "../vps/voice-bridge/src/telnyx-call-actions";

/**
 * The dashboard Texts thread reads sms_outbound_log through
 * listMessagesForCustomer. This store is that table: producers insert the
 * exact body they handed Telnyx, and the reader is the same function the
 * dashboard calls.
 */
type StoredSend = {
  id: string;
  business_id: string;
  to_e164: string;
  from_e164: string;
  body: string;
  source: string;
  run_id: null;
  flow_id: null;
  telnyx_message_id: string | null;
  channel: string;
  created_at: string;
};

const history: StoredSend[] = [];
let seq = 0;

function pushLog(values: Record<string, unknown>): void {
  const id = values.telnyx_message_id;
  history.push({
    id: `log-${++seq}`,
    business_id: String(values.business_id),
    to_e164: String(values.to_e164),
    from_e164: String(values.from_e164),
    body: String(values.body),
    source: String(values.source),
    run_id: null,
    flow_id: null,
    telnyx_message_id: typeof id === "string" && id.length > 0 ? id : null,
    channel: String(values.channel ?? "sms"),
    created_at: new Date(Date.UTC(2026, 9, 2, 19, 49, seq)).toISOString()
  });
}

function historyReader() {
  return {
    from(table: string) {
      const filters: Array<[string, string]> = [];
      let before: string | null = null;
      const chain = {
        select: () => chain,
        eq: (col: string, val: string) => {
          filters.push([col, val]);
          return chain;
        },
        is: () => chain,
        lt: (col: string, val: string) => {
          if (col === "created_at") before = val;
          return chain;
        },
        order: () => chain,
        limit: async (n: number) => {
          if (table !== "sms_outbound_log") return { data: [], error: null };
          let out = history.filter((row) =>
            filters.every(([col, val]) => (row as unknown as Record<string, string>)[col] === val)
          );
          if (before) out = out.filter((row) => row.created_at < before!);
          out.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
          return { data: out.slice(0, n), error: null };
        }
      };
      return chain;
    }
  };
}

function bridgeClient(onInsert: (values: Record<string, unknown>) => { error: { message: string } | null } | never) {
  return {
    rpc: async (fn: string) => {
      // deliverBridgeOperationalSms reserves before sending (PR #2206 hard
      // stop); the shared mock answers the reserve the way the real RPC
      // does for a tenant with quota left.
      if (fn === "try_reserve_sms_outbound_slot") {
        return { data: { ok: true, source: "plan" }, error: null };
      }
      return { data: null, error: null };
    },
    from: () => ({
      insert: async (values: Record<string, unknown>) => onInsert(values)
    })
  };
}

function autotextClient(
  businessName: string,
  contacts?: { data: unknown; error: { message: string } | null }
): AutotextSupabase {
  return {
    from(table: string) {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => {
              if (table === "businesses") {
                return { data: { tier: "standard", name: businessName }, error: null };
              }
              if (table === "business_telnyx_settings") {
                return {
                  data: {
                    telnyx_messaging_profile_id: "prof_biz",
                    telnyx_sms_from_e164: "+16025550100"
                  },
                  error: null
                };
              }
              return { data: null, error: null };
            },
            // The DNC guard reads contacts with .or(...).limit(...); the fake
            // answers no tags by default so the guard lets the send through.
            or: () => ({
              limit: async () => {
                if (table === "contacts") {
                  return contacts ?? { data: [], error: null };
                }
                return { data: [], error: null };
              }
            })
          })
        }),
        insert: async (values: Record<string, unknown>) => {
          if (table === "sms_outbound_log") pushLog(values);
          return { data: null, error: null };
        },
        update: () => ({
          eq: async () => ({ data: null, error: null })
        }),
        delete: () => ({
          eq: async () => ({ data: null, error: null })
        })
      };
    },
    rpc: async (fn: string) => {
      if (fn === "sms_is_opted_out") return { data: false, error: null };
      if (fn === "try_mark_missed_call_autotext") return { data: "ledger-1", error: null };
      if (fn === "try_reserve_sms_outbound_slot") {
        return { data: { ok: true, source: "included" }, error: null };
      }
      return { data: null, error: null };
    }
  } as AutotextSupabase;
}

function telnyxOk(body: string): typeof fetch {
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    text: async () => body
  })) as unknown as typeof fetch;
}

const BUSINESS_ID = "11111111-1111-1111-1111-111111111111";
const OWNER_E164 = "+16025550199";
const CALLER_E164 = "+14805551212";
const FROM_E164 = "+16025550100";

describe("platform SMS the owner and the caller receive land in dashboard history", () => {
  it("reads a voice-bridge owner summary and a missed-call autotext from listMessagesForCustomer", async () => {
    const summary = composeIntakeLeadSms({
      businessName: "Amy Laidlaw Real Estate",
      lead: {},
      transcript: "",
      maxChars: 3000,
      callDirection: "outbound",
      leadE164: "+14805559876",
      known: { name: "Sheryl Grantham" },
      voicemail: { detected: true, messageLeft: false, messageBeingLeft: true }
    });
    expect(summary).toContain(
      "Outcome: reached voicemail, the scripted message is being left."
    );

    const sent = await deliverBridgeOperationalSms({
      supabase: bridgeClient((values) => {
        pushLog(values);
        return { error: null };
      }),
      apiKey: "key_test",
      businessId: BUSINESS_ID,
      toE164: OWNER_E164,
      fromE164: FROM_E164,
      text: summary,
      source: "voice_owner_summary",
      fetchImpl: telnyxOk(JSON.stringify({ data: { id: "msg-summary" } }))
    });
    expect(sent.ok).toBe(true);

    const autotext = buildMissedCallAutotextMessage("Amy Laidlaw Real Estate");
    const outcome = await sendMissedCallAutotext(autotextClient("Amy Laidlaw Real Estate"), {
      businessId: BUSINESS_ID,
      callerE164: CALLER_E164,
      reason: "concurrent_limit",
      telnyxApiKey: "key_test",
      defaultMessagingProfileId: "prof_env",
      defaultFromE164: FROM_E164,
      fetchFn: vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: { id: "msg-auto" } })
      }) as unknown as typeof fetch
    });
    expect(outcome).toEqual({ status: "sent", telnyxMessageId: "msg-auto" });

    const ownerThread = await listMessagesForCustomer(
      BUSINESS_ID,
      OWNER_E164,
      { limit: 100 },
      historyReader() as never
    );
    expect(ownerThread).toHaveLength(1);
    expect(ownerThread[0]?.content).toBe(summary);
    expect(ownerThread[0]?.source).toBe("voice_owner_summary");

    const callerThread = await listMessagesForCustomer(
      BUSINESS_ID,
      CALLER_E164,
      { limit: 100 },
      historyReader() as never
    );
    expect(callerThread).toHaveLength(1);
    expect(callerThread[0]?.content).toBe(autotext);
    expect(callerThread[0]?.source).toBe("missed_call_autotext");
  });

  it("skips a DNC-tagged contact instead of sending the auto-text", async () => {
    const before = history.length;
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { id: "msg-dnc" } })
    }) as unknown as typeof fetch;
    const outcome = await sendMissedCallAutotext(
      autotextClient("Amy Laidlaw Real Estate", {
        data: [{ do_not_contact: false, tags: ["Do Not Contact"] }],
        error: null
      }),
      {
        businessId: BUSINESS_ID,
        callerE164: CALLER_E164,
        reason: "concurrent_limit",
        telnyxApiKey: "key_test",
        defaultMessagingProfileId: "prof_env",
        defaultFromE164: FROM_E164,
        fetchFn
      }
    );
    expect(outcome).toEqual({ status: "skipped", reason: "do_not_contact" });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(history).toHaveLength(before);
  });

  it("fails closed when the DNC lookup errors", async () => {
    const before = history.length;
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { id: "msg-dnc-err" } })
    }) as unknown as typeof fetch;
    const outcome = await sendMissedCallAutotext(
      autotextClient("Amy Laidlaw Real Estate", {
        data: null,
        error: { message: "contacts down" }
      }),
      {
        businessId: BUSINESS_ID,
        callerE164: CALLER_E164,
        reason: "concurrent_limit",
        telnyxApiKey: "key_test",
        defaultMessagingProfileId: "prof_env",
        defaultFromE164: FROM_E164,
        fetchFn
      }
    );
    expect(outcome).toEqual({ status: "skipped", reason: "do_not_contact_lookup_failed" });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(history).toHaveLength(before);
  });

  it("does not log a bridge text Telnyx refused", async () => {
    const before = history.length;
    const res = await deliverBridgeOperationalSms({
      supabase: bridgeClient((values) => {
        pushLog(values);
        return { error: null };
      }),
      apiKey: "key_test",
      businessId: BUSINESS_ID,
      toE164: OWNER_E164,
      fromE164: FROM_E164,
      text: "should not land",
      source: "voice_missed_live",
      fetchImpl: vi.fn(async () => ({
        ok: false,
        status: 422,
        text: async () => "rejected"
      })) as unknown as typeof fetch
    });
    expect(res.ok).toBe(false);
    expect(history).toHaveLength(before);
  });

  it("keeps a delivered bridge text when the history insert errors or throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errored = await deliverBridgeOperationalSms({
      supabase: bridgeClient(() => ({ error: { message: "check violation" } })),
      apiKey: "key_test",
      businessId: BUSINESS_ID,
      toE164: OWNER_E164,
      fromE164: FROM_E164,
      text: "transfer pickup",
      source: "voice_transfer_alert",
      fetchImpl: telnyxOk(JSON.stringify({ data: { id: "msg-xfer" } }))
    });
    expect(errored.ok).toBe(true);
    expect(warn.mock.calls.some((c) => String(c[0]).includes("sms history insert failed"))).toBe(
      true
    );

    const threw = await deliverBridgeOperationalSms({
      supabase: bridgeClient(() => {
        throw new Error("db down");
      }),
      apiKey: "key_test",
      businessId: BUSINESS_ID,
      toE164: OWNER_E164,
      fromE164: FROM_E164,
      text: "still delivered",
      source: "voice_missed_live",
      fetchImpl: telnyxOk("not-json")
    });
    expect(threw.ok).toBe(true);
    expect(warn.mock.calls.some((c) => String(c[0]).includes("sms history insert threw"))).toBe(
      true
    );
    warn.mockRestore();
  });

  it("stores a null Telnyx id when the send body has none", async () => {
    const before = history.length;
    await deliverBridgeOperationalSms({
      supabase: bridgeClient((values) => {
        pushLog(values);
        return { error: null };
      }),
      apiKey: "key_test",
      businessId: BUSINESS_ID,
      toE164: OWNER_E164,
      fromE164: FROM_E164,
      text: "no id",
      source: "voice_owner_summary",
      fetchImpl: telnyxOk(JSON.stringify({ data: {} }))
    });
    expect(history[before]?.telnyx_message_id).toBeNull();
    expect(history[before]?.body).toBe("no id");
  });

  it("locks the three bridge send sites onto deliverBridgeOperationalSms", () => {
    const src = readFileSync(
      join(__dirname, "../vps/voice-bridge/src/index.ts"),
      "utf8"
    );
    expect(src).not.toContain("telnyxSendPlainSms");
    expect(src).toContain('source: "voice_owner_summary"');
    expect(src).toContain('source: "voice_transfer_alert"');
    expect(src).toContain('source: "voice_missed_live"');
    // Four calls: missed-call, transfer pre-alert, owner summary, and the
    // owner-summary 40302 retry with a hard-truncated body.
    expect(src.match(/reloadAppUrl: SMS_RELOAD_APP_URL/g)).toHaveLength(4);
    expect(src.match(/reloadBearer: SMS_RELOAD_BEARER/g)).toHaveLength(4);
    expect(src).toContain("VOICE_BRIDGE_SMS_RELOAD_SECRET");
    expect(src).not.toContain("INTERNAL_CRON_SECRET");
  });

  it("every bridge SMS source is allowed by the sms_outbound_log check constraint", () => {
    // The constraint lives in the latest migration that defines it
    // (20261003044047 as of this PR). If a later migration widens the
    // constraint, point this test at that migration instead. recordBridgeOutboundSms
    // is best-effort, so a source outside this list sends the text but
    // silently never lands in the dashboard Texts thread.
    const migration = readFileSync(
      join(
        __dirname,
        "../supabase/migrations/20261003044047_sms_outbound_voice_and_autotext_sources.sql"
      ),
      "utf8"
    );
    const checkStart = migration.indexOf("check (source in (");
    const check = migration.slice(checkStart, migration.indexOf("));", checkStart));
    const allowed = [...check.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(allowed).toHaveLength(15);
    // Every source string the bridge sends with (index.ts send sites).
    const src = readFileSync(join(__dirname, "../vps/voice-bridge/src/index.ts"), "utf8");
    const used = [...src.matchAll(/source: "([a-z_]+)"/g)].map((m) => m[1]);
    expect(used.length).toBeGreaterThan(0);
    for (const s of new Set(used)) expect(allowed).toContain(s);
    // And the union type in telnyx-call-actions.ts lists only allowed sources.
    const actions = readFileSync(
      join(__dirname, "../vps/voice-bridge/src/telnyx-call-actions.ts"),
      "utf8"
    );
    const unionStart = actions.indexOf("export type BridgeOperationalSmsSource");
    const union = actions.slice(unionStart, actions.indexOf(";", unionStart));
    const members = [...union.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
    expect(members.length).toBeGreaterThan(0);
    for (const s of members) expect(allowed).toContain(s);
  });
});
