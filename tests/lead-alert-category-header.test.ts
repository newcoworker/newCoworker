import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  applyLeadAlertCategoryHeader as shared,
  classifyLeadAlertHeader as classifyShared,
  fitCategoryHeaderToIntakeCap as fitShared
} from "../supabase/functions/_shared/lead_alert_category_header";
import { smsSegmentCount } from "../supabase/functions/_shared/sms_text_units";
import {
  applyLeadAlertCategoryHeader as bridge,
  classifyLeadAlertHeader as classifyBridge
} from "../vps/voice-bridge/src/lead-alert-category-header";

const AMY = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";
const OTHER = "00000000-0000-4000-8000-000000000001";

type Case = {
  name: string;
  body: string;
  key?: string;
  kind: "new_lead" | "follow_up" | null;
};

// Real Amy team/owner alert shapes from sms_outbound_log (contact details
// replaced with placeholders).
const CASES: Case[] = [
  {
    name: "first ReferralExchange offer",
    body: "[AiFlow] New seller lead: Pat Example (<num>) in Gilbert, AZ 85296, around $512K.",
    key: "aiflow-offer:run:1",
    kind: "new_lead"
  },
  {
    name: "first HomeLight offer",
    body: "New HomeLight referral: Tim, seller in Mesa, AZ (~$495K).\nPhone: none",
    key: "aiflow-offer:run:1",
    kind: "new_lead"
  },
  {
    name: "lead arrived with no phone",
    body: "A ReferralExchange lead arrived with NO phone number, so the AI cannot text",
    kind: "new_lead"
  },
  {
    name: "owner copy of new HomeLight referral",
    body: "[AiFlow] New HomeLight referral just arrived: Joseph, seller in Mesa, AZ (~$358K).",
    kind: "new_lead"
  },
  {
    name: "multi-offer heads-up above a first offer",
    body: '*You have 2 unclaimed leads.* Reply "1, Joseph" for this one.\nNew HomeLight referral: Joseph, seller in Mesa, AZ (~$358K).',
    kind: "new_lead"
  },
  {
    name: "live transfer pre-alert",
    body: "LIVE TRANSFER incoming, pick up!",
    kind: "new_lead"
  },
  {
    name: "inbound live-transfer summary",
    body: "Amy Laidlaw Real Estate: New live-transfer lead (AI intake), the team missed the warm handoff, so I captured this on the call.",
    kind: "new_lead"
  },
  {
    name: "HomeLight claim call summary",
    body: "Amy Laidlaw Real Estate: New HomeLight claim call for the referral. Our AI answered.",
    kind: "new_lead"
  },
  {
    name: "ShowcaseMLS lead under the Coworker follow-up prefix",
    body: "[Coworker] Follow up with Tech Support (<num>): New ShowcaseMLS Lead!\nName: Tech Support",
    kind: "new_lead"
  },
  {
    name: "claim by hand",
    body: "[AiFlow] Claim this lead by hand: this lead, seller.\nPortal: https://example.com",
    kind: "new_lead"
  },
  {
    name: "high dollar kept for owner",
    body: "[AiFlow] HIGH DOLLAR LEAD ($1M+) KEPT FOR YOU, NOT OFFERED TO THE TEAM.",
    kind: "new_lead"
  },
  {
    name: "reminder round",
    body: "Lead type: Seller\n*REMINDER 1 of 3*: Lauren V. (<num>) is *still unclaimed*.",
    key: "aiflow-offer-reminder-2",
    kind: "follow_up"
  },
  {
    name: "final reminder with star banner",
    body: "Lead type: Seller\n\u203C\uFE0F\u203C\uFE0F\u203C\uFE0F\u203C\uFE0F\u203C\uFE0F\nFINAL REMINDER: Lauren V. (<num>) is still unclaimed.",
    kind: "follow_up"
  },
  {
    name: "HomeLight owner fallback opening with contact lines",
    body: "[AiFlow] Lead type: Seller\n\u203C\uFE0F\u203C\uFE0F\nPhone: none\nEmail: none\nNo one claimed the HomeLight referral Tim (seller in Mesa, AZ, ~$495K) in time, it's back to you.",
    kind: "follow_up"
  },
  {
    name: "unreachable lead back with owner",
    body: "[AiFlow] NOBODY claimed the unreachable ReferralExchange lead, so it is back with you.",
    kind: "follow_up"
  },
  {
    name: "end-of-run summary, nobody claimed",
    body: "[AiFlow] Lead type: Seller\nAddress: Mesa, AZ\n\nAiFlow handled a seller lead.\nOutcome: offered; reminded; no agent claimed the lead; handed back to the owner.",
    kind: "follow_up"
  },
  {
    name: "end-of-run summary, claimed",
    body: "[AiFlow] Lead type: Buyer\n\nAiFlow handled a buyer lead.\nOutcome: offered; lead claimed by Gabrielle Mota.",
    kind: null
  },
  {
    name: "follow-up check",
    body: "Follow-up check on your Clever lead Barry Hatch (<num>)",
    kind: "follow_up"
  },
  {
    name: "follow-up reply",
    body: "[AiFlow] FOLLOW-UP REPLY: Rosana Meisterling (<num>) came back to us on the AI follow-up sequence.",
    kind: "follow_up"
  },
  {
    name: "ready lead handed over by follow-up flow",
    body: "READY SELLER LEAD, AI hands it over: Joseph Fellenz (<num>) came back on the AI follow-up sequence",
    key: "aiflow-offer:run:1",
    kind: "follow_up"
  },
  {
    name: "Coworker follow-up alert",
    body: "[Coworker] Follow up with Karyn (<num>): Karyn responded to the Clever Real Estate free appraisal",
    kind: "follow_up"
  },
  {
    name: "outbound AI follow-up call summary",
    body: "Amy Laidlaw Real Estate: AI follow-up call summary (AI intake).",
    kind: "follow_up"
  },
  {
    name: "ring-out owner SMS",
    body: "AI follow-up call to Satish Borawala (<num>): rang out, no answer, and sent text.",
    key: "ringout-owner:cc",
    kind: "follow_up"
  },
  {
    name: "HomeLight contact details arriving later",
    body: "[AiFlow] Lead type: Seller\nHomeLight contact details for Kathleen:\nPhone: <num>",
    kind: "follow_up"
  },
  {
    name: "high-value reminder",
    body: "[AiFlow] REMINDER (10 MINUTES): HIGH-VALUE LEAD IS STILL WAITING FOR YOU.",
    kind: "follow_up"
  },
  {
    name: "generic New Coworker Alert whose summary names a lead flow",
    body: 'New Coworker Alert: Flow "ReferralExchange Lead" failed at step 3. Details: https://www.newcoworker.com/dashboard',
    kind: null
  },
  {
    name: "generic New Coworker Alert about a new lead",
    body: "New Coworker Alert: New lead from Zillow. Details: https://www.newcoworker.com/dashboard",
    kind: "new_lead"
  },
  {
    name: "Source line above a first offer",
    body: "Source: Clever\nNew seller lead: x",
    kind: "new_lead"
  },
  {
    name: "Lead source line above a reminder",
    body: "Lead type: Seller\nLead source: HomeLight\n*REMINDER 1 of 2*: x is *still unclaimed*.",
    kind: "follow_up"
  },
  {
    name: "voicemail correction after a live-transfer pre-alert",
    body: "Never mind, the lead's line went to voicemail. No need to pick up.",
    kind: null
  },
  {
    name: "other teammate claimed it",
    body: "Gabrielle Mota claimed this lead, you're all set, no action needed.",
    kind: null
  },
  {
    name: "owner claimed notice",
    body: "[AiFlow] Gabrielle Mota claimed the seller lead Elizabeth Jackson (<num>).",
    kind: null
  },
  {
    name: "claim history",
    body: "What Elizabeth Jackson has said so far:\n...",
    kind: null
  },
  {
    name: "STOP alert",
    body: 'New Coworker Alert: Nicholas Bowers asked not to be contacted ("STOP").',
    kind: null
  },
  {
    name: "budget alert",
    body: "New Coworker Alert: You've used 80% of your AI chat budget this period.",
    kind: null
  },
  {
    name: "Homeward coaching text",
    body: "Dave Lane, Remember you may not need to give them these numbers if you tell them they're usually low",
    kind: null
  }
];

