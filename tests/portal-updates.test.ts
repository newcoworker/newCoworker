import { describe, expect, it } from "vitest";

import {
  NURTURE_TAG,
  NEEDS_FOLLOW_UP_TAG,
  RE_MESSAGE_SELECTOR,
  RE_PARENT_IN_CONTACT,
  RE_PARENT_LISTING,
  RE_PARENT_NO_INTERACTION,
  RE_PARENT_NO_LONGER,
  RE_REMINDER_AMPM,
  RE_REMINDER_AMPM_SELECT,
  RE_REMINDER_DATE_INPUT,
  RE_REMINDER_HOUR,
  RE_REMINDER_HOUR_SELECT,
  RE_REMINDER_MINUTES,
  RE_REMINDER_MINUTES_SELECT,
  RE_REMINDER_PICK_BUTTON,
  RE_SUBMIT_SELECTOR,
  applyPortalTagPlan,
  formatPortalDate,
  partnerFromIntegrationLabel,
  planPartnerLinkBackfill,
  planPortalTagChange,
  planPortalUpdate,
  planReferralExchangeUpdate,
  portalIdempotencyKey,
  portalRetryDelayMs,
  portalTagEventRetriggersCadence,
  type PortalPlanInput
} from "../supabase/functions/_shared/portal_updates";

const BASE: PortalPlanInput = {
  partner: "referral_exchange",
  state: "active",
  reason: "",
  reached: false,
  firstName: "Jim",
  nextTouchAt: null
};

describe("partnerFromIntegrationLabel", () => {
  it("maps the labels the intake steps carry", () => {
    expect(partnerFromIntegrationLabel("Referral Exchange")).toBe("referral_exchange");
    expect(partnerFromIntegrationLabel("HomeLight")).toBe("homelight");
    expect(partnerFromIntegrationLabel("Home Light")).toBe("homelight");
    expect(partnerFromIntegrationLabel("Clever")).toBe("clever");
    expect(partnerFromIntegrationLabel("Clever Buyer")).toBe("clever");
  });

  it("normalizes case and padding", () => {
    expect(partnerFromIntegrationLabel("  referral EXCHANGE  ")).toBe("referral_exchange");
    expect(partnerFromIntegrationLabel("HOMELIGHT")).toBe("homelight");
  });

  it("refuses anything that is not a portal", () => {
    expect(partnerFromIntegrationLabel("Realtor.com")).toBeNull();
    expect(partnerFromIntegrationLabel("")).toBeNull();
    expect(partnerFromIntegrationLabel(null)).toBeNull();
    expect(partnerFromIntegrationLabel(undefined)).toBeNull();
  });
});

describe("portalIdempotencyKey", () => {
  it("keys one transition per run, state and partner", () => {
    expect(portalIdempotencyKey("run-1", "ended", "referral_exchange")).toBe(
      "run-1:ended:referral_exchange"
    );
    expect(portalIdempotencyKey("run-1", "ended", null)).toBe("run-1:ended:none");
    expect(portalIdempotencyKey("run-1", "nurture", "referral_exchange")).not.toBe(
      portalIdempotencyKey("run-1", "ended", "referral_exchange")
    );
  });
});

describe("formatPortalDate", () => {
  it("formats an ISO timestamp as YYYY-MM-DD in UTC", () => {
    expect(formatPortalDate("2026-12-20T09:00:00.000Z")).toBe("2026-12-20");
    expect(formatPortalDate("2026-12-20")).toBe("2026-12-20");
  });

  it("refuses blank and unparseable input", () => {
    expect(formatPortalDate(null)).toBeNull();
    expect(formatPortalDate("")).toBeNull();
    expect(formatPortalDate("not a date")).toBeNull();
  });
});

describe("portalRetryDelayMs", () => {
  it("backs off 5 minutes per attempt and caps at one hour", () => {
    expect(portalRetryDelayMs(1)).toBe(5 * 60_000);
    expect(portalRetryDelayMs(3)).toBe(15 * 60_000);
    expect(portalRetryDelayMs(12)).toBe(60 * 60_000);
    expect(portalRetryDelayMs(0)).toBe(5 * 60_000);
  });
});

