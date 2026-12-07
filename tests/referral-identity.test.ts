import { describe, expect, it, vi } from "vitest";
import {
  deliversSellerPhone,
  findRecentReferralRun,
  flowReferralOptions,
  isCoarsePostalAddress,
  isEmptyExtracted,
  isFoundStatusReveal,
  leadNoticeSkipReason,
  leadNoticeSlot,
  leadNoticeVar,
  mergeExtractedValue,
  normalizeReferralCity,
  normalizeReferralFirstName,
  normalizeReferralPrice,
  parseHomeLightAlertIdentity,
  priorLeadNoticeSent,
  referralDedupeDecision,
  triggeringAlertFromMessages,
  triggeringMessageText,
  realSellerPhone,
  reconcileNoPhoneClaim,
  referralIdFromText,
  referralIdFromVars,
  referralIdentityFromFields,
  referralIdentityFromVars,
  rememberReferralId,
  sameConfiguredReferral,
  sameReferralIdentity,
  teamPhoneSkipReason
} from "../supabase/functions/_shared/ai_flows/referral_identity";

const FIELDS = ["lead_first_name", "price", "city"] as const;
const GAIL = {
  lead_first_name: "Gail",
  price: "$250K",
  city: "Mesa, AZ"
};

function chain(result: { data?: unknown; error?: unknown }) {
  const query: Record<string, unknown> = {};
  const self = () => query;
  query.select = self;
  query.eq = self;
  query.gte = self;
  query.not = self;
  query.limit = self;
  query.maybeSingle = () => Promise.resolve(result);
  query.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return query;
}

function db(script: Array<{ data?: unknown; error?: unknown } | "throw">) {
  const queue = [...script];
  return {
    from() {
      const next = queue.shift();
      if (next === "throw") throw new Error("db down");
      return chain(next ?? { data: [] });
    }
  };
}

describe("contact merge", () => {
  it("treats blank and sentinel strings as empty", () => {
    expect(isEmptyExtracted(undefined)).toBe(true);
    for (const value of ["", " none ", "n/a", "NA", "null", "unknown"]) {
      expect(isEmptyExtracted(value)).toBe(true);
    }
    expect(isEmptyExtracted("+16025550100")).toBe(false);
  });

  it("treats a city and ZIP as coarse and a street as specific", () => {
    expect(isCoarsePostalAddress("")).toBe(true);
    expect(isCoarsePostalAddress("none")).toBe(true);
    expect(isCoarsePostalAddress("Mesa, AZ 85205")).toBe(true);
    expect(isCoarsePostalAddress("85205-1234")).toBe(true);
    expect(isCoarsePostalAddress("123 Main St, Mesa, AZ 85205")).toBe(false);
    expect(isCoarsePostalAddress("PO Box 12, Mesa, AZ 85205")).toBe(false);
    expect(isCoarsePostalAddress("85205")).toBe(true);
    expect(isCoarsePostalAddress("Florence, AZ 85132")).toBe(true);
    expect(isCoarsePostalAddress("12357 N Hohokam Rd, Florence, AZ 85132")).toBe(false);
    expect(isCoarsePostalAddress("123456 N Hohokam Rd, Florence, AZ 85132")).toBe(false);
    expect(isCoarsePostalAddress("123 Main St Unit 4B, Mesa, AZ 85205")).toBe(false);
    expect(isCoarsePostalAddress("12357 N Hohokam Rd")).toBe(false);
    expect(isCoarsePostalAddress("85142 AZ")).toBe(true);
    expect(isCoarsePostalAddress("85213, AZ")).toBe(true); // pragma: allowlist secret
    expect(isCoarsePostalAddress("85213,AZ")).toBe(true); // pragma: allowlist secret
    expect(isCoarsePostalAddress("123 Main St, 85213, AZ")).toBe(false);
    expect(isCoarsePostalAddress("Florence 85132")).toBe(true);
    expect(isCoarsePostalAddress("Florence, 85132")).toBe(true);
    expect(isCoarsePostalAddress("Florence, Arizona 85132")).toBe(true);
    expect(isCoarsePostalAddress("Florence, AZ, 85132")).toBe(true);
    expect(isCoarsePostalAddress("Florence AZ 85132 USA")).toBe(true);
  });

  it("keeps a real phone and a street, and lets found replace missing", () => {
    expect(mergeExtractedValue("lead_phone", "+16025550100", "none", false)).toBe("+16025550100");
    expect(mergeExtractedValue("lead_phone", "none", "+16025550100", true)).toBe("+16025550100");
    expect(mergeExtractedValue("lead_phone", "+16025550100", "+16025550199", true)).toBe("+16025550100");
    expect(mergeExtractedValue("lead_email", "", "a@b.com", false)).toBe("a@b.com");
    expect(
      mergeExtractedValue("lead_address", "Mesa, AZ 85205", "123 Main St, Mesa, AZ 85205", true)
    ).toBe("123 Main St, Mesa, AZ 85205");
    expect(
      mergeExtractedValue("lead_address", "123 Main St, Mesa, AZ 85205", "Mesa, AZ 85205", false)
    ).toBe("123 Main St, Mesa, AZ 85205");
    expect(
      mergeExtractedValue("lead_address", "1 First St", "2 Second St", true)
    ).toBe("1 First St");
    expect(mergeExtractedValue("lead_address", "1 First St", "2 Second St", false)).toBe("2 Second St");
    expect(mergeExtractedValue("lead_address", "Mesa, AZ 85205", "Tempe, AZ 85281", false)).toBe(
      "Tempe, AZ 85281"
    );
    expect(mergeExtractedValue("contact_status", "missing", "found", true)).toBe("found");
    expect(mergeExtractedValue("cr1_status", "found", "missing", true)).toBe("found");
    expect(mergeExtractedValue("cr1_status", "found", "missing", false)).toBe("missing");
    expect(mergeExtractedValue("lead_notes", "keep me", "newer", true)).toBe("keep me");
    expect(mergeExtractedValue("lead_notes", "", "newer", true)).toBe("newer");
    expect(mergeExtractedValue("lead_phone", undefined, "none", false)).toBe("none");
  });
});

