import { afterEach, describe, expect, it, vi } from "vitest";
import { STOP_SUFFIX, STOP_SUFFIX_ES } from "../supabase/functions/_shared/ai_flows/compliance";
import { __clearEdgeResidencyModeCache } from "../supabase/functions/_shared/residency";
import {
  applyLeadOptOutFooter,
  bodyHasOptOutInstruction,
  guardLeadOutboundSms,
  hasUpcomingBookingFromStatus,
  isSmsControlToken,
  leadThreadHasOptOutFooter,
  smsBodyIncompleteReason,
  smsBodyPhysicalPresenceClaim,
  stripTrailingOptOutFooter
} from "../supabase/functions/_shared/sms_outbound_guard";

const CAMALOTT_RAW = "Hi Camalott, I tried reaching you earlier, but my call went";
const CAMALOTT_SENT = `${CAMALOTT_RAW} Reply STOP to opt out.`;
const TOM_RAW = "Hi Tom, I am Brian from North. I am";
const TOM_SENT = `${TOM_RAW} Reply STOP to opt out.`;

type ReadResult = { data: unknown; error: { message: string } | null };

function chain(result: ReadResult | "throw") {
  const settle = () => {
    if (result === "throw") throw new Error("down");
    return result;
  };
  const api = {
    select() {
      return api;
    },
    eq() {
      return api;
    },
    is() {
      return api;
    },
    or() {
      return api;
    },
    not() {
      return api;
    },
    order() {
      return api;
    },
    limit() {
      const run = () => Promise.resolve().then(settle);
      return {
        then(onFulfilled: (value: ReadResult) => unknown, onRejected?: (reason: unknown) => unknown) {
          return run().then(onFulfilled, onRejected);
        },
        maybeSingle() {
          return run();
        }
      };
    },
    maybeSingle() {
      return Promise.resolve().then(settle);
    }
  };
  return api;
}

function db(tables: Record<string, ReadResult | "throw">) {
  return {
    from(table: string) {
      return chain(tables[table] ?? { data: [], error: null });
    }
  };
}

afterEach(() => {
  __clearEdgeResidencyModeCache();
  vi.unstubAllGlobals();
});

describe("the two HQ follow-ups are refused", () => {
  it("treats Camalott's cut-off voicemail text as unfinished, with or without the footer glued on", () => {
    expect(smsBodyIncompleteReason(CAMALOTT_RAW)).toBe("dangling_word");
    expect(smsBodyIncompleteReason(CAMALOTT_SENT)).toBe("dangling_word");
    expect(stripTrailingOptOutFooter(CAMALOTT_SENT)).toBe(CAMALOTT_RAW);
  });

  it("treats Tom's cut-off introduction as unfinished, with or without the footer glued on", () => {
    expect(smsBodyIncompleteReason(TOM_RAW)).toBe("dangling_word");
    expect(smsBodyIncompleteReason(TOM_SENT)).toBe("dangling_word");
    expect(stripTrailingOptOutFooter(TOM_SENT)).toBe(TOM_RAW);
  });

  it("keeps a finished first text and a casual text", () => {
    const first = "Hi Camalott, this is Brian from North. Thanks for your interest! Reply STOP to opt out.";
    expect(smsBodyIncompleteReason(first)).toBeNull();
    expect(smsBodyIncompleteReason("On my way")).toBeNull();
    expect(smsBodyIncompleteReason("the run kept going")).toBeNull();
    expect(smsBodyIncompleteReason("see you then")).toBeNull();
    expect(smsBodyIncompleteReason("thank you")).toBeNull();
    expect(smsBodyIncompleteReason("Count me in")).toBeNull();
    expect(smsBodyIncompleteReason("Sounds good, I'm in")).toBeNull();
    expect(smsBodyIncompleteReason("Thanks.")).toBeNull();
    expect(smsBodyIncompleteReason("See you then…")).toBeNull();
    expect(smsBodyIncompleteReason("Y")).toBeNull();
    expect(smsBodyIncompleteReason("Hold on,")).toBe("dangling_punctuation");
    expect(smsBodyIncompleteReason("One more thing -")).toBe("dangling_punctuation");
    expect(smsBodyIncompleteReason("Reply STOP to opt out.")).toBe("empty");
  });
});

