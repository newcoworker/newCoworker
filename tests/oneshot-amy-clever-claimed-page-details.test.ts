/**
 * Read a Clever lead's details off the screen the claim leaves
 * (scripts/oneshot/amy-clever-claimed-page-details.ts).
 *
 * Clever's new portal (agents-beta.listwithclever.com, first in Amy's texts on
 * Dec 3 2026) shows "You just accepted a Clever referral" with the contact card
 * right after the claim click, and only "You have already claimed this one" on
 * any later visit to the link. "Clever Lead - Accept" read the details in a
 * second step that re-opened the link, so every lead since Dec 3 (runs
 * a6462eac, 52cc9651, dbde4c27) parsed as an empty name, phone, email, address
 * and price.
 */
import { describe, expect, it } from "vitest";
import {
  ACCEPT_STEP_ID,
  ALREADY_YOURS_TEXT,
  BLANK_GUARD_FIELDS,
  CITY_FIELD,
  CLAIMED_SCREEN_TEXT,
  READ_DETAILS_STEP_ID,
  READ_TYPE_STEP_ID,
  alreadyPatched,
  patchClaimedPageDetails,
  revertClaimedPageDetails,
} from "../scripts/oneshot/amy-clever-claimed-page-details";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";

type Step = Record<string, unknown> & { id: string; type: string };
type Def = { version: number; trigger: unknown; steps: Step[] };

const DETAIL_FIELDS = [
  {
    name: "lead_name",
    description: "The seller's full name from the contact card",
  },
  {
    name: "lead_phone",
    description: "The seller's mobile phone from the contact card",
  },
  {
    name: "lead_email",
    description: "The seller's email address from the contact card, or 'none'",
  },
  {
    name: "lead_address",
    description: "The property street address from the contact card",
  },
  {
    name: "price",
    description: "The home value shown on the lead page, or none",
  },
  { name: "price_band", description: "over_1m or under_1m" },
  { name: "price_gate", description: "team or ai" },
  { name: "price_digits", description: "The price as bare digits, or 0" },
];

/** Shaped like the live "Clever Lead - Accept" at the points this script touches. */
function fixture(): Def {
  return {
    version: 1,
    trigger: { channel: "sms", conditions: [{ type: "has_url" }] },
    steps: [
      {
        id: READ_TYPE_STEP_ID,
        type: "extract_text",
        fields: [{ name: "lead_type", description: "buyer or seller" }],
      },
      { id: "url", type: "extract_url", saveAs: "lead_url" },
      {
        id: ACCEPT_STEP_ID,
        type: "browse_action",
        urlVar: "lead_url",
        auth: { integrationLabel: "Clever" },
        actions: [
          {
            kind: "click_text",
            target: "Accept",
            alternateTargets: ["Claim this referral"],
          },
          { kind: "click_text_while_present", target: "Next" },
        ],
        skipWhenText: ["already been claimed", "no longer available"],
        continueWhenText: "you just accepted your",
      },
      {
        id: READ_DETAILS_STEP_ID,
        type: "browse_extract",
        urlVar: "lead_url",
        auth: { integrationLabel: "Clever" },
        skipWhenText: ["already been claimed", "no longer available"],
        fields: JSON.parse(JSON.stringify(DETAIL_FIELDS)),
        screenshot: true,
      },
      {
        id: "save_contact",
        type: "upsert_customer",
        phoneVar: "lead_phone",
        nameVar: "lead_name",
      },
    ],
  };
}

const step = (def: Def, id: string): Step => def.steps.find((s) => s.id === id) as Step;