describe("referral identity", () => {
  it("normalizes the three alert fields", () => {
    expect(normalizeReferralPrice("")).toBe("");
    expect(normalizeReferralPrice("nope")).toBe("");
    expect(normalizeReferralPrice("$250K")).toBe("250000");
    expect(normalizeReferralPrice("$1.5M")).toBe("1500000");
    expect(normalizeReferralPrice("$429,000")).toBe("429000");
    expect(normalizeReferralPrice("9".repeat(400))).toBe("");
    expect(normalizeReferralCity("Mesa, AZ")).toBe("mesa");
    expect(normalizeReferralCity("  San  Jose! ")).toBe("san jose");
    expect(normalizeReferralFirstName("Gail D.")).toBe("gail");
    expect(normalizeReferralFirstName("O'Brien Jones")).toBe("o'brien");
    expect(normalizeReferralFirstName("")).toBe("");
  });

  it("reads the identity from vars or from the alert text", () => {
    expect(referralIdentityFromVars(null)).toBeNull();
    expect(referralIdentityFromVars({ lead_first_name: "Gail" })).toBeNull();
    expect(referralIdentityFromVars(GAIL)?.key).toBe("gail|250000|mesa");
    expect(referralIdentityFromFields(null, FIELDS)).toBeNull();
    expect(referralIdentityFromFields(GAIL, [])).toBeNull();
    expect(referralIdentityFromFields({ note: "  Hello  " }, ["note"])?.key).toBe("hello");
    expect(referralIdentityFromFields({ lead_phone: 12 }, ["lead_phone"])).toBeNull();
    expect(referralIdentityFromFields({ lead_address: "Mesa, AZ" }, ["lead_address"])).toBeNull();
    expect(referralIdentityFromFields({ lead_email: "none" }, ["lead_email"])).toBeNull();
    expect(referralIdentityFromFields({ lead_address: "123 Main St, Mesa, AZ" }, ["lead_address"])?.key).toContain(
      "123 main"
    );
    expect(
      referralIdentityFromFields({ asking_price: "$10K", home_city: "Mesa, AZ" }, [
        "asking_price",
        "home_city"
      ])?.key
    ).toBe("10000|mesa");
    expect(
      parseHomeLightAlertIdentity("HomeLight: Ann $10K seller in 85205")
    ).toBeNull();
    expect(parseHomeLightAlertIdentity(null)).toBeNull();
    expect(parseHomeLightAlertIdentity("   ")).toBeNull();
    expect(parseHomeLightAlertIdentity("hello")).toBeNull();
    expect(
      parseHomeLightAlertIdentity("New HomeLight Referral: Gail D. - $250K seller in Mesa, AZ")?.key
    ).toBe("gail|250000|mesa");
    expect(
      parseHomeLightAlertIdentity("HomeLight Referral: Dan M. - $1.2M buyer in Queen Creek")?.key
    ).toBe("dan|1200000|queen creek");
    const a = referralIdentityFromVars(GAIL);
    const b = parseHomeLightAlertIdentity(
      "New HomeLight Referral: Gail D. - $250K seller in Mesa, AZ"
    );
    expect(sameReferralIdentity(a, b)).toBe(true);
    expect(sameReferralIdentity(a, null)).toBe(false);
    expect(sameReferralIdentity(null, null)).toBe(false);
    expect(sameReferralIdentity(a, referralIdentityFromVars({ ...GAIL, city: "Tempe" }))).toBe(false);
  });
});