describe("the footer is added once per thread", () => {
  it("appends on the first text and strips it from a later one", () => {
    expect(applyLeadOptOutFooter("See you tomorrow.", { alreadyOnThread: false })).toBe(
      `See you tomorrow. ${STOP_SUFFIX}`
    );
    expect(
      applyLeadOptOutFooter(`See you tomorrow. ${STOP_SUFFIX}`, { alreadyOnThread: true })
    ).toBe("See you tomorrow.");
    expect(
      applyLeadOptOutFooter("Hasta manana.", { alreadyOnThread: false, locale: "es" })
    ).toBe(`Hasta manana. ${STOP_SUFFIX_ES}`);
    expect(
      applyLeadOptOutFooter(`Hasta manana. ${STOP_SUFFIX_ES}`, { alreadyOnThread: true, locale: "es" })
    ).toBe("Hasta manana.");
  });

  it("does not rewrite a control token or an empty body", () => {
    expect(isSmsControlToken("Y")).toBe(true);
    expect(isSmsControlToken("1")).toBe(true);
    expect(isSmsControlToken("OK")).toBe(true);
    expect(isSmsControlToken("Hi")).toBe(false);
    expect(isSmsControlToken("Yes")).toBe(false);
    expect(isSmsControlToken("Sure")).toBe(false);
    expect(isSmsControlToken("Hi.")).toBe(false);
    expect(isSmsControlToken("Hello")).toBe(false);
    expect(isSmsControlToken("Hi there")).toBe(false);
    expect(isSmsControlToken("")).toBe(false);
    expect(
      applyLeadOptOutFooter("Come stop by tomorrow. Reply STOP to opt out.", { alreadyOnThread: false })
    ).toBe("Come stop by tomorrow. Reply STOP to opt out.");
    expect(applyLeadOptOutFooter("Can we stop by tomorrow?", { alreadyOnThread: false })).toBe(
      "Can we stop by tomorrow? Reply STOP to opt out."
    );
    expect(
      applyLeadOptOutFooter("I already said reply STOP if you need to, see you tomorrow.", {
        alreadyOnThread: false
      })
    ).toBe("I already said reply STOP if you need to, see you tomorrow.");
    expect(applyLeadOptOutFooter("Hi", { alreadyOnThread: false })).toBe(
      "Hi Reply STOP to opt out."
    );
    expect(applyLeadOptOutFooter("Yes", { alreadyOnThread: false })).toBe(
      "Yes Reply STOP to opt out."
    );
    expect(applyLeadOptOutFooter("Y", { alreadyOnThread: false })).toBe("Y");
    expect(applyLeadOptOutFooter("   ", { alreadyOnThread: false })).toBe("");
  });

  it("recognizes an opt-out instruction and leaves ordinary Spanish alone", () => {
    expect(bodyHasOptOutInstruction("Reply STOP to opt out.")).toBe(true);
    expect(bodyHasOptOutInstruction("Responde ALTO para cancelar.")).toBe(true);
    expect(bodyHasOptOutInstruction("Responda STOP para cancelar.")).toBe(true);
    expect(bodyHasOptOutInstruction("Responde STOP para cancelar.")).toBe(true);
    expect(bodyHasOptOutInstruction("un costo muy alto")).toBe(false);
    expect(stripTrailingOptOutFooter("I need to stop by tomorrow.")).toBe("I need to stop by tomorrow.");
    expect(stripTrailingOptOutFooter("Hasta manana. Responda STOP para cancelar.")).toBe("Hasta manana.");
    expect(stripTrailingOptOutFooter("Hasta manana. Responde STOP para cancelar.")).toBe("Hasta manana.");
  });
});