describe("planReferralExchangeUpdate", () => {
  it("maps active, never reached to still trying", () => {
    const plan = planReferralExchangeUpdate(BASE);
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;
    expect(plan.parentLabel).toBe(RE_PARENT_NO_INTERACTION);
    expect(plan.subFragment).toBe("I am still trying to contact");
    expect(plan.subLabel).toBe("I am still trying to contact Jim");
    expect(plan.note).toBe("Following up by call and text.");
    expect(plan.reminderDate).toBeNull();
    expect(plan.integrationLabel).toBe("Referral Exchange");
    expect(plan.actions).toEqual([
      { kind: "click_text", target: "Leave an update" },
      { kind: "click_text", target: RE_PARENT_NO_INTERACTION },
      { kind: "click_text", target: "I am still trying to contact" },
      { kind: "fill_selector", target: RE_MESSAGE_SELECTOR, valueTemplate: plan.note },
      { kind: "click_selector", target: RE_SUBMIT_SELECTOR }
    ]);
  });

  it("maps active, reached to open to working with me", () => {
    const plan = planReferralExchangeUpdate({ ...BASE, reached: true });
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;
    expect(plan.parentLabel).toBe(RE_PARENT_IN_CONTACT);
    expect(plan.subFragment).toBe("is open to working with me");
    expect(plan.subLabel).toBe("Jim is open to working with me");
    expect(plan.note).toBe("Following up by call and text.");
    expect(plan.reminderDate).toBeNull();
  });

  it("maps paused after a reply the same way as active reached", () => {
    const plan = planReferralExchangeUpdate({ ...BASE, state: "paused", reached: true });
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;
    expect(plan.parentLabel).toBe(RE_PARENT_IN_CONTACT);
    expect(plan.subFragment).toBe("is open to working with me");
    expect(plan.reminderDate).toBeNull();
  });

  it("maps paused, never reached to still trying", () => {
    const plan = planReferralExchangeUpdate({ ...BASE, state: "paused" });
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;
    expect(plan.parentLabel).toBe(RE_PARENT_NO_INTERACTION);
    expect(plan.subFragment).toBe("I am still trying to contact");
  });

  it("maps nurture, never reached to still trying with a monthly note and reminder", () => {
    const plan = planReferralExchangeUpdate({
      ...BASE,
      state: "nurture",
      nextTouchAt: "2026-12-20T09:00:00.000Z"
    });
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;
    expect(plan.parentLabel).toBe(RE_PARENT_NO_INTERACTION);
    expect(plan.subFragment).toBe("I am still trying to contact");
    expect(plan.note).toBe("Not reached yet. Moving to a monthly check-in; next one about 2026-12-20.");
    expect(plan.reminderDate).toBe("2026-12-20");
    expect(plan.actions).toEqual([
      { kind: "click_text", target: "Leave an update" },
      { kind: "click_text", target: RE_PARENT_NO_INTERACTION },
      { kind: "click_text", target: "I am still trying to contact" },
      { kind: "fill_selector", target: RE_MESSAGE_SELECTOR, valueTemplate: plan.note },
      { kind: "click_selector", target: RE_REMINDER_PICK_BUTTON },
      { kind: "fill_selector", target: RE_REMINDER_DATE_INPUT, valueTemplate: "2026-12-20" },
      { kind: "select_option", target: RE_REMINDER_HOUR_SELECT, valueTemplate: RE_REMINDER_HOUR },
      { kind: "select_option", target: RE_REMINDER_MINUTES_SELECT, valueTemplate: RE_REMINDER_MINUTES },
      { kind: "select_option", target: RE_REMINDER_AMPM_SELECT, valueTemplate: RE_REMINDER_AMPM },
      { kind: "click_selector", target: RE_SUBMIT_SELECTOR }
    ]);
  });

  it("maps nurture, reached to open with a monthly note and reminder", () => {
    const plan = planReferralExchangeUpdate({
      ...BASE,
      state: "nurture",
      reached: true,
      nextTouchAt: "2026-12-20T09:00:00.000Z"
    });
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;
    expect(plan.parentLabel).toBe(RE_PARENT_IN_CONTACT);
    expect(plan.subFragment).toBe("is open to working with me");
    expect(plan.note).toBe("Moving to a monthly check-in; next one about 2026-12-20.");
    expect(plan.reminderDate).toBe("2026-12-20");
  });

  it("maps nurture without a next touch to a dateless note and no reminder", () => {
    const plan = planReferralExchangeUpdate({ ...BASE, state: "nurture" });
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;
    expect(plan.note).toBe("Not reached yet. Moving to a monthly check-in.");
    expect(plan.reminderDate).toBeNull();
    expect(plan.actions.some((a) => a.target === RE_REMINDER_PICK_BUTTON)).toBe(false);
  });

  it("maps nurture, reached, without a next touch to the dateless reached note", () => {
    const plan = planReferralExchangeUpdate({
      ...BASE,
      state: "nurture",
      reached: true
    });
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;
    expect(plan.note).toBe("Moving to a monthly check-in.");
    expect(plan.reminderDate).toBeNull();
  });

  it("matches sub-options without a first name at all", () => {
    const plan = planReferralExchangeUpdate({
      ...BASE,
      firstName: undefined as unknown as string
    });
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;
    expect(plan.subLabel).toBe("I am still trying to contact");
  });

  it("maps ended, reached to does not want to work with me", () => {
    const plan = planReferralExchangeUpdate({
      ...BASE,
      state: "ended",
      reason: "not_interested",
      reached: true
    });
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;
    expect(plan.parentLabel).toBe(RE_PARENT_IN_CONTACT);
    expect(plan.subFragment).toBe("does not want to work with me");
    expect(plan.subLabel).toBe("Jim does not want to work with me");
    expect(plan.note).toBe("The client asked us to stop following up.");
    expect(plan.reminderDate).toBeNull();
  });

  it("maps ended, never reached to no longer working this referral", () => {
    const plan = planReferralExchangeUpdate({
      ...BASE,
      state: "ended",
      reason: "complete"
    });
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;
    expect(plan.parentLabel).toBe(RE_PARENT_NO_LONGER);
    expect(plan.subFragment).toBeNull();
    expect(plan.subLabel).toBeNull();
    expect(plan.note).toBe("Our follow-up sequence ended without reaching the client.");
    expect(plan.actions).toEqual([
      { kind: "click_text", target: "Leave an update" },
      { kind: "click_text", target: RE_PARENT_NO_LONGER },
      { kind: "fill_selector", target: RE_MESSAGE_SELECTOR, valueTemplate: plan.note },
      { kind: "click_selector", target: RE_SUBMIT_SELECTOR }
    ]);
  });

  it("maps converted booked to an appointment", () => {
    const plan = planReferralExchangeUpdate({
      ...BASE,
      state: "converted",
      reason: "converted",
      reached: true,
      conversionKind: "booked"
    });
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;
    expect(plan.parentLabel).toBe(RE_PARENT_IN_CONTACT);
    expect(plan.subFragment).toBe("I have an appointment with");
    expect(plan.subLabel).toBe("I have an appointment with Jim");
    expect(plan.note).toBe("Booked an appointment with the client.");
  });

  it("maps converted listed to listing with no sub-option", () => {
    const plan = planReferralExchangeUpdate({
      ...BASE,
      state: "converted",
      reason: "converted",
      reached: true,
      conversionKind: "listed"
    });
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;
    expect(plan.parentLabel).toBe(RE_PARENT_LISTING);
    expect(plan.subFragment).toBeNull();
    expect(plan.note).toBe("The client listed a property.");
  });

  it("maps converted claimed to open to working with me", () => {
    const plan = planReferralExchangeUpdate({
      ...BASE,
      state: "converted",
      reason: "converted",
      reached: true,
      conversionKind: "claimed"
    });
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;
    expect(plan.parentLabel).toBe(RE_PARENT_IN_CONTACT);
    expect(plan.subFragment).toBe("is open to working with me");
    expect(plan.note).toBe("The referral was claimed by the team and we are following up directly.");
  });

  it("refuses a conversion with no conversion kind", () => {
    const plan = planReferralExchangeUpdate({
      ...BASE,
      state: "converted",
      reason: "converted",
      reached: true
    });
    expect(plan).toEqual({ supported: false, reason: "conversion_kind_missing" });
  });

  it("never writes will keep following up after ended or nurture", () => {
    const states = ["ended", "nurture"] as const;
    for (const state of states) {
      for (const reached of [true, false]) {
        const plan = planReferralExchangeUpdate({
          ...BASE,
          state,
          reached,
          nextTouchAt: "2026-12-20T09:00:00.000Z",
          conversionKind: "booked"
        });
        expect(plan.supported).toBe(true);
        if (!plan.supported) continue;
        expect(plan.note.toLowerCase()).not.toContain("will keep following up");
        for (const action of plan.actions) {
          expect((action.valueTemplate ?? "").toLowerCase()).not.toContain(
            "will keep following up"
          );
        }
      }
    }
  });

  it("matches sub-options by fragment when the first name is unknown", () => {
    const plan = planReferralExchangeUpdate({ ...BASE, firstName: "" });
    expect(plan.supported).toBe(true);
    if (!plan.supported) return;
    expect(plan.subLabel).toBe("I am still trying to contact");
    expect(plan.actions[2]).toEqual({
      kind: "click_text",
      target: "I am still trying to contact"
    });
  });
});