describe("triggering SMS identity", () => {
  const TIM =
    "New HomeLight Referral: Tim K. - $495K seller in Mesa, AZ https://hmlt.co/tim";
  const JAVIER =
    "New HomeLight Referral: Javier M. - $422K seller in Mesa, AZ https://hmlt.co/javier";
  const WINDOW = `${TIM}\n${JAVIER}`;
  const JAVIER_URL = "https://hmlt.co/javier";

  it("keeps the message that carries the triggering link, not the older alert", () => {
    expect(triggeringAlertFromMessages([], null)).toBe("");
    expect(triggeringAlertFromMessages([{ text: "a" }, { text: "b" }], null)).toBe("a\nb");
    expect(triggeringAlertFromMessages([{ text: TIM }, { text: JAVIER }], JAVIER_URL)).toBe(JAVIER);
    expect(
      triggeringAlertFromMessages(
        [
          { text: "noise" },
          { text: "https://hmlt.co/tim" },
          { text: "https://hmlt.co/javier" }
        ],
        JAVIER_URL
      )
    ).toBe("https://hmlt.co/javier");
    const textHalf = "New HomeLight Referral: Javier M. - $422K seller in Mesa, AZ";
    expect(
      triggeringAlertFromMessages(
        [
          { text: textHalf },
          { text: "see https://hmlt.co/javier again" },
          { text: "https://hmlt.co/javier" }
        ],
        JAVIER_URL
      )
    ).toBe(`${textHalf}\nsee https://hmlt.co/javier again\nhttps://hmlt.co/javier`);
    const timOnly = "New HomeLight Referral: Tim K. - $495K seller in Mesa, AZ";
    const burst = 1_700_000_000_000;
    expect(
      triggeringAlertFromMessages(
        [
          { text: timOnly, atMs: burst },
          { text: "https://hmlt.co/javier", atMs: burst + 6 * 60_000 }
        ],
        JAVIER_URL
      )
    ).toBe("https://hmlt.co/javier");
    expect(
      triggeringAlertFromMessages(
        [
          { text: textHalf, atMs: burst },
          { text: "https://hmlt.co/javier", atMs: burst + 2_000 }
        ],
        JAVIER_URL
      )
    ).toBe(`${textHalf}\nhttps://hmlt.co/javier`);
    expect(
      triggeringAlertFromMessages(
        [{ text: JAVIER }, { text: "thanks" }],
        JAVIER_URL
      )
    ).toBe(JAVIER);
    expect(
      triggeringAlertFromMessages(
        [{ text: "hello" }, { text: "https://other.example/x" }],
        "https://missing.example/z"
      )
    ).toBe("hello\nhttps://other.example/x");
  });

  it("slices a stored window to the newest link when messageText was not saved", () => {
    expect(triggeringMessageText(null)).toBe("");
    expect(triggeringMessageText()).toBe("");
    expect(triggeringMessageText({ messageText: "  Javier only  ", windowText: WINDOW, url: JAVIER_URL })).toBe(
      "Javier only"
    );
    expect(triggeringMessageText({ messageText: 1, windowText: "hello" })).toBe("hello");
    expect(triggeringMessageText({ messageText: "  ", windowText: "hello" })).toBe("hello");
    expect(triggeringMessageText({ windowText: 12 })).toBe("");
    expect(triggeringMessageText({ windowText: "   " })).toBe("");
    expect(triggeringMessageText({ windowText: "hello", url: 4 })).toBe("hello");
    expect(triggeringMessageText({ windowText: "hello", url: "  " })).toBe("hello");
    expect(
      triggeringMessageText({ windowText: "see https://hmlt.co/only", url: "https://hmlt.co/only" })
    ).toBe("see https://hmlt.co/only");
    expect(
      triggeringMessageText({
        windowText: "https://hmlt.co/old\nhttps://hmlt.co/new",
        url: "https://hmlt.co/old"
      })
    ).toBe("https://hmlt.co/old\nhttps://hmlt.co/new");
    expect(triggeringMessageText({ windowText: WINDOW, url: JAVIER_URL })).toBe(JAVIER);
    expect(
      triggeringMessageText({
        windowText: "https://hmlt.co/a. https://hmlt.co/a\nhttps://hmlt.co/b",
        url: "https://hmlt.co/b"
      })
    ).toBe("https://hmlt.co/b");
    const sameLine =
      "New HomeLight Referral: Tim K. - $495K seller in Mesa, AZ https://hmlt.co/tim New HomeLight Referral: Javier M. - $422K seller in Mesa, AZ https://hmlt.co/javier";
    expect(triggeringMessageText({ windowText: sameLine, url: JAVIER_URL })).toBe(
      "New HomeLight Referral: Javier M. - $422K seller in Mesa, AZ https://hmlt.co/javier"
    );
    const repeated = "https://hmlt.co/tim https://hmlt.co/javier https://hmlt.co/tim";
    expect(triggeringMessageText({ windowText: repeated, url: JAVIER_URL })).toBe(
      "https://hmlt.co/javier https://hmlt.co/tim"
    );
    const quoted = [
      "https://hmlt.co/tim",
      "New HomeLight Referral: Javier M. - $422K seller in Mesa, AZ https://hmlt.co/javier",
      "quoted https://hmlt.co/tim and the rest of a different note"
    ].join("\n");
    expect(triggeringMessageText({ windowText: quoted, url: JAVIER_URL })).toBe(
      "New HomeLight Referral: Javier M. - $422K seller in Mesa, AZ https://hmlt.co/javier"
    );
  });

  it("does not cancel the second back-to-back alert as a duplicate of the first", async () => {
    const trigger = { windowText: WINDOW, url: JAVIER_URL };
    const javierVars = { lead_first_name: "Javier", price: "$422K", city: "Mesa" };
    const timVars = { lead_first_name: "Tim", price: "$495K", city: "Mesa" };
    const kept = referralDedupeDecision({ vars: javierVars, fields: FIELDS, trigger });
    expect(kept.mismatch).toBe(false);
    expect(kept.identity?.key).toBe("javier|422000|mesa");
    expect(kept.triggeringKey).toBe("javier|422000|mesa");
    expect(parseHomeLightAlertIdentity(WINDOW)?.key).toBe("tim|495000|mesa");

    const timRun = {
      id: "tim-run",
      created_at: "2026-12-07T15:10:00.000Z",
      context: { vars: timVars }
    };
    const lookup = {
      businessId: "b",
      flowId: "f",
      fields: FIELDS,
      windowMinutes: 720,
      createdBefore: "2026-12-07T16:00:00.000Z"
    };
    expect(
      await findRecentReferralRun(db([{ data: [timRun] }]), { ...lookup, identity: kept.identity })
    ).toBe(false);
    expect(
      await findRecentReferralRun(db([{ data: [timRun] }]), {
        ...lookup,
        identity: parseHomeLightAlertIdentity(WINDOW)
      })
    ).toBe(true); // pragma: allowlist secret

    const poisoned = referralDedupeDecision({ vars: timVars, fields: FIELDS, trigger });
    expect(poisoned.mismatch).toBe(true); // pragma: allowlist secret
    expect(poisoned.identity).toBeNull();
    expect(poisoned.referralId).toBe("");
    expect(poisoned.extractedKey).toBe("tim|495000|mesa");
    expect(
      await findRecentReferralRun(db([{ data: [timRun] }]), { ...lookup, identity: poisoned.identity })
    ).toBe(false);
  });

  it("treats a referral id or a name that is not in the triggering message as a disagreement", () => {
    const javierText = "New HomeLight Referral: Javier M. - $422K seller in Mesa, AZ";
    const priceOff = referralDedupeDecision({
      vars: { lead_first_name: "Javier", price: "$495K", city: "Mesa" },
      fields: FIELDS,
      trigger: { messageText: javierText }
    });
    expect(priceOff.mismatch).toBe(true); // pragma: allowlist secret
    expect(priceOff.identity).toBeNull();

    const idsDiffer = referralDedupeDecision({
      vars: {
        lead_first_name: "Javier",
        price: "$422K",
        city: "Mesa",
        referral_id: "11111"
      },
      fields: FIELDS,
      trigger: { messageText: javierText, url: "https://x.test/r?referralId=22222" }
    });
    expect(idsDiffer.mismatch).toBe(true); // pragma: allowlist secret
    expect(idsDiffer.referralId).toBe("");

    const idsAgree = referralDedupeDecision({
      vars: {
        lead_first_name: "Javier",
        price: "$422K",
        city: "Mesa",
        referral_id: "22222"
      },
      fields: FIELDS,
      trigger: { messageText: javierText, url: "https://x.test/r?referralId=22222" }
    });
    expect(idsAgree.mismatch).toBe(false);
    expect(idsAgree.referralId).toBe("22222");

    const idFromText = referralDedupeDecision({
      vars: { lead_first_name: "Javier", price: "$422K", city: "Mesa" },
      fields: FIELDS,
      trigger: { messageText: `${javierText} referralId=33333`, url: "https://hmlt.co/javier" }
    });
    expect(idFromText.mismatch).toBe(false);
    expect(idFromText.referralId).toBe("33333");

    const idFromVars = referralDedupeDecision({
      vars: {
        lead_first_name: "Javier",
        price: "$422K",
        city: "Mesa",
        referral_id: "44444"
      },
      fields: FIELDS,
      trigger: { messageText: javierText, url: "https://hmlt.co/javier" }
    });
    expect(idFromVars.mismatch).toBe(false);
    expect(idFromVars.referralId).toBe("44444");

    const nameOnly = referralDedupeDecision({
      vars: { lead_first_name: "Tim", price: "$495K", city: "Mesa" },
      fields: FIELDS,
      trigger: { messageText: "New HomeLight note with no price" }
    });
    expect(nameOnly.mismatch).toBe(true); // pragma: allowlist secret

    const namePresent = referralDedupeDecision({
      vars: { lead_first_name: "Tim", price: "$495K", city: "Mesa" },
      fields: FIELDS,
      trigger: { messageText: "tim called" }
    });
    expect(namePresent.mismatch).toBe(false);
    expect(namePresent.identity?.key).toBe("tim|495000|mesa");

    const linkOnly = referralDedupeDecision({
      vars: { lead_first_name: "Javier", price: "$422K", city: "Mesa" },
      fields: FIELDS,
      trigger: { messageText: "https://hmlt.co/javier", url: "https://hmlt.co/javier" }
    });
    expect(linkOnly.mismatch).toBe(false);
    expect(linkOnly.identity?.key).toBe("javier|422000|mesa");

    const fromVars = referralDedupeDecision({ vars: GAIL, fields: FIELDS });
    expect(fromVars.mismatch).toBe(false);
    expect(fromVars.identity?.key).toBe("gail|250000|mesa");
    expect(fromVars.referralId).toBe("");

    const numericUrl = referralDedupeDecision({
      vars: { lead_first_name: "Javier", price: "$422K", city: "Mesa" },
      fields: FIELDS,
      trigger: { messageText: javierText, url: 4 }
    });
    expect(numericUrl.mismatch).toBe(false);
    expect(numericUrl.referralId).toBe("");

    const otherFields = referralDedupeDecision({
      vars: { note: "Hello" },
      fields: ["note"],
      trigger: { windowText: WINDOW, url: JAVIER_URL }
    });
    expect(otherFields.mismatch).toBe(false);
    expect(otherFields.identity?.key).toBe("hello");

    const textOnly = referralDedupeDecision({
      vars: {},
      fields: FIELDS,
      trigger: { messageText: javierText }
    });
    expect(textOnly.mismatch).toBe(false);
    expect(textOnly.identity?.key).toBe("javier|422000|mesa");

    const noText = referralDedupeDecision({
      vars: GAIL,
      fields: FIELDS,
      trigger: { windowText: "" }
    });
    expect(noText.mismatch).toBe(false);
    expect(noText.identity?.key).toBe("gail|250000|mesa");

    const neither = referralDedupeDecision({
      vars: {},
      fields: FIELDS,
      trigger: { messageText: "hello" }
    });
    expect(neither.mismatch).toBe(false);
    expect(neither.identity).toBeNull();
    expect(neither.referralId).toBe("");
  });

  it("reads a prior run as the alert that started it when stored vars name someone else", async () => {
    const poisoned = {
      id: "poisoned",
      created_at: "2026-12-07T15:16:00.000Z",
      context: {
        vars: { lead_first_name: "Tim", price: "$495K", city: "Mesa" },
        trigger: { messageText: JAVIER, url: JAVIER_URL }
      }
    };
    const agreed = {
      id: "agreed",
      created_at: "2026-12-07T15:16:00.000Z",
      context: {
        vars: { lead_first_name: "Javier", price: "$422K", city: "Mesa" },
        trigger: { messageText: JAVIER }
      }
    };
    const lookup = {
      businessId: "b",
      flowId: "f",
      fields: FIELDS,
      windowMinutes: 720,
      createdBefore: "2026-12-07T18:00:00.000Z"
    };
    const javier = referralIdentityFromVars({
      lead_first_name: "Javier",
      price: "$422K",
      city: "Mesa"
    });
    const tim = referralIdentityFromVars({ lead_first_name: "Tim", price: "$495K", city: "Mesa" });
    expect(
      await findRecentReferralRun(db([{ data: [poisoned] }]), { ...lookup, identity: javier })
    ).toBe(true); // pragma: allowlist secret
    expect(
      await findRecentReferralRun(db([{ data: [poisoned] }]), { ...lookup, identity: tim })
    ).toBe(false);
    expect(
      await findRecentReferralRun(db([{ data: [agreed] }]), { ...lookup, identity: javier })
    ).toBe(true); // pragma: allowlist secret
    expect(
      sameConfiguredReferral(
        {
          id: "two-ids",
          context: {
            vars: {},
            trigger: {
              url: "https://hmlt.co/b",
              windowText: "referralId=11111 https://hmlt.co/a\nreferralId=22222 https://hmlt.co/b"
            }
          }
        },
        { identity: null, fields: FIELDS, referralId: "22222" }
      )
    ).toBe(true); // pragma: allowlist secret
  });
});