describe("guardLeadOutboundSms", () => {
  const biz = "biz-footer";

  it("refuses the cut-off bodies before it looks at history", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+15551212000",
      body: CAMALOTT_SENT
    });
    expect(out).toEqual({ ok: false, reason: "dangling_word" });
  });

  it("rewrites an email claim when this turn did not send one", async () => {
    const claimed = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+15551212000",
      body: "I just emailed the link.",
      emailSentThisTurn: false
    });
    expect(claimed.ok).toBe(true); // pragma: allowlist secret
    if (claimed.ok) expect(claimed.text.startsWith("I was not able to email that.")).toBe(true); // pragma: allowlist secret
    const sent = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+15551212000",
      body: "I just emailed the link.",
      emailSentThisTurn: true // pragma: allowlist secret
    });
    expect(sent.ok).toBe(true); // pragma: allowlist secret
    if (sent.ok) expect(sent.text.startsWith("I just emailed the link.")).toBe(true); // pragma: allowlist secret
    const plain = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+15551212000",
      body: "See you tomorrow.",
      emailSentThisTurn: false
    });
    expect(plain.ok).toBe(true); // pragma: allowlist secret
    if (plain.ok) expect(plain.text.startsWith("See you tomorrow.")).toBe(true); // pragma: allowlist secret
  });

  it("appends the footer when the thread has no earlier instruction", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+15551212000",
      body: "See you tomorrow."
    });
    expect(out).toEqual({ ok: true, text: `See you tomorrow. ${STOP_SUFFIX}` });
  });

  it("omits the footer in an active conversation with no earlier footer", async () => {
    const explicit = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+15555550101",
      body: "No problem, see you in 5 minutes.",
      conversationActive: true
    });
    expect(explicit).toEqual({ ok: true, text: "No problem, see you in 5 minutes." });

    const fromThread = await guardLeadOutboundSms(
      db({ sms_inbound_jobs: { data: [{ id: "job-1" }], error: null } }),
      {
        businessId: biz,
        toE164: "+15555550101",
        body: "No problem, see you in 5 minutes."
      }
    );
    expect(fromThread).toEqual({ ok: true, text: "No problem, see you in 5 minutes." });

    const spanish = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+15555550101",
      body: "No hay problema, nos vemos en 5 minutos.",
      locale: "es",
      conversationActive: true
    });
    expect(spanish).toEqual({
      ok: true,
      text: "No hay problema, nos vemos en 5 minutos."
    });
  });

  it("strips the footer when an earlier text already carried it", async () => {
    const out = await guardLeadOutboundSms(
      db({
        sms_outbound_log: {
          data: [{ body: "Hi. Reply STOP to opt out." }, { body: null }],
          error: null
        }
      }),
      { businessId: biz, toE164: "+15551212000", body: `See you tomorrow. ${STOP_SUFFIX}` }
    );
    expect(out).toEqual({ ok: true, text: "See you tomorrow." });
  });

  it("counts an assistant reply as an earlier instruction", async () => {
    const out = await guardLeadOutboundSms(
      db({
        sms_inbound_jobs: {
          data: { assistant_reply_text: "Responde ALTO para cancelar." },
          error: null
        }
      }),
      { businessId: biz, toE164: "+15551212000", body: "Claro.", locale: "es" }
    );
    expect(out).toEqual({ ok: true, text: "Claro." });
  });

  it("uses the contact language when the caller does not pass one", async () => {
    const out = await guardLeadOutboundSms(
      db({
        contacts: { data: [{ preferred_language: "es" }], error: null }
      }),
      { businessId: biz, toE164: "+15551212000", body: "Hasta manana." }
    );
    expect(out).toEqual({ ok: true, text: `Hasta manana. ${STOP_SUFFIX_ES}` });
  });

  it("leaves the body unchanged when history cannot be read", async () => {
    const out = await guardLeadOutboundSms(
      db({ sms_outbound_log: "throw" }),
      { businessId: biz, toE164: "+15551212000", body: "See you tomorrow." }
    );
    expect(out).toEqual({ ok: true, text: "See you tomorrow." });
    const erred = await guardLeadOutboundSms(
      db({ sms_inbound_jobs: { data: null, error: { message: "nope" } } }),
      { businessId: biz, toE164: "+15551212000", body: "See you tomorrow." }
    );
    expect(erred).toEqual({ ok: true, text: "See you tomorrow." });
  });

  it("leaves the body unchanged when the inbound conversation read throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const inboundThrow = (thrown: unknown) => ({
        from(table: string) {
          if (table === "sms_inbound_jobs") {
            return {
              select(columns: string) {
                if (columns === "id") throw thrown;
                return chain({ data: [], error: null });
              }
            };
          }
          return chain({ data: [], error: null });
        }
      });
      const errored = await guardLeadOutboundSms(inboundThrow(new Error("inbound store down")), {
        businessId: "biz-inbound-throw",
        toE164: "+15555550101",
        body: "See you tomorrow."
      });
      expect(errored).toEqual({ ok: true, text: "See you tomorrow." });
      expect(warn).toHaveBeenCalledWith(
        "opt-out footer conversation state: sms_inbound_jobs read failed",
        "inbound store down"
      );
      const stringThrown = await guardLeadOutboundSms(inboundThrow("boom"), {
        businessId: "biz-inbound-throw-string",
        toE164: "+15555550101",
        body: "See you tomorrow."
      });
      expect(stringThrown).toEqual({ ok: true, text: "See you tomorrow." });
      expect(warn).toHaveBeenCalledWith(
        "opt-out footer conversation state: sms_inbound_jobs read failed",
        "boom"
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("leaves the body unchanged when the business id is blank", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: "  ",
      toE164: "+15555550101",
      body: "See you tomorrow."
    });
    expect(out).toEqual({ ok: true, text: "See you tomorrow." });
  });

  it("reads inbound state from a bare thenable query with no is/limit/maybeSingle", async () => {
    const bare = {
      from(table: string) {
        if (table === "sms_inbound_jobs") {
          return {
            select(columns: string) {
              if (columns === "id") {
                const rows = {
                  then(onFulfilled: (value: ReadResult) => unknown) {
                    return Promise.resolve({
                      data: [{ id: "job-1" }],
                      error: null
                    }).then(onFulfilled);
                  }
                };
                return { eq: () => ({ eq: () => ({ is: () => rows }) }) };
              }
              return chain({ data: [], error: null });
            }
          };
        }
        return chain({ data: [], error: null });
      }
    };
    const out = await guardLeadOutboundSms(bare, {
      businessId: "biz-inbound-bare",
      toE164: "+15555550101",
      body: "No problem, see you in 5 minutes."
    });
    expect(out).toEqual({ ok: true, text: "No problem, see you in 5 minutes." });
  });

  it("returns the trimmed body when there is no recipient", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "   ",
      body: "  See you tomorrow.  "
    });
    expect(out).toEqual({ ok: true, text: "See you tomorrow." });
  });

  it("appends for a group only when every recipient is new, and strips when every one has the footer", async () => {
    const fresh = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: ["+15551110000", "+15552220000"],
      body: "Hello both."
    });
    expect(fresh).toEqual({ ok: true, text: `Hello both. ${STOP_SUFFIX}` });
    const known = await guardLeadOutboundSms(
      db({
        sms_outbound_log: { data: [{ body: "Hi. Reply STOP to opt out." }], error: null }
      }),
      {
        businessId: biz,
        toE164: ["+15551110000", "+15552220000"],
        body: `Hello both. ${STOP_SUFFIX}`
      }
    );
    expect(known).toEqual({ ok: true, text: "Hello both." });
  });

  it("leaves a group body unchanged when one recipient's history cannot be read", async () => {
    let calls = 0;
    const flaky = {
      from(table: string) {
        if (table === "sms_outbound_log") {
          calls += 1;
          return chain(calls === 1 ? "throw" : { data: [], error: null });
        }
        return chain({ data: [], error: null });
      }
    };
    const out = await guardLeadOutboundSms(flaky, {
      businessId: biz,
      toE164: ["+15551110000", "+15552220000"],
      body: "Hello both."
    });
    expect(out).toEqual({ ok: true, text: "Hello both." });
  });

  it("reads history from a thenable client and a thrown non-Error", async () => {
    const thenable = {
      then(onFulfilled: (value: ReadResult) => unknown) {
        return Promise.resolve({ data: [{ body: "" }], error: null }).then(onFulfilled);
      }
    };
    const bare = {
      from() {
        return { select: () => ({ eq: () => thenable }) };
      }
    };
    expect(await leadThreadHasOptOutFooter(bare, "biz-thenable", "+15551212000")).toBe(false);
    const stringThrow = {
      from() {
        return {
          select() {
            return this;
          },
          eq() {
            return this;
          },
          limit() {
            return Promise.reject("boom");
          }
        };
      }
    };
    expect(await leadThreadHasOptOutFooter(stringThrow, "biz-string-throw", "+15551212000")).toBeNull();
  });

  it("returns null and warns when the outbound history read itself throws an Error", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const throwing = {
        from(table: string) {
          if (table === "sms_outbound_log") {
            return {
              select() {
                throw new Error("outbound store down");
              }
            };
          }
          return chain({ data: [], error: null });
        }
      };
      expect(await leadThreadHasOptOutFooter(throwing, biz, "+15551212000")).toBeNull();
      expect(warn).toHaveBeenCalledWith(
        "opt-out footer history: outbound read failed",
        "outbound store down"
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("returns null and warns with the thrown value when the outbound read throws a non-Error", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const throwing = {
        from(table: string) {
          if (table === "sms_outbound_log") {
            return {
              select() {
                throw "boom";
              }
            };
          }
          return chain({ data: [], error: null });
        }
      };
      expect(await leadThreadHasOptOutFooter(throwing, biz, "+15551212000")).toBeNull();
      expect(warn).toHaveBeenCalledWith("opt-out footer history: outbound read failed", "boom");
    } finally {
      warn.mockRestore();
    }
  });

  it("reads a preferred language stored as one object", async () => {
    const out = await guardLeadOutboundSms(
      db({ contacts: { data: { preferred_language: "en" }, error: null } }),
      { businessId: "biz-en-object", toE164: "+15551212000", body: "See you tomorrow." }
    );
    expect(out).toEqual({ ok: true, text: `See you tomorrow. ${STOP_SUFFIX}` });
  });

  it("answers null when the phone or business is blank, and false when nothing was sent", async () => {
    expect(await leadThreadHasOptOutFooter(db({}), "  ", "+1555")).toBeNull();
    expect(await leadThreadHasOptOutFooter(db({}), biz, "  ")).toBeNull();
    expect(await leadThreadHasOptOutFooter(db({}), biz, "+15551212000")).toBe(false);
  });

  it("reads a single history row and a maybeSingle client", async () => {
    const single = db({
      sms_outbound_log: { data: { body: "Reply STOP to opt out." }, error: null }
    });
    expect(await leadThreadHasOptOutFooter(single, biz, "+15551212000")).toBe(true);
    const maybe = {
      from() {
        const once = { maybeSingle: () => Promise.resolve({ data: null, error: null }) };
        return { select: () => ({ eq: () => once }) };
      }
    };
    expect(await leadThreadHasOptOutFooter(maybe, "biz-maybe", "+15551212000")).toBe(false);
    const preferred = await guardLeadOutboundSms(maybe, {
      businessId: "biz-maybe-lang",
      toE164: "+15551212000",
      body: "See you tomorrow."
    });
    expect(preferred).toEqual({ ok: true, text: `See you tomorrow. ${STOP_SUFFIX}` });
  });

  it("treats a missing result and a contact-language miss as unknown language, English footer", async () => {
    const empty = {
      from(table: string) {
        if (table === "contacts") return chain({ data: [{ preferred_language: "fr" }], error: null });
        if (table === "sms_outbound_log") return chain({ data: null, error: null });
        return chain({ data: [], error: null });
      }
    };
    const out = await guardLeadOutboundSms(empty, {
      businessId: "biz-lang",
      toE164: "+15551212000",
      body: "See you tomorrow."
    });
    expect(out).toEqual({ ok: true, text: `See you tomorrow. ${STOP_SUFFIX}` });
    const thrown = {
      from(table: string) {
        if (table === "contacts") return chain("throw");
        return chain({ data: [], error: null });
      }
    };
    const again = await guardLeadOutboundSms(thrown, {
      businessId: "biz-lang-2",
      toE164: "+15551212000",
      body: "See you tomorrow."
    });
    expect(again).toEqual({ ok: true, text: `See you tomorrow. ${STOP_SUFFIX}` });
  });

  it("reads a vps tenant's outbound log from the box, matching the opt-out phrase", async () => {
    const vpsId = "33333333-3333-4333-8333-333333333333";
    const seen: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: { body?: string }) => {
        seen.push(init?.body ? JSON.parse(init.body) : null);
        return {
          ok: true,
          json: async () => ({
            ok: true,
            rows: [{ body: "Hi. Reply STOP to opt out." }, { body: null }]
          })
        };
      })
    );
    const vps = db({
      businesses: { data: { data_residency_mode: "vps" }, error: null },
      vps_gateway_tokens: { data: { token: "tok" }, error: null }
    });
    expect(await leadThreadHasOptOutFooter(vps, vpsId, "+15551212000")).toBe(true);
    expect(seen[0]).toMatchObject({
      table: "sms_outbound_log",
      limit: 1,
      filters: [
        { column: "business_id", op: "eq", value: vpsId },
        { column: "to_e164", op: "eq", value: "+15551212000" },
        { column: "deleted_at", op: "is", value: null },
        {
          or: [
            [{ column: "body", op: "ilike", value: "%Reply STOP%" }],
            [{ column: "body", op: "ilike", value: "%Responde ALTO%" }],
            [{ column: "body", op: "ilike", value: "%Responda STOP%" }],
            [{ column: "body", op: "ilike", value: "%Responde STOP%" }]
          ]
        }
      ]
    });
    __clearEdgeResidencyModeCache();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ ok: true, rows: { map() { throw "boom"; } } })
      }))
    );
    const badRows = db({
      businesses: { data: { data_residency_mode: "vps" }, error: null },
      vps_gateway_tokens: { data: { token: "tok" }, error: null }
    });
    expect(await leadThreadHasOptOutFooter(badRows, "biz-vps-bad-rows", "+15551212000")).toBeNull();
    __clearEdgeResidencyModeCache();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ ok: true, rows: 1 })
      }))
    );
    const thrownRows = db({
      businesses: { data: { data_residency_mode: "vps" }, error: null },
      vps_gateway_tokens: { data: { token: "tok" }, error: null }
    });
    expect(await leadThreadHasOptOutFooter(thrownRows, "biz-vps-throw-rows", "+15551212000")).toBeNull();
    __clearEdgeResidencyModeCache();
    const down = db({
      businesses: { data: { data_residency_mode: "vps" }, error: null },
      vps_gateway_tokens: "throw"
    });
    expect(await leadThreadHasOptOutFooter(down, "biz-vps-down", "+15551212000")).toBeNull();
  });
});