describe("patchClaimedPageDetails", () => {
  it("reads the details inside the accept step, after the claimed screen is up", () => {
    const def = fixture();
    const { changed, problems } = patchClaimedPageDetails(def);
    expect(problems).toEqual([]);
    expect(changed.length).toBeGreaterThan(0);
    const accept = step(def, ACCEPT_STEP_ID);
    expect(accept.expectText).toBe(CLAIMED_SCREEN_TEXT);
    expect(accept.screenshot).toBe(true);
    // The same eight fields read_details reads, by value, so the two never drift apart.
    expect(accept.fields).toEqual(DETAIL_FIELDS);
    // The click actions are untouched.
    expect(accept.actions).toEqual(step(fixture(), ACCEPT_STEP_ID).actions);
  });

  it("matches both portals' confirmation and ends on a referral Amy already holds", () => {
    const def = fixture();
    patchClaimedPageDetails(def);
    const accept = step(def, ACCEPT_STEP_ID);
    expect(accept.continueWhenText).toBe("you just accepted");
    // "you just accepted" is a substring of both the old confirmation and the new heading.
    expect("You just accepted a Clever referral".toLowerCase()).toContain(
      accept.continueWhenText as string,
    );
    expect("You just accepted your referral".toLowerCase()).toContain(
      accept.continueWhenText as string,
    );
    expect(accept.skipWhenText).toEqual([
      "already been claimed",
      "no longer available",
      ALREADY_YOURS_TEXT,
    ]);
  });

  it("makes read_details a fallback that stops the run when everything is blank", () => {
    const def = fixture();
    patchClaimedPageDetails(def);
    const read = step(def, READ_DETAILS_STEP_ID);
    // Unconditional but non-destructive: "none" counts as empty for fillOnlyEmpty, and a
    // revisit must not replace the QT screenshot with the "already claimed" card.
    expect(read.when).toBeUndefined();
    expect(read.fillOnlyEmpty).toBe(true);
    expect(read.screenshot).toBeUndefined();
    expect(read.failWhenBlank).toEqual([...BLANK_GUARD_FIELDS]);
    // The fallback must never end the run on the new portal's "already claimed" card.
    expect(JSON.stringify(read.skipWhenText)).not.toContain(ALREADY_YOURS_TEXT);
  });

  it("adds the city so the alert can say where the lead is", () => {
    const def = fixture();
    patchClaimedPageDetails(def);
    const fields = step(def, READ_TYPE_STEP_ID).fields as Array<{
      name: string;
    }>;
    expect(fields.map((f) => f.name)).toEqual(["lead_type", CITY_FIELD.name]);
  });

  it("adds, removes and moves no step, so a parked run resumes where it was", () => {
    const def = fixture();
    patchClaimedPageDetails(def);
    expect(def.steps.map((s) => s.id)).toEqual(fixture().steps.map((s) => s.id));
  });

  it("produces a definition the flow validator accepts", () => {
    const def = fixture();
    patchClaimedPageDetails(def);
    expect(() => parseAiFlowDefinition(def)).not.toThrow();
  });

  it("is idempotent", () => {
    const def = fixture();
    patchClaimedPageDetails(def);
    const once = JSON.stringify(def);
    expect(alreadyPatched(def)).toBe(true);
    const again = patchClaimedPageDetails(def);
    expect(again.changed).toEqual([]);
    expect(JSON.stringify(def)).toBe(once);
  });

  it("refuses to guess when the live shape has moved", () => {
    const def = fixture();
    def.steps = def.steps.filter((s) => s.id !== READ_DETAILS_STEP_ID);
    const { changed, problems } = patchClaimedPageDetails(def);
    expect(changed).toEqual([]);
    expect(problems.join(" ")).toContain(READ_DETAILS_STEP_ID);

    const noEmail = fixture();
    const read = step(noEmail, READ_DETAILS_STEP_ID);
    read.fields = (read.fields as Array<{ name: string }>).filter((f) => f.name !== "lead_email");
    expect(patchClaimedPageDetails(noEmail).problems.join(" ")).toContain("lead_email");
    // Nothing was written to the accept step on a refusal.
    expect(step(noEmail, ACCEPT_STEP_ID).fields).toBeUndefined();
  });
});

describe("revertClaimedPageDetails", () => {
  it("puts the steps back exactly as they were", () => {
    const def = fixture();
    patchClaimedPageDetails(def);
    const changed = revertClaimedPageDetails(def);
    expect(changed.length).toBeGreaterThan(0);
    expect(def).toEqual(fixture());
  });

  it("does nothing on an unpatched definition", () => {
    const def = fixture();
    expect(revertClaimedPageDetails(def)).toEqual([]);
    expect(def).toEqual(fixture());
  });
});