describe("planPortalUpdate", () => {
  it("refuses partners with no adapter yet", () => {
    expect(planPortalUpdate({ ...BASE, partner: "homelight" })).toEqual({
      supported: false,
      reason: "partner_not_supported"
    });
    expect(planPortalUpdate({ ...BASE, partner: "clever" })).toEqual({
      supported: false,
      reason: "partner_not_supported"
    });
  });
});

describe("planPortalTagChange", () => {
  it("swaps Needs Follow Up for Nurture on entering nurture", () => {
    expect(planPortalTagChange("nurture", ["Needs Follow Up", "Seller"])).toEqual({
      add: [NURTURE_TAG],
      remove: [NEEDS_FOLLOW_UP_TAG]
    });
  });

  it("does not re-add a Nurture tag the contact already carries", () => {
    expect(planPortalTagChange("nurture", ["Nurture", "Needs Follow Up"])).toEqual({
      add: [],
      remove: [NEEDS_FOLLOW_UP_TAG]
    });
  });

  it("drops Needs Follow Up on ended and converted", () => {
    expect(planPortalTagChange("ended", ["Needs Follow Up"])).toEqual({
      add: [],
      remove: [NEEDS_FOLLOW_UP_TAG]
    });
    expect(planPortalTagChange("converted", ["Needs Follow Up", "Booked"])).toEqual({
      add: [],
      remove: [NEEDS_FOLLOW_UP_TAG]
    });
  });

  it("touches no tags on active or paused, or when there is nothing to change", () => {
    expect(planPortalTagChange("active", ["Needs Follow Up"])).toEqual({ add: [], remove: [] });
    expect(planPortalTagChange("paused", ["Needs Follow Up"])).toEqual({ add: [], remove: [] });
    expect(planPortalTagChange("ended", ["Seller"])).toEqual({ add: [], remove: [] });
    expect(planPortalTagChange("nurture", null)).toEqual({ add: [NURTURE_TAG], remove: [] });
  });

  it("matches tags case-insensitively", () => {
    expect(planPortalTagChange("nurture", ["needs follow up"])).toEqual({
      add: [NURTURE_TAG],
      remove: [NEEDS_FOLLOW_UP_TAG]
    });
    // A blank carried tag is not a string tag at all.
    expect(planPortalTagChange("nurture", ["  ", "Needs Follow Up"])).toEqual({
      add: [NURTURE_TAG],
      remove: [NEEDS_FOLLOW_UP_TAG]
    });
  });
});