/**
 * Footer scope, INVERTED (NCPO #2290 rework): the opt-out footer is skipped
 * ONLY for a recipient positively known to be internal (the step's
 * owner-facing flag, the owner tables, or the roster). The old rule skipped
 * it for any number that merely was not the lead, which let a non-lead
 * consumer number (a partner text, a referral-service number) go out
 * footerless. The guard itself only honors the caller's skipFooter decision;
 * the "positively internal" decision lives in the worker's sendSmsStep, and
 * is pinned by tests/ai-flows-owner-alert-footer.test.ts and the
 * worker-integration footer-scope itest. What stays pinned here: the guard
 * appends the footer to a first SMS whenever skipFooter is false, whoever
 * the recipient is, and still refuses a cut-off body when it is true.
 *
 * Brittnee Smith's owner alert ("New clinic lead added: Brittnee Smith -
 * Weight Loss Champion", Nov 17 2026) went to the owner's number
 * +12185550101 down the lead-facing send_sms path and came back with
 * "Reply STOP to opt out." because it was the first send in that thread.
 * Under the inverted rule that alert skips the footer only because the
 * owner number is positively known (owner tables / owner-facing flag),
 * not because it is not the lead.
 */
describe("footer scope (inverted rule)", () => {
  it("keeps the footer for a non-lead consumer number when skipFooter is false", async () => {
    // The old rule skipped the footer for any number that was not the lead;
    // a partner text or referral-service number went out footerless. The
    // guard appends the footer whenever the caller does not skip it,
    // whoever the recipient is; only a positively-internal recipient
    // (owner-facing flag, owner tables, roster) earns the skip, and that
    // decision is the worker's, pinned in ai-flows-owner-alert-footer.
    const out = await guardLeadOutboundSms(db({}), {
      businessId: "biz-footer-scope",
      toE164: "+12185550101",
      body: "See you tomorrow.",
      skipFooter: false
    });
    expect(out).toEqual({ ok: true, text: `See you tomorrow. ${STOP_SUFFIX}` });
  });
});