describe("findRecentReferralRun", () => {
  const identity = referralIdentityFromVars(GAIL);

  it("fails open without an identity, a window, or a readable clock", async () => {
    const supabase = db([]);
    expect(
      await findRecentReferralRun(supabase, {
        businessId: "b",
        flowId: "f",
        identity: null,
        fields: FIELDS,
        windowMinutes: 720
      })
    ).toBe(false);
    expect(
      await findRecentReferralRun(supabase, {
        businessId: "b",
        flowId: "f",
        identity,
        fields: [],
        windowMinutes: 720
      })
    ).toBe(false);
    expect(
      await findRecentReferralRun(supabase, {
        businessId: "b",
        flowId: "f",
        identity,
        fields: FIELDS,
        windowMinutes: 0
      })
    ).toBe(false);
    expect(
      await findRecentReferralRun(db([{ error: { message: "no" } }]), {
        businessId: "b",
        flowId: "f",
        identity,
        fields: FIELDS,
        windowMinutes: 720,
        excludeRunId: "self"
      })
    ).toBe(false);
    expect(
      await findRecentReferralRun(db([{ data: {} }]), {
        businessId: "b",
        flowId: "f",
        identity,
        fields: FIELDS,
        windowMinutes: 720,
        excludeRunId: "self"
      })
    ).toBe(false);
    expect(
      await findRecentReferralRun(db([{ data: null }]), {
        businessId: "b",
        flowId: "f",
        identity,
        fields: FIELDS,
        windowMinutes: 720,
        excludeRunId: "self"
      })
    ).toBe(false);
  });

  it("matches an earlier run for the same name, price, and city", async () => {
    const supabase = db([
      { data: { created_at: "2026-10-24T18:00:00.000Z" } },
      {
        data: [
          { id: "self", created_at: "2026-10-24T18:00:00.000Z", context: { vars: GAIL } },
          {
            id: "later",
            created_at: "2026-10-24T19:00:00.000Z",
            context: { vars: GAIL }
          },
          {
            id: "test",
            created_at: "2026-10-24T12:00:00.000Z",
            context: { trigger: { test_mode: true }, vars: GAIL }
          },
          {
            id: "quoted-test",
            created_at: "2026-10-24T12:00:00.000Z",
            context: { trigger: { test_mode: "true" }, vars: GAIL }
          },
          {
            id: "other",
            created_at: "2026-10-24T12:00:00.000Z",
            context: { vars: { ...GAIL, city: "Tempe" } }
          },
          {
            id: "from-text",
            created_at: "2026-10-24T11:00:00.000Z",
            context: {
              trigger: {
                windowText: "New HomeLight Referral: Gail D. - $250K seller in Mesa, AZ"
              },
              vars: {}
            }
          },
          { context: { vars: GAIL } },
          { id: "bare", created_at: "2026-10-24T09:00:00.000Z" },
          {
            id: "no-clock",
            context: { trigger: { windowText: 12 }, vars: {} }
          }
        ]
      }
    ]);
    expect(
      await findRecentReferralRun(supabase, {
        businessId: "b",
        flowId: "f",
        identity,
        fields: FIELDS,
        windowMinutes: 720,
        excludeRunId: "self"
      })
    ).toBe(true);
  });

  it("uses a caller-supplied instant and ignores a non-HomeLight field set's alert text", async () => {
    const supabase = db([
      {
        data: [
          {
            id: "earlier",
            created_at: "2026-10-24T10:00:00.000Z",
            context: {
              trigger: { windowText: "New HomeLight Referral: Gail D. - $250K seller in Mesa, AZ" },
              vars: {}
            }
          }
        ]
      }
    ]);
    expect(
      await findRecentReferralRun(supabase, {
        businessId: "b",
        flowId: "f",
        identity: referralIdentityFromFields({ lead_phone: "+16025550100" }, ["lead_phone"]),
        fields: ["lead_phone"],
        windowMinutes: 720,
        createdBefore: "2026-10-24T18:00:00.000Z"
      })
    ).toBe(false);
  });

  it("still scans a row that has no vars, no clock, or a non-text alert", async () => {
    expect(
      await findRecentReferralRun(
        db([
          { data: { created_at: "2026-10-24T18:00:00.000Z" } },
          {
            data: [
              { id: "bare", created_at: "2026-10-24T09:00:00.000Z" },
              {
                id: "text-num",
                created_at: "2026-10-24T09:30:00.000Z",
                context: { trigger: { windowText: 12 }, vars: {} }
              },
              { id: "no-clock", context: { vars: { city: "Tempe" } } }
            ]
          }
        ]),
        {
          businessId: "b",
          flowId: "f",
          identity,
          fields: FIELDS,
          windowMinutes: 720,
          excludeRunId: "self"
        }
      )
    ).toBe(false);
  });

  it("fails open when the run list is empty", async () => {
    expect(
      await findRecentReferralRun(db([{ data: null }]), {
        businessId: "b",
        flowId: "f",
        identity,
        fields: FIELDS,
        windowMinutes: 720,
        createdBefore: "2026-10-24T18:00:00.000Z"
      })
    ).toBe(false);
  });

  it("matches inside the window when the caller does not name a run", async () => {
    expect(
      await findRecentReferralRun(
        db([{ data: [{ id: "earlier", created_at: "2026-10-24T10:00:00.000Z", context: { vars: GAIL } }] }]),
        {
          businessId: "b",
          flowId: "f",
          identity,
          fields: FIELDS,
          windowMinutes: 720
        }
      )
    ).toBe(true);
  });

  it("fails open when the lookup errors or throws", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      await findRecentReferralRun(
        db([{ data: { created_at: "2026-10-24T18:00:00.000Z" } }, { error: { message: "nope" } }]),
        {
          businessId: "b",
          flowId: "f",
          identity,
          fields: FIELDS,
          windowMinutes: 720,
          excludeRunId: "self"
        }
      )
    ).toBe(false);
    expect(
      await findRecentReferralRun(db(["throw"]), {
        businessId: "b",
        flowId: "f",
        identity,
        fields: FIELDS,
        windowMinutes: 720,
        createdBefore: "2026-10-24T18:00:00.000Z"
      })
    ).toBe(false);
    err.mockRestore();
  });

  it("uses the HomeLight referral id as the primary key inside the window", async () => {
    expect(referralIdFromText("")).toBe("");
    expect(referralIdFromText("none")).toBe("");
    expect(referralIdFromText("https://agent.homelight.com/referrals?referralId=482910")).toBe("482910");
    expect(referralIdFromText("482910")).toBe("482910");
    expect(referralIdFromText("1234")).toBe("");
    expect(referralIdFromText("referralId=11111 and referralId=11111")).toBe("11111");
    expect(referralIdFromText("referralId=11111 referralId=22222")).toBe("");
    expect(
      referralIdFromText(
        '<a href="?referralId=11111"></a><a href="?referralId=22222"></a>'
      )
    ).toBe("");
    expect(referralIdFromVars(null)).toBe("");
    expect(referralIdFromVars({ referral_id: "none" })).toBe("");
    expect(referralIdFromVars({ referralId: "482910" })).toBe("482910");
    expect(referralIdFromVars({ homelight_referral_id: "482910" })).toBe("482910");
    expect(referralIdFromVars({ leadUrl: "https://x.test/r?referralId=998877" })).toBe("998877");
    const vars: Record<string, unknown> = { referral_id: "11111" };
    expect(rememberReferralId(vars, ["https://x.test?referralId=22222"])).toBe("");
    const empty: Record<string, unknown> = {};
    expect(rememberReferralId(empty, [null, "none", "https://x.test?referralId=33333"])).toBe("33333");
    expect(empty.referral_id).toBe("33333");
    expect(rememberReferralId({}, ["no id here"])).toBe("");
    const listHtml =
      '<div data-test="referralsList-row"><a href="/r?referralId=11111"></a></div>' +
      '<div data-test="referralsList-row"><a href="/r?referralId=22222"></a></div>';
    expect(rememberReferralId({}, [listHtml])).toBe("");
    expect(
      rememberReferralId({}, [
        "https://agent.homelight.com/referrals/page/1",
        "Brad referralId=11111",
        listHtml
      ])
    ).toBe("");
    const fromUrl: Record<string, unknown> = {};
    expect(
      rememberReferralId(fromUrl, ["https://agent.homelight.com/r?referralId=44444", listHtml])
    ).toBe("44444");
    expect(fromUrl.referral_id).toBe("44444");
    expect(rememberReferralId({}, ["referralId=11111", "referralId=22222"])).toBe("");
    expect(rememberReferralId({}, [" 555555 "])).toBe("555555");
    expect(rememberReferralId({}, ["alert referralId=77777"])).toBe("77777");
    expect(rememberReferralId({}, ["referralId=11111 and referralId=11111"])).toBe("11111");
    expect(rememberReferralId({}, [""])).toBe("");

    const heather = {
      id: "ffa8dd0a",
      created_at: "2026-10-10T16:00:00.000Z",
      context: {
        vars: { lead_email: "none", lead_address: "Mesa, AZ", lead_first_name: "Heather", price: "$300K", city: "Mesa" },
        trigger: { url: "https://hmlt.co/old" }
      }
    };
    const bradIdentity = referralIdentityFromVars({
      lead_first_name: "Brad",
      price: "$410K",
      city: "Mesa, AZ"
    });
    expect(
      sameConfiguredReferral(heather, { identity: bradIdentity, fields: FIELDS, referralId: "55555" })
    ).toBe(false);
    expect(
      sameConfiguredReferral(
        {
          id: "same",
          context: { vars: { referral_id: "55555", lead_first_name: "Someone", price: "$1", city: "Tempe" } }
        },
        { identity: bradIdentity, fields: FIELDS, referralId: "55555" }
      )
    ).toBe(true);
    expect(
      sameConfiguredReferral(
        { id: "url", context: { trigger: { url: "https://x.test/r?referralId=55555" }, vars: {} } },
        { identity: null, fields: FIELDS, referralId: "55555" }
      )
    ).toBe(true);
    expect(
      sameConfiguredReferral(
        { id: "text", context: { trigger: { windowText: "referralId=55555" }, vars: {} } },
        { identity: null, fields: FIELDS, referralId: "55555" }
      )
    ).toBe(true);
    expect(sameConfiguredReferral(heather, { identity: null, fields: FIELDS })).toBe(false);
    expect(
      sameConfiguredReferral(
        { id: "other-id", context: { vars: { ...GAIL, referral_id: "99999" } } },
        { identity: referralIdentityFromVars(GAIL), fields: FIELDS, referralId: "55555" }
      )
    ).toBe(false);

    expect(
      await findRecentReferralRun(
        db([
          {
            data: [
              heather,
              {
                id: "same-id",
                created_at: "2026-10-24T15:00:00.000Z",
                context: { vars: { referralId: "55555", lead_first_name: "Other", price: "$1", city: "Tempe" } }
              }
            ]
          }
        ]),
        {
          businessId: "b",
          flowId: "f",
          identity: null,
          fields: FIELDS,
          windowMinutes: 720,
          createdBefore: "2026-10-24T18:00:00.000Z",
          referralId: "55555"
        }
      )
    ).toBe(true);
  });
});