describe("applyPortalTagPlan", () => {
  it("removes before adding and honors the 25-tag cap", () => {
    const tags = Array.from({ length: 25 }, (_, i) => `Tag ${i}`);
    const out = applyPortalTagPlan(tags, [NURTURE_TAG], ["Tag 0"]);
    expect(out.removed).toEqual(["Tag 0"]);
    expect(out.added).toEqual([NURTURE_TAG]);
    expect(out.next).toHaveLength(25);
    expect(out.next).toContain(NURTURE_TAG);
    expect(out.next).not.toContain("Tag 0");
    expect(out.droppedAtCap).toEqual([]);
  });

  it("drops the overflow explicitly instead of silently", () => {
    const tags = Array.from({ length: 25 }, (_, i) => `Tag ${i}`);
    const out = applyPortalTagPlan(tags, [NURTURE_TAG], []);
    expect(out.added).toEqual([]);
    expect(out.droppedAtCap).toEqual([NURTURE_TAG]);
    expect(out.next).toHaveLength(25);
  });

  it("never adds a tag it also removes, and dedupes case-insensitively", () => {
    const out = applyPortalTagPlan(["Needs Follow Up", "needs follow up "], [NURTURE_TAG], [
      NEEDS_FOLLOW_UP_TAG
    ]);
    expect(out.next).toEqual([NURTURE_TAG]);
    // Both case variants count as removed, exactly like update_contact: the
    // removal check runs before the dedupe check.
    expect(out.removed).toEqual(["Needs Follow Up", "needs follow up"]);
    expect(out.added).toEqual([NURTURE_TAG]);
  });

  it("trims and caps long tags", () => {
    const long = "x".repeat(50);
    const out = applyPortalTagPlan([], [long], []);
    expect(out.added).toEqual(["x".repeat(40)]);
    expect(out.next).toEqual(["x".repeat(40)]);
  });

  it("tolerates non-array tags, non-string entries, and blank or colliding adds", () => {
    const out = applyPortalTagPlan(
      [42, "  ", "Seller", "seller"] as unknown as string[],
      ["", "Seller", NURTURE_TAG],
      [NEEDS_FOLLOW_UP_TAG]
    );
    expect(out.next).toEqual(["Seller", NURTURE_TAG]);
    expect(out.added).toEqual([NURTURE_TAG]);
    expect(out.removed).toEqual([]);
    const empty = applyPortalTagPlan(null as unknown as string[], [NURTURE_TAG], []);
    expect(empty.next).toEqual([NURTURE_TAG]);
  });
});

