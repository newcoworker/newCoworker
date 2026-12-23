/**
 * Voice bridge brand separation: per-call resolution and persistence,
 * spoken name selection, vault scoping, intake summary Brand line,
 * and the sales-mode per-brand cache. Synthetic brands, +1555 numbers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import {
  resolveVoiceBrandForCall,
  spokenBusinessNameForCall,
  type VoiceBrandState
} from "../vps/voice-bridge/src/voice-brand";
import {
  composeVaultPromptSection,
  loadVaultForPrompt
} from "../vps/voice-bridge/src/vault-loader";
import { BRAND_POLICY_GUARD_LINE } from "../vps/voice-bridge/src/brand-sections";
import {
  composeIntakeLeadSms,
  inboundVoicemailScript,
  iosScreeningLine
} from "../vps/voice-bridge/src/intake";
import { systemInstructionForBusiness } from "../vps/voice-bridge/src/system-instruction";
import {
  invalidateVoiceSalesModeCache,
  loadVoiceSalesModePrompt
} from "../vps/voice-bridge/src/sales-mode-context";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CALLER = "+15550002001";
const BRAND_CONFIG = {
  brands: [
    {
      key: "brandx",
      displayName: "Brand X",
      tagMapping: { "brandx-lead": "brandx" },
      numbers: ["+15550001001"]
    },
    {
      key: "brandy",
      displayName: "Brand Y",
      tagMapping: { "brandy-lead": "brandy" },
      numbers: ["+15550001002"]
    }
  ]
};

type Result = { data?: unknown; error?: { message: string } | null };

function makeDb(script: Record<string, Result[]>, rpcResult: Result = { data: null, error: null }) {
  const queues = new Map(Object.entries(script).map(([k, v]) => [k, [...v]]));
  const calls: string[] = [];
  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const from = (table: string) => {
    calls.push(table);
    const result = queues.get(table)?.shift() ?? { data: null, error: null };
    const settled = { data: result.data ?? null, error: result.error ?? null };
    const builder: Record<string, unknown> = {};
    for (const m of ["select", "eq", "neq", "in", "or", "order", "limit"]) {
      builder[m] = () => builder;
    }
    builder.maybeSingle = async () => settled;
    builder.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(settled).then(resolve, reject);
    return builder;
  };
  return {
    db: {
      from,
      rpc: async (fn: string, args: Record<string, unknown>) => {
        rpcCalls.push({ fn, args });
        return rpcResult;
      }
    },
    calls,
    rpcCalls
  };
}

const noContact = { data: null, error: null };
const emptyList = { data: [], error: null };

function resolveArgs(over: Record<string, unknown> = {}) {
  return {
    businessId: BIZ,
    callControlId: "call-1",
    direction: "inbound" as const,
    businessNumberE164: "+15550009999",
    otherPartyE164: CALLER,
    explicitBrand: null,
    brandConfigRaw: BRAND_CONFIG,
    ...over
  };
}

describe("resolveVoiceBrandForCall", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("inactive config makes no queries and no writes", async () => {
    const { db, calls, rpcCalls } = makeDb({});
    const state = await resolveVoiceBrandForCall(
      db,
      resolveArgs({ brandConfigRaw: null })
    );
    expect(state).toEqual({ active: false, config: null, brandKey: null, identity: null });
    expect(calls).toEqual([]);
    expect(rpcCalls).toEqual([]);
  });

  it("inbound DID wins and the resolution persists to context.brand", async () => {
    const { db, rpcCalls } = makeDb({
      contacts: [
        {
          data: { tags: ["brandx-lead"], lead_source: null, customer_e164: CALLER, alias_e164s: [] },
          error: null
        }
      ],
      sms_rowboat_threads: [emptyList],
      voice_handoff_sessions: [emptyList]
    });
    const state = await resolveVoiceBrandForCall(
      db,
      resolveArgs({ businessNumberE164: "+15550001002" })
    );
    expect(state.brandKey).toBe("brandy");
    expect(state.identity).toEqual({ key: "brandy", displayName: "Brand Y" });
    expect(rpcCalls).toEqual([
      {
        fn: "voice_session_context_merge",
        args: {
          p_call_control_id: "call-1",
          p_patch: { brand: "brandy", business_number_e164: "+15550001002" }
        }
      }
    ]);
  });

  it("outbound explicit brand wins; the DID is ignored", async () => {
    const { db, rpcCalls } = makeDb({
      contacts: [noContact],
      sms_rowboat_threads: [emptyList],
      voice_handoff_sessions: [emptyList]
    });
    const state = await resolveVoiceBrandForCall(
      db,
      resolveArgs({
        direction: "outbound",
        businessNumberE164: "+15550001001",
        explicitBrand: "brandy"
      })
    );
    expect(state.brandKey).toBe("brandy");
    // The outbound from DID is never stamped as the called number, so
    // a later re-resolution cannot treat it as one.
    expect(rpcCalls[0].args).toEqual({
      p_call_control_id: "call-1",
      p_patch: { brand: "brandy", business_number_e164: null }
    });
  });

  it("alias-aware stored SMS brand, then prior call brand", async () => {
    const sms = makeDb({
      contacts: [
        {
          data: {
            tags: [],
            lead_source: null,
            customer_e164: "+15550002009",
            alias_e164s: [CALLER, "junk"]
          },
          error: null
        }
      ],
      sms_rowboat_threads: [{ data: [{ brand: null }, { brand: "brandx" }], error: null }],
      voice_handoff_sessions: [{ data: [{ context: { brand: "brandy" } }], error: null }]
    });
    expect((await resolveVoiceBrandForCall(sms.db, resolveArgs())).brandKey).toBe("brandx");

    const prior = makeDb({
      contacts: [noContact],
      sms_rowboat_threads: [emptyList],
      voice_handoff_sessions: [
        { data: [{ context: { brand: " " } }, { context: { brand: "brandy" } }], error: null }
      ]
    });
    expect((await resolveVoiceBrandForCall(prior.db, resolveArgs())).brandKey).toBe("brandy");
  });

  it("unresolved active call persists a null brand", async () => {
    const { db, rpcCalls } = makeDb({
      contacts: [noContact],
      sms_rowboat_threads: [emptyList],
      voice_handoff_sessions: [emptyList]
    });
    const state = await resolveVoiceBrandForCall(db, resolveArgs());
    expect(state.active).toBe(true);
    expect(state.brandKey).toBeNull();
    expect(rpcCalls[0].args).toEqual({
      p_call_control_id: "call-1",
      p_patch: { brand: null, business_number_e164: "+15550009999" }
    });
  });

  it("read failures and a failed stamp never throw", async () => {
    const errored = makeDb(
      {
        contacts: [{ data: null, error: { message: "boom" } }],
        sms_rowboat_threads: [{ data: null, error: { message: "boom" } }],
        voice_handoff_sessions: [{ data: null, error: { message: "boom" } }]
      },
      { data: null, error: { message: "stamp boom" } }
    );
    const state = await resolveVoiceBrandForCall(errored.db, resolveArgs());
    expect(state.active).toBe(true);
    expect(state.brandKey).toBeNull();

    const throwing = {
      from: () => {
        throw new Error("down");
      },
      rpc: async () => {
        throw new Error("down");
      }
    };
    const thrown = await resolveVoiceBrandForCall(throwing, resolveArgs());
    expect(thrown.active).toBe(true);
    expect(thrown.brandKey).toBeNull();
  });

  it("an unusable other party skips evidence reads but still resolves by DID", async () => {
    const { db, calls } = makeDb({});
    const state = await resolveVoiceBrandForCall(
      db,
      resolveArgs({ otherPartyE164: "", businessNumberE164: "+15550001001" })
    );
    expect(state.brandKey).toBe("brandx");
    expect(calls).toEqual([]);
  });
});

describe("spokenBusinessNameForCall", () => {
  const resolved: VoiceBrandState = {
    active: true,
    config: null,
    brandKey: "brandy",
    identity: { key: "brandy", displayName: "Brand Y" }
  };
  const unresolved: VoiceBrandState = {
    active: true,
    config: null,
    brandKey: null,
    identity: null
  };
  const inactive: VoiceBrandState = {
    active: false,
    config: null,
    brandKey: null,
    identity: null
  };

  it("customers hear the brand, staff and inactive tenants hear the business", () => {
    expect(
      spokenBusinessNameForCall({ businessName: "Example Co", state: resolved, isStaff: false })
    ).toBe("Brand Y");
    expect(
      spokenBusinessNameForCall({ businessName: "Example Co", state: resolved, isStaff: true })
    ).toBe("Example Co");
    expect(
      spokenBusinessNameForCall({ businessName: "Example Co", state: unresolved, isStaff: false })
    ).toBe("Example Co");
    expect(
      spokenBusinessNameForCall({ businessName: "Example Co", state: inactive, isStaff: false })
    ).toBe("Example Co");
  });

  it("greeting framing, system instruction, and intake lines carry the spoken name", () => {
    const spoken = spokenBusinessNameForCall({
      businessName: "Example Co",
      state: resolved,
      isStaff: false
    });
    const instruction = systemInstructionForBusiness(spoken, false, false);
    expect(instruction).toContain("phone receptionist for Brand Y");
    expect(instruction).not.toContain("Example Co");
    expect(inboundVoicemailScript(spoken)).toContain("office of Brand Y");
    expect(iosScreeningLine(spoken)).toContain("Brand Y's office");
  });
});

describe("vault brand scoping", () => {
  const tmpDirs: string[] = [];
  afterEach(async () => {
    while (tmpDirs.length) {
      await fs.rm(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function vault(files: Record<string, string>): Promise<string> {
    const dir = await fs.mkdtemp(join(os.tmpdir(), "vault-brand-"));
    tmpDirs.push(dir);
    for (const [name, content] of Object.entries(files)) {
      await fs.writeFile(join(dir, name), content, "utf8");
    }
    return dir;
  }

  const IDENTITY = [
    "Shared identity facts.",
    "",
    "## Second business: Brand X",
    "",
    "Brand X is month-to-month.",
    "",
    "## Second business: Brand Y",
    "",
    "Brand Y requires a twelve month term."
  ].join("\n");

  it("inactive load is byte-identical to the unscoped load", async () => {
    const dir = await vault({ "identity.md": IDENTITY, "soul.md": "Be warm." });
    const plain = await loadVaultForPrompt({ vaultPath: dir });
    const inactive = await loadVaultForPrompt({ vaultPath: dir, brandActive: false });
    expect(inactive).toEqual(plain);
    expect(composeVaultPromptSection(inactive)).toBe(composeVaultPromptSection(plain));
    expect(plain.identity).toContain("Brand X is month-to-month.");
  });

  it("resolved brand keeps only its sections plus the scoping line", async () => {
    const dir = await vault({
      "identity.md": IDENTITY,
      "soul.md": "Be warm.\n\n## Second business: Brand X\n\nXena answers for Brand X.",
      "memory.md": "- Shared rule.\n\n## Second business: Brand Y\n\n- Brand Y rule."
    });
    const snap = await loadVaultForPrompt({
      vaultPath: dir,
      brandActive: true,
      brandIdentity: { key: "brandy", displayName: "Brand Y" }
    });
    const composed = composeVaultPromptSection(snap);
    expect(composed).toContain("talking to Brand Y");
    expect(composed).toContain("Brand Y requires a twelve month term.");
    expect(composed).toContain("Brand Y rule.");
    expect(composed).not.toContain("month-to-month");
    expect(composed).not.toContain("Xena");
    expect(composed).not.toContain(BRAND_POLICY_GUARD_LINE);
  });

  it("null brand on an active tenant drops every brand section plus the guard line", async () => {
    const dir = await vault({ "identity.md": IDENTITY });
    const snap = await loadVaultForPrompt({
      vaultPath: dir,
      brandActive: true,
      brandIdentity: null
    });
    const composed = composeVaultPromptSection(snap);
    expect(composed).toContain("Shared identity facts.");
    expect(composed).not.toContain("month-to-month");
    expect(composed).not.toContain("twelve month term");
    expect(composed).toContain(BRAND_POLICY_GUARD_LINE);
  });

  it("filtering runs before truncation so the other brand cannot eat the cap", async () => {
    const filler = "x".repeat(3_000);
    const identity = [
      "Shared intro.",
      "",
      "## Second business: Brand X",
      "",
      filler,
      "",
      "## Second business: Brand Y",
      "",
      "Brand Y tail fact."
    ].join("\n");
    const dir = await vault({ "identity.md": identity });
    const snap = await loadVaultForPrompt({
      vaultPath: dir,
      maxPerFileChars: 500,
      brandActive: true,
      brandIdentity: { key: "brandy", displayName: "Brand Y" }
    });
    expect(snap.identity).toContain("Brand Y tail fact.");
  });

  it("marker-delimited blocks drop as one unit", async () => {
    const identity = [
      "Shared intro.",
      "<!-- brandx-brand:identity:start -->",
      "## Second business: Brand X",
      "",
      "Brand X secret fact.",
      "<!-- brandx-brand:identity:end -->"
    ].join("\n");
    const dir = await vault({ "identity.md": identity });
    const snap = await loadVaultForPrompt({
      vaultPath: dir,
      brandActive: true,
      brandIdentity: { key: "brandy", displayName: "Brand Y" }
    });
    expect(snap.identity).toContain("Shared intro.");
    expect(snap.identity).not.toContain("Brand X secret fact.");
    expect(snap.identity).not.toContain("brandx-brand");
  });
});

describe("intake summary brand line", () => {
  const base = {
    businessName: "Example Co",
    lead: { name: "Pat Example" },
    transferFromE164: "+15550003001",
    transcript: "AI: Hi\nClient: Hello",
    maxChars: 3000
  };

  it("adds Brand: <displayName> under the title only when resolved", () => {
    const branded = composeIntakeLeadSms({ ...base, brandDisplayName: "Brand Y" });
    const lines = branded.split("\n");
    expect(lines[0]).toContain("Example Co:");
    expect(lines[1]).toBe("Brand: Brand Y");
    const plain = composeIntakeLeadSms(base);
    expect(plain).not.toContain("Brand:");
    const blank = composeIntakeLeadSms({ ...base, brandDisplayName: "  " });
    expect(blank).toBe(plain);
  });
});

describe("sales mode per-brand cache", () => {
  beforeEach(() => invalidateVoiceSalesModeCache());

  function okFetch(prompt: string, seen: Array<Record<string, unknown>>) {
    return vi.fn(async (_url: string, init: { body: string }) => {
      seen.push(JSON.parse(init.body) as Record<string, unknown>);
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: { prompt } })
      } as unknown as Response;
    });
  }

  it("brand prompts cache separately and carry call identifiers, never a brand value", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fetchImpl = okFetch("BRAND PROMPT", seen);
    const params = {
      appBaseUrl: "https://example.com",
      gatewayToken: "token",
      businessId: BIZ,
      surface: "voice_inbound" as const,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      brandCacheKey: "brandy",
      callControlId: "call-1",
      callerE164: CALLER,
      businessNumberE164: "+15550001002"
    };
    expect(await loadVoiceSalesModePrompt(params)).toBe("BRAND PROMPT");
    expect(await loadVoiceSalesModePrompt(params)).toBe("BRAND PROMPT");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(seen[0]).toEqual({
      businessId: BIZ,
      surface: "voice_inbound",
      callControlId: "call-1",
      callerE164: CALLER,
      businessNumberE164: "+15550001002"
    });
    // A different brand is a different cache entry.
    await loadVoiceSalesModePrompt({ ...params, brandCacheKey: "brandx" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // The inactive entry is separate again and sends no identifiers.
    await loadVoiceSalesModePrompt({
      appBaseUrl: "https://example.com",
      gatewayToken: "token",
      businessId: BIZ,
      surface: "voice_inbound",
      fetchImpl: fetchImpl as unknown as typeof fetch
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(seen[2]).toEqual({ businessId: BIZ, surface: "voice_inbound" });
  });

  it("unresolved brand fetches fresh and caches nothing", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fetchImpl = okFetch("FRESH PROMPT", seen);
    const params = {
      appBaseUrl: "https://example.com",
      gatewayToken: "token",
      businessId: BIZ,
      surface: "voice_inbound" as const,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      brandCacheKey: null,
      callControlId: "call-1"
    };
    expect(await loadVoiceSalesModePrompt(params)).toBe("FRESH PROMPT");
    expect(await loadVoiceSalesModePrompt(params)).toBe("FRESH PROMPT");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("bridge contact memory brand scoping wiring", () => {
  it("scopes pinned notes, summary, timeline, booking line, and flow note", async () => {
    const src = await fs.readFile(
      join(process.cwd(), "vps/voice-bridge/src/index.ts"),
      "utf8"
    );
    expect(src).toContain("scopeBrandText(pinnedRaw)");
    expect(src).toContain("scopeBrandText(summaryRaw)");
    expect(src).toContain("scopeBrandText(recentInteractionsNote)");
    expect(src).toContain("scopeBrandText(bookingStatusNote)");
    expect(src).toContain("scopeBrandText(flowContextNote)");
    // The warm-transfer leg carries the dialed business number so
    // unstamped calls still resolve by called DID.
    expect(src).toContain(":bridge:${callControlId}:ta:${transferAttemptId}:bn:${fromDid}");
    // Only the bridge-side resolution passes toE164 unconditionally,
    // and it carries the explicit direction with it. The tool
    // envelope and the sales-mode fetch pass the business number
    // only on inbound calls: on outbound toE164 is the from DID
    // originate dialed from, which must never pick the brand, and
    // the envelope carries the direction so server re-resolution
    // never guesses it from a missing session row.
    expect(src.split("businessNumberE164: toE164").length - 1).toBe(1);
    expect(
      src.split('businessNumberE164: brandDirection === "inbound" ? toE164 : undefined')
        .length - 1
    ).toBe(2);
    expect(src).toContain("direction: brandDirection");
    const bridgeSrc = await fs.readFile(
      join(process.cwd(), "vps/voice-bridge/src/gemini-telnyx-bridge.ts"),
      "utf8"
    );
    expect(bridgeSrc).toContain("direction: cfg.direction");
  });
});
