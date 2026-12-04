import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import { buildDefinition } from "../scripts/oneshot/seed-homelight-lead-aiflow";
import { patchDefinition as patchEmailPrimary } from "../scripts/oneshot/homelight-email-primary-definition";
import {
  ARRIVAL_MESSAGE,
  CONTACT_ADDRESS_DESCRIPTION,
  EMAIL_ADDRESS_DESCRIPTION,
  homeLightPortalContactApplied,
  patchDefinition
} from "../scripts/oneshot/homelight-portal-contact-definition";

// The live fixture lives in newcoworker/newCoworker-private, mounted at
// .nc-private and reached through the tests/fixtures symlink. CI checks out
// the public repo without the private submodule, so the symlink dangles and
// the file is absent; load conditionally and skip there, run wherever it is
// populated.
const LIVE_FIXTURE = new URL("./fixtures/homelight-referral-live-2026-10-13.json", import.meta.url);
const live = existsSync(LIVE_FIXTURE) ? JSON.parse(readFileSync(LIVE_FIXTURE, "utf8")) : null;

function find(def: { steps: unknown[] }, id: string): Record<string, unknown> | undefined {
  const walk = (steps: unknown[]): Record<string, unknown> | undefined => {
    for (const step of steps as Array<Record<string, unknown>>) {
      if (step.id === id) return step;
      for (const arm of (step.branches as Array<{ steps?: unknown[] }> | undefined) ?? []) {
        const hit = walk(arm.steps ?? []);
        if (hit) return hit;
      }
      const elseHit = walk((step.else as unknown[]) ?? []);
      if (elseHit) return elseHit;
    }
    return undefined;
  };
  return walk(def.steps);
}

const seedOpts = {
  integrationLabel: "HomeLight",
  matchText: "HomeLight Referral",
  claimButtonText: "Call me to claim referral",
  agentName: "Dave Lane",
  responseMinutes: 5,
  qtEmailTo: "amy@example.com",
  qtSubject: "QT",
  leadEmailSubject: "Hello",
  leadEmailBody: "Hello",
  leadSms: "Hello",
  leadEmailConnectionId: null,
  ownerTimezone: "America/Phoenix",
  emailConnectionId: "9ddd5344-14f2-46df-a89d-dddc2d50e944",
  emailFromContains: "homelight.com",
  emailLookbackMinutes: 60
};