describe("Amy lead-alert category header", () => {
  for (const c of CASES) {
    it(c.name, () => {
      const hints = c.key ? { idempotencyKey: c.key } : {};
      expect(classifyShared(AMY, c.body, hints)).toBe(c.kind);
      expect(classifyBridge(AMY, c.body, hints)).toBe(c.kind);
      const out = shared(AMY, c.body, hints);
      if (c.kind === "new_lead") expect(out).toBe(`NEW LEAD!!\n***\n${c.body}`);
      else if (c.kind === "follow_up") expect(out).toBe(`FOLLOW-UP\n***\n${c.body}`);
      else expect(out).toBe(c.body);
    });
  }

  it("leaves other tenants unchanged", () => {
    for (const c of CASES) {
      expect(shared(OTHER, c.body, { idempotencyKey: c.key })).toBe(c.body);
      expect(bridge(OTHER, c.body, { explicit: "new_lead" })).toBe(c.body);
    }
    expect(shared(null, "New seller lead: x")).toBe("New seller lead: x");
  });

  it("is idempotent", () => {
    const once = shared(AMY, "New seller lead: x");
    expect(shared(AMY, once)).toBe(once);
    const fu = shared(AMY, "*REMINDER 1 of 2*: x is still unclaimed.");
    expect(shared(AMY, fu, { idempotencyKey: "aiflow-offer:1" })).toBe(fu);
    // A body rendered before the label gained "!!" must not get a second header.
    const legacy = "NEW LEAD\n***\nNew seller lead: x";
    expect(shared(AMY, legacy)).toBe(legacy);
    expect(bridge(AMY, legacy, { explicit: "new_lead" })).toBe(legacy);
  });

  it("honors an explicit kind from the voice bridge", () => {
    expect(bridge(AMY, "Anything", { explicit: "new_lead" })).toBe("NEW LEAD!!\n***\nAnything");
    expect(bridge(AMY, "Anything", { explicit: "follow_up" })).toBe("FOLLOW-UP\n***\nAnything");
  });

  it("honors an explicit kind in the shared module", () => {
    expect(shared(AMY, "Anything", { explicit: "new_lead" })).toBe("NEW LEAD!!\n***\nAnything");
    expect(
      shared(AMY, "New seller lead: x", { explicit: "follow_up", idempotencyKey: "aiflow-offer:1" })
    ).toBe("FOLLOW-UP\n***\nNew seller lead: x");
  });

  it("treats an idempotency key it does not know as no hint", () => {
    expect(classifyShared(AMY, "New seller lead: x", { idempotencyKey: "aiflow-notify:run:1" })).toBe(
      "new_lead"
    );
    expect(
      classifyShared(AMY, "Something else entirely", { idempotencyKey: "aiflow-notify:run:1" })
    ).toBeNull();
  });

  it("labels the end-of-run HomeLight summary FOLLOW-UP only when it says Not claimed", () => {
    const notClaimed =
      "[AiFlow] Lead type: Seller\n\nHomeLight referral: Lauren (seller in Mesa, AZ).\nClaim status: claim message sent.\nNot claimed, full details in the portal.";
    expect(classifyShared(AMY, notClaimed)).toBe("follow_up");
    const claimed =
      "[AiFlow] Lead type: Seller\n\nHomeLight referral: Lauren (seller in Mesa, AZ).\nClaim status: claim message sent.";
    expect(classifyShared(AMY, claimed)).toBeNull();
  });

  it("skips structural lines: short star rows, banner copies, heard-on-call address", () => {
    // A one- or two-star line is not a star frame, so it is the headline.
    expect(classifyShared(AMY, "**\nNew seller lead: x")).toBeNull();
    expect(classifyShared(AMY, "***\nNew seller lead: x")).toBe("new_lead");
    // A banner followed by other text on the same line is not skipped.
    expect(classifyShared(AMY, "\u203C\uFE0F hello\nNew seller lead: x")).toBeNull();
    expect(
      classifyShared(AMY, "\u203C\uFE0F\u203C\uFE0F\nFINAL REMINDER: x is still unclaimed.")
    ).toBe("follow_up");
    expect(
      classifyShared(
        AMY,
        "[AiFlow] Address (heard on the call): Mesa, AZ\n*REMINDER 1 of 2*: x is *still unclaimed*."
      )
    ).toBe("follow_up");
    // A field label without its colon is the headline, not a structural line.
    expect(classifyShared(AMY, "Address unknown\nNew seller lead: x")).toBeNull();
  });

  it("returns no kind for a body made only of structural lines, and for a blank Amy body", () => {
    expect(classifyShared(AMY, "[AiFlow] Lead type: Seller\nAddress: Mesa, AZ\n")).toBeNull();
    expect(classifyShared(AMY, "   \n  ")).toBeNull();
  });

  it("returns no kind when the send's key marks it as neither", () => {
    expect(
      classifyShared(AMY, "New seller lead: x", { idempotencyKey: "aiflow-claimed:run:1" })
    ).toBeNull();
  });

  it("keeps a headered intake summary within the 10-segment cap", () => {
    // GSM-7: 10 segments = 1530 chars. A summary already at the cap.
    const summary = "AI FOLLOW-UP CALL SUMMARY\n" + "word ".repeat(300) + "x".repeat(1530 - 26 - 1500);
    const atCap = summary.slice(0, 1530);
    expect(smsSegmentCount(atCap)).toBe(10);
    const headered = shared(AMY, atCap, { explicit: "follow_up" });
    expect(headered.startsWith("FOLLOW-UP\n***\n")).toBe(true);
    expect(smsSegmentCount(headered)).toBe(11);
    const fitted = fitShared(atCap, headered);
    expect(smsSegmentCount(fitted)).toBeLessThanOrEqual(10);
    expect(fitted.startsWith("FOLLOW-UP\n***\nAI FOLLOW-UP CALL SUMMARY")).toBe(true);
    expect(atCap.startsWith(fitted.slice("FOLLOW-UP\n***\n".length))).toBe(true);
  });

  it("keeps the closing star row when trimming a star-framed summary", () => {
    const star = "****************";
    const inner = "y".repeat(1530 - 2 * (star.length + 1));
    const framed = `${star}\n${inner}\n${star}`;
    expect(smsSegmentCount(framed)).toBe(10);
    const headered = shared(AMY, framed, { explicit: "new_lead" });
    const fitted = fitShared(framed, headered);
    expect(smsSegmentCount(fitted)).toBeLessThanOrEqual(10);
    expect(fitted.startsWith(`NEW LEAD!!\n***\n${star}\n`)).toBe(true);
    expect(fitted.endsWith(`\n${star}`)).toBe(true);
  });

  it("leaves summaries that fit, or that got no header, unchanged", () => {
    const short = "New live-transfer lead";
    const headered = shared(AMY, short, { explicit: "new_lead" });
    expect(fitShared(short, headered)).toBe(headered);
    const other = "z".repeat(1600);
    expect(fitShared(other, other)).toBe(other);
  });

  it("keeps the voice-bridge copy in lockstep with the shared module", () => {
    // Import lines differ only by path and extension (.ts vs .js, and where
    // STAR_ROW lives), so they are dropped before comparing.
    const strip = (s: string) =>
      s
        .replace(/\/\*\*[\s\S]*?\*\//, "")
        .split("\n")
        .filter((line) => !/^import .* from "\.\/.*\.js";$/.test(line) && !/^import .* from "\.\/.*\.ts";$/.test(line))
        .join("\n")
        .trim();
    const a = readFileSync("supabase/functions/_shared/lead_alert_category_header.ts", "utf8");
    const b = readFileSync("vps/voice-bridge/src/lead-alert-category-header.ts", "utf8");
    expect(strip(b)).toBe(strip(a));
  });
});