describe("lead notices", () => {
  it("names one slot per kind of text", () => {
    expect(leadNoticeSlot({ type: "route_to_team" })).toBe("team_offer");
    expect(leadNoticeSlot({ type: "notify_owner", message: "hello" })).toBe(
      leadNoticeSlot({ type: "notify_lead_owner", message: "hello" })
    );
    expect(leadNoticeSlot({ type: "notify_owner" })).toMatch(/^tn_/);
    expect(leadNoticeSlot({ type: "send_email", to: "amy@example.com" })).toMatch(/^em_/);
    expect(leadNoticeSlot({ type: "send_sms", to: "{{vars.lead_phone}}", body: "intro" })).toBe("lead_sms");
    expect(leadNoticeSlot({ type: "send_sms", to: "{{vars.lead_email}}", body: "intro" })).toBe("lead_sms");
    expect(leadNoticeSlot({ type: "send_sms", toAgentName: "Dave", body: "card" })).toMatch(/^ts_/);
    expect(leadNoticeSlot({ type: "send_sms", toAgentName: "Dave" })).toMatch(/^ts_/);
    expect(leadNoticeSlot({ type: "send_sms", to: "{{vars.claimed_agent_phone}}", body: "card" })).toMatch(
      /^ts_/
    );
    expect(leadNoticeSlot({ type: "send_sms", to: "+16025550100", body: "other" })).toMatch(/^ts_/);
    expect(leadNoticeSlot({ type: "send_sms", to: "+16025550100" })).toMatch(/^ts_/);
    expect(leadNoticeSlot({ type: "send_email" })).toMatch(/^em_/);
    expect(leadNoticeSlot({ type: "send_email", to: "{{vars.lead_email}}", subject: "Hi", body: "x" })).toBe(
      "lead_email"
    );
    expect(leadNoticeSlot({ type: "send_email", to: "{{vars.lead_phone}}", subject: "Hi", body: "x" })).toBe(
      "lead_email"
    );
    expect(leadNoticeSlot({ type: "send_email", to: "amy@example.com", subject: "QT", body: "x" })).toMatch(
      /^em_/
    );
    expect(leadNoticeSlot({ type: "sleep" })).toBeNull();
    expect(leadNoticeSlot({})).toBeNull();
    expect(leadNoticeVar("team_offer")).toBe("sent_team_offer");
    expect(leadNoticeVar("x".repeat(80)).length).toBe(48);
  });

  it("skips a repeat and still resumes the step that sent it", () => {
    expect(leadNoticeSkipReason({ slot: null, stepId: "a", stamped: "b", priorRunSent: true })).toBeNull();
    expect(
      leadNoticeSkipReason({ slot: "team_offer", stepId: "route", stamped: "route", priorRunSent: true })
    ).toBeNull();
    expect(
      leadNoticeSkipReason({ slot: "team_offer", stepId: "route2", stamped: "route", priorRunSent: false })
    ).toBe("already_sent_this_run");
    expect(
      leadNoticeSkipReason({ slot: "team_offer", stepId: "route", stamped: "  ", priorRunSent: false })
    ).toBeNull();
    expect(
      leadNoticeSkipReason({ slot: "team_offer", stepId: "route", stamped: "", priorRunSent: true })
    ).toBe("already_sent_prior_run");
    expect(
      leadNoticeSkipReason({ slot: "lead_sms", stepId: "lead_sms", stamped: undefined, priorRunSent: false })
    ).toBeNull();
  });

  it("rewrites a no-phone claim once any source has a phone", () => {
    expect(reconcileNoPhoneClaim("", { lead_phone: "+16025550100" })).toBe("");
    expect(reconcileNoPhoneClaim("the card is here", { lead_phone: "+16025550100" })).toBe(
      "the card is here"
    );
    expect(reconcileNoPhoneClaim("no phone", null)).toBe("no phone");
    expect(reconcileNoPhoneClaim("no phone", { lead_phone: "none" })).toBe("no phone");
    const blob = [
      "no phone after four checks",
      "no phone or email yet",
      "still no phone or email",
      "no phone or email on the card",
      "no phone or email in the notification email or the portal yet",
      "no phone or email in the notification email or the portal",
      "no phone in the notification email or the portal",
      "also has no phone in the notification email or the portal",
      "also has no phone",
      "has no phone",
      "no phone number",
      "prefers email, no phone"
    ].join(". ");
    const rewritten = reconcileNoPhoneClaim(blob, { lead_phone: "  +16025550100  " });
    expect(rewritten).not.toMatch(/no phone after four checks/i);
    expect(rewritten).not.toMatch(/no phone or email/i);
    expect(rewritten).not.toMatch(/also has no phone/i);
    expect(rewritten).not.toMatch(/no phone in the notification email/i);
    expect(rewritten).toContain("has no phone");
    expect(rewritten).toContain("no phone number");
    expect(rewritten).toContain("prefers email, no phone");
    expect(rewritten).toContain("+16025550100");
    expect(
      reconcileNoPhoneClaim("no phone after four checks", {
        lead_phone: "none",
        invitee_phone: "+16025550111"
      })
    ).toBe("phone +16025550111");
    expect(reconcileNoPhoneClaim("no phone", { lead_phone: "none", invitee_phone: "+16025550111" })).toBe(
      "no phone"
    );
    expect(reconcileNoPhoneClaim("reply 'no phone' if you cannot reach them", { lead_phone: "+16025550100" })).toBe(
      "reply 'no phone' if you cannot reach them"
    );
  });

  const identity = referralIdentityFromVars(GAIL);

  it("fails open when it cannot tell whether a notice already went out", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const base = {
      businessId: "b",
      flowId: "f",
      runId: "self",
      slot: "team_offer",
      identity,
      fields: FIELDS as readonly string[],
      windowMinutes: 720
    };
    expect(await priorLeadNoticeSent(db([]), { ...base, identity: null })).toBe(false);
    expect(await priorLeadNoticeSent(db([]), { ...base, slot: "" })).toBe(false);
    expect(await priorLeadNoticeSent(db([]), { ...base, fields: [] })).toBe(false);
    expect(await priorLeadNoticeSent(db([{ error: { message: "no" } }]), base)).toBe(false);
    expect(
      await priorLeadNoticeSent(db([{ data: { created_at: "2026-10-24T18:00:00.000Z" } }, { data: null }]), base)
    ).toBe(false);
    expect(
      await priorLeadNoticeSent(
        db([
          { data: { created_at: "2026-10-24T18:00:00.000Z" } },
          {
            data: [
              {
                id: "no-clock",
                context: { vars: { ...GAIL, sent_team_offer: "route" } }
              }
            ]
          }
        ]),
        base
      )
    ).toBe(true);
    expect(
      await priorLeadNoticeSent(
        db([{ data: { created_at: "2026-10-24T18:00:00.000Z" } }, { error: { message: "no" } }]),
        base
      )
    ).toBe(false);
    expect(
      await priorLeadNoticeSent(db(["throw"]), { ...base, runId: "" })
    ).toBe(false);
    expect(
      await priorLeadNoticeSent(
        db([
          { data: { created_at: "2026-10-24T18:00:00.000Z" } },
          {
            data: [
              {
                id: "other-lead",
                created_at: "2026-10-24T11:00:00.000Z",
                context: { vars: { ...GAIL, referral_id: "99999", sent_team_offer: "route" } }
              }
            ]
          }
        ]),
        { ...base, referralId: "55555" }
      )
    ).toBe(false);
    expect(
      await priorLeadNoticeSent(
        db([
          { data: { created_at: "2026-10-24T18:00:00.000Z" } },
          {
            data: [
              {
                id: "same-lead",
                created_at: "2026-10-24T11:00:00.000Z",
                context: { vars: { referral_id: "55555", sent_team_offer: "route" } }
              }
            ]
          }
        ]),
        { ...base, identity: null, referralId: "55555" }
      )
    ).toBe(true);
    err.mockRestore();
  });

  it("sees a notice an earlier run already stamped", async () => {
    const rows = {
      data: [
        {
          id: "self",
          created_at: "2026-10-24T18:00:00.000Z",
          context: { vars: { ...GAIL, sent_team_offer: "route" } }
        },
        {
          id: "later",
          created_at: "2026-10-24T19:00:00.000Z",
          context: { vars: { ...GAIL, sent_team_offer: "route" } }
        },
        {
          id: "blank",
          created_at: "2026-10-24T10:00:00.000Z",
          context: { vars: { ...GAIL, sent_team_offer: "  " } }
        },
        {
          id: "test",
          created_at: "2026-10-24T10:00:00.000Z",
          context: { trigger: { test_mode: "true" }, vars: { ...GAIL, sent_team_offer: "route" } }
        },
        {
          id: "other",
          created_at: "2026-10-24T10:00:00.000Z",
          context: { vars: { ...GAIL, city: "Tempe", sent_team_offer: "route" } }
        },
        {
          id: "sent",
          created_at: "2026-10-24T11:00:00.000Z",
          context: { vars: { ...GAIL, sent_team_offer: "route_text" } }
        },
        {
          id: "numeric-stamp",
          created_at: "2026-10-24T10:30:00.000Z",
          context: { vars: { ...GAIL, sent_team_offer: 1 } }
        },
        {
          id: "no-clock",
          context: { vars: { ...GAIL, sent_team_offer: "route" } }
        }
      ]
    };
    expect(
      await priorLeadNoticeSent(
        db([{ data: { created_at: "2026-10-24T18:00:00.000Z" } }, rows]),
        {
          businessId: "b",
          flowId: "f",
          runId: "self",
          slot: "team_offer",
          identity,
          fields: FIELDS,
          windowMinutes: 720
        }
      )
    ).toBe(true);
  });
});