describe.skipIf(!existsSync(LIVE_FIXTURE))("HomeLight portal contact patch", () => {
  it("pings on arrival and reads Contact Details before each team offer", () => {
    const def = structuredClone(live);
    patchEmailPrimary(def);
    const edits = patchDefinition(def);
    expect(edits.length).toBeGreaterThan(0);
    expect(() => parseAiFlowDefinition(def)).not.toThrow();
    expect(homeLightPortalContactApplied(def)).toBe(true);
    expect(patchDefinition(def)).toEqual([]);
    expect(def.steps.length).toBeLessThanOrEqual(30);

    const ids = def.steps.map((step: { id?: string }) => step.id);
    expect(ids.indexOf("arrival_ping")).toBe(ids.indexOf("alert") + 1);
    expect(ids.indexOf("arrival_ping")).toBeLessThan(ids.indexOf("email_now"));

    const ping = find(def, "arrival_owner") as { message?: string };
    expect(ping.message).toBe(ARRIVAL_MESSAGE);
    expect(ping.message).not.toContain("{{vars.lead_phone}}");

    for (const routeId of ["route", "route_text", "route_unconfirmed"]) {
      const gate = find(def, `contact_named_${routeId}`) as {
        branches?: Array<{ condition?: { blank?: boolean; equals?: string } }>;
        else?: Array<{ id?: string }>;
      };
      expect(gate.branches?.[0]?.condition).toEqual({ var: "lead_first_name", blank: true });
      expect(gate.branches?.[1]?.condition).toEqual({ var: "lead_first_name", equals: "none" });
      expect(gate.else?.map((step) => step.id)).toEqual([
        `contact_details_${routeId}`,
        `details_owner_${routeId}`,
        `details_team_${routeId}`
      ]);
      const read = find(def, `contact_details_${routeId}`) as {
        type?: string;
        actions?: Array<{ target?: string }>;
        continueWhenMissingControl?: boolean;
      };
      expect(read.type).toBe("browse_action");
      expect(read.continueWhenMissingControl).toBe(true);
      expect(read.actions?.map((action) => action.target).join(" ")).toContain("Contact Details");
      expect(find(def, `details_owner_${routeId}`)).toBeTruthy();
      expect(find(def, `details_team_${routeId}`)).toBeTruthy();
    }

    const emailNow = find(def, "email_now") as {
      fillOnlyEmpty?: boolean;
      continueOnFailure?: boolean;
      fields?: Array<{ name?: string; description?: string }>;
    };
    expect(emailNow.fillOnlyEmpty).toBe(true);
    expect(emailNow.continueOnFailure).toBe(true);
    expect(emailNow.fields?.find((field) => field.name === "lead_address")?.description).toBe(
      EMAIL_ADDRESS_DESCRIPTION
    );

    const wait = find(def, "wait_hl_call2") as { when?: { blank?: boolean; var?: string } };
    expect(wait.when).toEqual({ var: "claim_again_click", blank: true });

    const route = find(def, "route") as { offerTemplate?: string };
    expect(route.offerTemplate).toContain("Phone: {{vars.lead_phone}}");
    expect(route.offerTemplate).toContain("Email: {{vars.lead_email}}");

    const card = find(def, "contact_details_route") as {
      fields?: Array<{ name?: string; description?: string }>;
    };
    expect(card.fields?.find((field) => field.name === "lead_address")?.description).toBe(
      CONTACT_ADDRESS_DESCRIPTION
    );
    expect(CONTACT_ADDRESS_DESCRIPTION.length).toBeLessThanOrEqual(300);
    expect(EMAIL_ADDRESS_DESCRIPTION.length).toBeLessThanOrEqual(300);
  });

  it("patches the Oct 13 fixture that has no email-primary step yet", () => {
    const def = structuredClone(live);
    expect(patchDefinition(def).length).toBeGreaterThan(0);
    expect(() => parseAiFlowDefinition(def)).not.toThrow();
    expect(homeLightPortalContactApplied(def)).toBe(true);
    expect(def.steps.length).toBeLessThanOrEqual(30);
  });

  it("puts the same reads on the starter, ahead of the offer", () => {
    const def = buildDefinition(seedOpts) as { steps: Array<{ id?: string }>; options?: unknown };
    expect(() => parseAiFlowDefinition(def)).not.toThrow();
    const ids = def.steps.map((step) => step.id);
    expect(ids.indexOf("arrival_ping")).toBe(ids.indexOf("alert") + 1);
    expect(ids.indexOf("contact_named_route")).toBeLessThan(ids.indexOf("route"));
    expect(find(def, "contact_details_route")).toBeTruthy();
    expect(find(def, "details_team_route")).toBeTruthy();
    expect(homeLightPortalContactApplied(def)).toBe(true);
  });

  it("rejects a definition with no steps and a full trunk", () => {
    expect(() => patchDefinition({} as { steps: never[] })).toThrow(/steps/);
    const packed = {
      steps: [
        { id: "alert", type: "extract_text", fields: [{ name: "lead_first_name", description: "name" }] },
        ...Array.from({ length: 29 }, (_, i) => ({ id: `s${i}`, type: "sleep", minutes: 1 }))
      ]
    };
    expect(() => patchDefinition(packed)).toThrow(/30/);
  });

  it("moves an arrival ping that landed behind the mailbox read", () => {
    const def = structuredClone(live);
    patchDefinition(def);
    const ping = def.steps.splice(
      def.steps.findIndex((step: { id?: string }) => step.id === "arrival_ping"),
      1
    )[0];
    def.steps.push(ping);
    expect(homeLightPortalContactApplied(def)).toBe(false);
    expect(patchDefinition(def)).toContain(
      "move arrival_ping to immediately after the alert, ahead of the mailbox read"
    );
    expect(def.steps[def.steps.findIndex((step: { id?: string }) => step.id === "alert") + 1].id).toBe(
      "arrival_ping"
    );
  });
});