describe("guardLeadOutboundSms with skipFooter", () => {
  const biz = "biz-footer-skip";

  it("sends a non-lead recipient's text as authored, without reading history", async () => {
    const throwingDb = { from() { throw new Error("must not read history"); } };
    const out = await guardLeadOutboundSms(throwingDb, {
      businessId: biz,
      toE164: "+12185550101",
      body: "New clinic lead added: Brittnee Smith - Weight Loss Champion",
      skipFooter: true
    });
    expect(out).toEqual({
      ok: true,
      text: "New clinic lead added: Brittnee Smith - Weight Loss Champion"
    });
  });

  it("still refuses a cut-off body for a non-lead recipient", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+12185550101",
      body: CAMALOTT_SENT,
      skipFooter: true
    });
    expect(out).toEqual({ ok: false, reason: "dangling_word" });
  });

  it("keeps the footer for a lead recipient when skipFooter is false", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+15551212000",
      body: "See you tomorrow.",
      skipFooter: false
    });
    expect(out).toEqual({ ok: true, text: `See you tomorrow. ${STOP_SUFFIX}` });
  });
});

describe("smsBodyPhysicalPresenceClaim", () => {
  it.each([
    // The incident itself: Maryam accepted the Compass Rose proposal and
    // was told "He is heading over now." for a remote agency, 2026-11-26.
    "You bet, Maryam. He is heading over now.",
    "I'm outside now, come to the door.",
    "I'll stop by tomorrow to drop off the paperwork.",
    "He's arriving now.",
    "We are heading over to your place.",
    "I'll be there at 3pm.",
    "He is coming to your house.",
    "I'm on my way!",
    // The one bare phrase: nothing but a person waits outside.
    "I'm waiting outside, come to the door.",
    // A courtesy "no" before the subject is not a negation: the bare
    // "waiting outside" pattern uses the same governed check as the
    // call-claim bare patterns (NCPO follow-up, Dec 6).
    "No worries, Amy is waiting outside.",
    // Generic person subjects, no name list needed (brief 3, fix 1).
    "Someone from our team is heading over now.",
    "Our technician is on the way!",
    // New claims (brief 3, fix 2).
    "He'll be right over.",
    "He will be at your office at 3.",
    // Will-be-there with a time or place cue (brief 3, fix 3).
    "We'll be there at 3.",
    "We'll be there tomorrow at 3.",
    "We'll be there in 20 minutes.",
    // "Outside" with an allowed follower (brief 4, fix 3): your, the
    // door, the house, the building, the gate, the front, now, or end.
    "I'm outside your house.",
    "He is outside the front gate.",
    "I'm outside the building.",
    "I'm outside.",
    "He is waiting outside the door.",
    // A "no" answering a question, set off by a comma, does not govern
    // the phrase: the visit claim still stands.
    "No, Amy is waiting outside.",
    // "Not just" is not a denial: the person IS waiting outside, so the
    // claim stands ("just" is deliberately not a filler word).
    "I'm not just waiting outside, I'm also on the phone.",
    // "Right now" after outside is a visit claim too (brief 6): "right"
    // is just an intensifier before "now".
    "I'm outside right now",
    "We're outside right now",
    "I'm outside right now, come to the door.",
    // "Will be over" / "going to be there" with a time or place cue
    // (brief 4, fix 4): at, in N minutes, tomorrow, today, there, to
    // your, shortly, soon.
    "We're going to be there at 9 tomorrow.",
    "He will be over there.",
    "He'll be over soon.",
    "He'll be over today.",
    "He'll be over to your place.",
    "We'll be there shortly."
  ])("claims a visit: %s", (body) => {
    expect(smsBodyPhysicalPresenceClaim(body)).toBe("physical_presence_claim");
  });

  it.each([
    // A bare first name only counts when the caller supplies it: the
    // worker passes the owner and team first names (brief 3, fix 1).
    // James is KYP's owner, so the worker passes "James" for KYP turns.
    ["James is on his way, he will be there in 20 minutes.", ["James"]],
    ["James is coming over this afternoon.", ["James"]],
    ["James will drop by later today.", ["James"]],
    ["Brian is heading over now.", ["Brian"]],
    ["Sarah is on her way to you.", ["Sarah"]]
  ])("claims a visit for a supplied name: %s", (body, personNames) => {
    expect(smsBodyPhysicalPresenceClaim(body, { personNames })).toBe("physical_presence_claim");
  });

  it.each([
    // The compliant move: the owner emails the proposal, nobody travels.
    "James will email the proposal over to you.",
    // A negation breaks the subject-anchored match by construction.
    "James is not heading over, he will email the proposal.",
    "He's not coming over.",
    // Virtual: a phone or video call is not in person.
    "James will be there on the Zoom call at 3pm.",
    "James will not be there in person, the call is on Zoom.",
    "I'll be there on the Zoom call at 3.",
    // Thing subjects never match: a proposal or a market is not a person.
    "Your proposal is on the way to your inbox.",
    "The market is heading over $500k.",
    "The package is on its way to you.",
    "The email is heading over to your inbox.",
    // The idiom is not a visit.
    "We fell head over heels for the new design.",
    // A negation before the bare phrase breaks it, like the anchored ones.
    "I'm not waiting outside, James will email the proposal.",
    // A negation that directly governs the bare phrase breaks it too.
    "Amy is not waiting outside.",
    // A negation that governs the bare phrase through filler words
    // (Bugbot, "Bare negation misses real denials"): "no one", "no
    // longer", "nobody" still deny the visit.
    "No one is waiting outside.",
    "Amy is no longer waiting outside.",
    "I am no longer waiting outside.",
    "No longer waiting outside, we will email instead.",
    "Nobody is waiting outside.",
    "No one will be waiting outside.",
    "I'm not really waiting outside.",
    "Someone from the team will follow up shortly.",
    // Will-be-there with no time or place cue is not a visit claim
    // (brief 3, fix 3).
    "We'll be there for you whenever you need us.",
    // "Outside" with a rejected follower (brief 4, fix 3): outside of,
    // outside our/the (hours, scope, area, budget) is not a visit.
    "We're outside our hours today, email us instead.",
    "We're outside our business hours today.",
    "We're outside the service area.",
    "That's outside of scope for this visit.",
    "We're outside our budget for this quarter.",
    "I'm outside the area, call me when you're ready.",
    "I'm outside of town this week.",
    // "Going to be there" with no time or place cue is reassurance, not
    // a visit (brief 4, fix 4).
    "We are going to be there for you whenever you need us.",
    // "Over budget / the quote / $" is a cost statement, not a visit,
    // even with a time word after it (brief 4, fix 4).
    "We will be over budget tomorrow.",
    "We'll be over the quote tomorrow.",
    "We'll be over $500 tomorrow.",
    // A bare first name with no supplied name list is not a person
    // subject: the hardcoded owner name is gone (brief 3, fix 1).
    "James is coming over this afternoon."
  ])("makes no claim: %s", (body) => {
    expect(smsBodyPhysicalPresenceClaim(body)).toBeNull();
  });

  it("ignores a supplied name that is blank or not a name, and still catches a valid one", () => {
    expect(
      smsBodyPhysicalPresenceClaim("Brian is heading over now.", {
        personNames: ["", "J.", "Brian"]
      })
    ).toBe("physical_presence_claim");
  });
});