describe("team phone already sent", () => {
  const reveal = {
    type: "notify_lead_owner",
    message: "HomeLight just revealed the client's details. Phone: {{vars.lead_phone}}",
    when: { var: "u1_status", equals: "found" }
  };

  it("recognizes an offer that prints the seller phone and a found-status reveal", () => {
    expect(deliversSellerPhone({})).toBe(false);
    expect(deliversSellerPhone({ type: "route_to_team", offerTemplate: "no number here" })).toBe(false);
    expect(
      deliversSellerPhone({ type: "route_to_team", offerTemplate: "Phone: {{vars.lead_phone}}" })
    ).toBe(true);
    expect(
      deliversSellerPhone({
        type: "route_to_team",
        claimedNotifyTemplate: "Phone: {{vars.invitee_phone}}",
        offerTemplate: 12 as unknown as string
      })
    ).toBe(true);
    expect(isFoundStatusReveal({})).toBe(false);
    expect(isFoundStatusReveal({ type: "send_sms", message: "{{vars.lead_phone}}" })).toBe(false);
    expect(isFoundStatusReveal({ type: "notify_owner", message: "{{vars.lead_phone}}" })).toBe(false);
    expect(
      isFoundStatusReveal({
        type: "notify_owner",
        message: "{{vars.lead_phone}}",
        when: { equals: 4 }
      })
    ).toBe(false);
    expect(
      isFoundStatusReveal({
        type: "notify_owner",
        message: "{{vars.lead_phone}}",
        when: { var: "u1_status", equals: "missing" }
      })
    ).toBe(false);
    expect(
      isFoundStatusReveal({
        type: "notify_owner",
        message: "{{vars.lead_phone}}",
        when: { var: "city", equals: " found " }
      })
    ).toBe(false);
    expect(
      isFoundStatusReveal({
        type: "notify_lead_owner",
        message: "no number in this sentence",
        when: { var: "contact_status", equals: "found" }
      })
    ).toBe(false);
    expect(isFoundStatusReveal(reveal)).toBe(true);
    expect(
      isFoundStatusReveal({
        type: "notify_lead_owner",
        message: "Phone: {{vars.invitee_phone}}",
        when: { var: "cr1_status", equals: "Found" }
      })
    ).toBe(true);
    expect(isFoundStatusReveal({ ...reveal, when: { var: 3, equals: "found" } })).toBe(false);
    expect(realSellerPhone(null)).toBe("");
    expect(realSellerPhone({ lead_phone: "none" })).toBe("");
    expect(realSellerPhone({ lead_phone: "  +16025550100  " })).toBe("+16025550100");
    expect(realSellerPhone({ lead_phone: "none", invitee_phone: "+16025550111" })).toBe("+16025550111");
  });

  it("skips a second reveal only after a real phone was already sent", () => {
    expect(
      teamPhoneSkipReason({ step: reveal, stepId: "late_unclaimed_alert", stamped: "route", priorRunSent: true, phone: "" })
    ).toBeNull();
    expect(
      teamPhoneSkipReason({
        step: { type: "route_to_team", offerTemplate: "{{vars.lead_phone}}" },
        stepId: "route",
        stamped: "route_unconfirmed",
        priorRunSent: true,
        phone: "+16025550100"
      })
    ).toBeNull();
    expect(
      teamPhoneSkipReason({
        step: reveal,
        stepId: "late_unclaimed_alert",
        stamped: "late_unclaimed_alert",
        priorRunSent: true,
        phone: "+16025550100"
      })
    ).toBeNull();
    expect(
      teamPhoneSkipReason({
        step: reveal,
        stepId: "late_unclaimed_alert",
        stamped: "route_unconfirmed",
        priorRunSent: false,
        phone: "+16025550100"
      })
    ).toBe("already_sent_this_run");
    expect(
      teamPhoneSkipReason({
        step: reveal,
        stepId: "late_unclaimed_alert",
        stamped: "  ",
        priorRunSent: true,
        phone: "+16025550100"
      })
    ).toBe("already_sent_prior_run");
    expect(
      teamPhoneSkipReason({
        step: reveal,
        stepId: "late_unclaimed_alert",
        stamped: 1,
        priorRunSent: false,
        phone: "+16025550100"
      })
    ).toBeNull();
  });
});