describe("portalTagEventRetriggersCadence", () => {
  it("a Nurture add does not match the Needs Follow Up trigger", () => {
    expect(portalTagEventRetriggersCadence({ tag: "Nurture", change: "added" })).toBe(false);
  });

  it("a Needs Follow Up removal does not match the added trigger", () => {
    expect(
      portalTagEventRetriggersCadence({ tag: "Needs Follow Up", change: "removed" })
    ).toBe(false);
  });

  it("a Needs Follow Up add would match, which is why the write never emits one", () => {
    expect(
      portalTagEventRetriggersCadence({ tag: "Needs Follow Up", change: "added" })
    ).toBe(true);
  });
});

describe("planPartnerLinkBackfill", () => {
  const row = (over: Record<string, unknown>) => ({
    runId: "run-1",
    businessId: "biz-1",
    leadUrl: "https://referralexchange.example/leads/123",
    leadPhone: "+14805551234",
    leadEmail: "jim@example.com",
    leadType: "seller",
    referralId: "123",
    ...over
  });

  it("keeps seller and both leads with a stored link", () => {
    const plan = planPartnerLinkBackfill([
      row({ runId: "run-1" }),
      row({ runId: "run-2", leadType: "both", leadPhone: "+14805551235" }),
      row({ runId: "run-3", leadType: null, leadPhone: "+14805551236" })
    ]);
    expect(plan.links).toHaveLength(3);
    expect(plan.links[0]).toEqual({
      runId: "run-1",
      businessId: "biz-1",
      contactKey: "+14805551234",
      partner: "referral_exchange",
      leadUrl: "https://referralexchange.example/leads/123",
      externalId: "123"
    });
    expect(plan.skipped).toEqual([]);
  });

  it("skips buyer leads, runs without a URL or a contact key, and repeats", () => {
    const plan = planPartnerLinkBackfill([
      row({ runId: "run-buyer", leadType: "buyer", leadPhone: "+14805551235" }),
      row({ runId: "run-nourl", leadUrl: null, leadPhone: "+14805551236" }),
      row({ runId: "run-nokey", leadPhone: null, leadEmail: null }),
      row({ runId: "run-1" }),
      row({ runId: "run-dup", leadPhone: "+14805551234", leadEmail: "other@example.com" })
    ]);
    expect(plan.links).toHaveLength(1);
    expect(plan.skipped).toEqual([
      { runId: "run-buyer", reason: "buyer_lead" },
      { runId: "run-nourl", reason: "no_url" },
      { runId: "run-nokey", reason: "no_contact_key" },
      { runId: "run-dup", reason: "duplicate_contact" }
    ]);
  });

  it("falls back to the email key when there is no phone", () => {
    const plan = planPartnerLinkBackfill([
      row({ runId: "run-e", leadPhone: null, leadEmail: "  Jim@Example.com " })
    ]);
    expect(plan.links[0].contactKey).toBe("email:jim@example.com");
    expect(plan.links[0].externalId).toBe("123");
  });

  it("trims the URL and drops a blank referral id", () => {
    const plan = planPartnerLinkBackfill([
      row({
        runId: "run-t",
        leadUrl: "  https://referralexchange.example/leads/123  ",
        referralId: "   "
      })
    ]);
    expect(plan.links[0].leadUrl).toBe("https://referralexchange.example/leads/123");
    expect(plan.links[0].externalId).toBeNull();
  });
});