describe("guardLeadOutboundSms with hasUpcomingBooking", () => {
  const biz = "biz-presence";
  const claim = "You bet, Maryam. He is heading over now.";

  it("refuses a presence claim when no booking exists", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+14167260345",
      body: claim,
      hasUpcomingBooking: false
    });
    expect(out).toEqual({ ok: false, reason: "physical_presence_claim" });
  });

  it("refuses a named visit claim when the caller supplies the name", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+14167260345",
      body: "Brian is heading over now.",
      hasUpcomingBooking: false,
      personNames: ["Brian"]
    });
    expect(out).toEqual({ ok: false, reason: "physical_presence_claim" });
  });

  it("refuses before the skipFooter early return, like a cut-off body", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+14167260345",
      body: claim,
      skipFooter: true,
      hasUpcomingBooking: false
    });
    expect(out).toEqual({ ok: false, reason: "physical_presence_claim" });
  });

  it("lets a claim through when a booking exists (the prompt line judges it)", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+14167260345",
      body: claim,
      hasUpcomingBooking: true
    });
    expect(out).toEqual({ ok: true, text: `${claim} ${STOP_SUFFIX}` });
  });

  it("fails open when the caller does not know the booking state", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+14167260345",
      body: claim
    });
    expect(out).toEqual({ ok: true, text: `${claim} ${STOP_SUFFIX}` });
  });

  it("a failed booking fetch leaves the guard off (unknown booking state)", async () => {
    // fetchContactBookingLine returns status "unknown" on its error paths;
    // the worker maps that to hasUpcomingBooking undefined, so the guard
    // must not refuse a claim it cannot verify (brief 3, fix 4).
    const out = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+14167260345",
      body: claim,
      hasUpcomingBooking: hasUpcomingBookingFromStatus("unknown")
    });
    expect(out).toEqual({ ok: true, text: `${claim} ${STOP_SUFFIX}` });
  });

  it("fails open when the calendar provider cannot answer (unsupported)", async () => {
    // A Google / Microsoft / CalDAV tenant's booking lookup never runs
    // (brief 4, fix 1): the contact-booking-context answers "unsupported",
    // the worker maps that to hasUpcomingBooking undefined, so the guard
    // must not refuse a claim it cannot verify. Hand case: a Google
    // calendar tenant, "Our tech is on the way", is not refused.
    const out = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+14167260345",
      body: "Our tech is on the way.",
      hasUpcomingBooking: hasUpcomingBookingFromStatus("unsupported")
    });
    expect(out).toEqual({ ok: true, text: `Our tech is on the way. ${STOP_SUFFIX}` });
  });

  it("refuses a claim on a successful empty answer (none)", async () => {
    // A Calendly tenant whose lookup ran and found nothing answers
    // "none": that IS a known no-booking state (brief 4, fix 1), so the
    // guard refuses. Hand case: "Our tech is on the way" is refused.
    const out = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+14167260345",
      body: "Our tech is on the way.",
      hasUpcomingBooking: hasUpcomingBookingFromStatus("none")
    });
    expect(out).toEqual({ ok: false, reason: "physical_presence_claim" });
  });

  it("lets a clean body through when no booking exists", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+14167260345",
      body: "James will email the proposal over to you.",
      hasUpcomingBooking: false
    });
    expect(out).toEqual({
      ok: true,
      text: `James will email the proposal over to you. ${STOP_SUFFIX}`
    });
  });

  it("still refuses a cut-off body before it checks for a presence claim", async () => {
    const out = await guardLeadOutboundSms(db({}), {
      businessId: biz,
      toE164: "+14167260345",
      body: "He is heading over, I am",
      hasUpcomingBooking: false
    });
    expect(out).toEqual({ ok: false, reason: "dangling_word" });
  });
});

describe("hasUpcomingBookingFromStatus", () => {
  it("maps booked and rescheduled to true", () => {
    expect(hasUpcomingBookingFromStatus("booked")).toBe(true);
    expect(hasUpcomingBookingFromStatus("rescheduled")).toBe(true);
  });

  it("maps a missing or canceled booking to false", () => {
    expect(hasUpcomingBookingFromStatus(null)).toBe(false);
    expect(hasUpcomingBookingFromStatus("canceled")).toBe(false);
  });

  it("maps an unknown booking state to undefined, so the guard fails open", () => {
    expect(hasUpcomingBookingFromStatus("unknown")).toBeUndefined();
  });

  it("maps an unsupported provider to undefined, so the guard fails open", () => {
    // Google / Microsoft / CalDAV: the booking lookup never runs, so
    // "unsupported" is not a known no-booking state (brief 4, fix 1).
    expect(hasUpcomingBookingFromStatus("unsupported")).toBeUndefined();
  });

  it("maps a successful empty answer to false, so the guard refuses", () => {
    // A supported provider that ran and found nothing answers "none":
    // that is a known no-booking state (brief 4, fix 1).
    expect(hasUpcomingBookingFromStatus("none")).toBe(false);
  });
});