describe("flow options", () => {
  it("reads the referral dedupe switches", () => {
    expect(flowReferralOptions(null)).toEqual({
      fields: [],
      windowMinutes: 0,
      idempotentLeadMessages: false,
      alertOnRunFailure: false
    });
    expect(flowReferralOptions({})).toEqual({
      fields: [],
      windowMinutes: 0,
      idempotentLeadMessages: false,
      alertOnRunFailure: false
    });
    expect(
      flowReferralOptions({
        options: {
          dedupeLeadRunsByFields: [" city ", "", 4, "price"],
          dedupeLeadRunsWindowMinutes: "720",
          idempotentLeadMessages: true,
          alertOnRunFailure: true
        }
      })
    ).toMatchObject({
      fields: ["city", "price"],
      windowMinutes: 720,
      idempotentLeadMessages: true,
      alertOnRunFailure: true
    });
    expect(
      flowReferralOptions({
        options: { dedupeLeadRunsByFields: ["city"], dedupeLeadRunsWindowMinutes: Number.NaN }
      }).windowMinutes
    ).toBe(720);
    expect(
      flowReferralOptions({
        options: { dedupeLeadRunsByFields: ["city"], dedupeLeadRunsWindowMinutes: 0 }
      }).windowMinutes
    ).toBe(720);
    expect(
      flowReferralOptions({
        options: { dedupeLeadRunsByFields: ["city"], dedupeLeadRunsWindowMinutes: -5 }
      }).windowMinutes
    ).toBe(720);
    expect(
      flowReferralOptions({ options: { dedupeLeadRunsWindowMinutes: "nope" } }).windowMinutes
    ).toBe(0);
    expect(
      flowReferralOptions({ options: { dedupeLeadRunsWindowMinutes: 90 } }).windowMinutes
    ).toBe(90);
    expect(
      flowReferralOptions({
        options: { dedupeLeadRunsByFields: ["city"], dedupeLeadRunsWindowMinutes: 90 }
      }).windowMinutes
    ).toBe(90);
  });
});
