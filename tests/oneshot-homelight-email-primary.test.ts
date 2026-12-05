import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import { buildDefinition } from "../scripts/oneshot/seed-homelight-lead-aiflow";
import {
  homeLightEmailPrimaryApplied,
  patchDefinition,
  UNCONFIRMED_OFFER
} from "../scripts/oneshot/homelight-email-primary-definition";

// The live fixture lives in newcoworker/newCoworker-private, mounted at
// .nc-private and reached through the tests/fixtures symlink. CI checks out
// the public repo without the private submodule, so the symlink dangles and
// the file is absent; load conditionally and skip there, run wherever it is
// populated.
const LIVE_FIXTURE = new URL("./fixtures/homelight-referral-live-2026-10-13.json", import.meta.url);
const live = existsSync(LIVE_FIXTURE) ? JSON.parse(readFileSync(LIVE_FIXTURE, "utf8")) : null;

function trunk(def: { steps: Array<{ id?: string }> }): string[] {
  return def.steps.map((step) => String(step.id));
}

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

describe.skipIf(!existsSync(LIVE_FIXTURE))("HomeLight email-primary patch", () => {
  it("reads the email before the portal and still offers an unconfirmed claim", () => {
    const def = structuredClone(live);
    const edits = patchDefinition(def);
    expect(edits.length).toBeGreaterThan(0);
    expect(() => parseAiFlowDefinition(def)).not.toThrow();
    expect(homeLightEmailPrimaryApplied(def)).toBe(true);
    expect(patchDefinition(def)).toEqual([]);
    expect(homeLightEmailPrimaryApplied(def)).toBe(true);

    const ids = trunk(def);
    expect(ids.indexOf("email_now")).toBe(ids.indexOf("alert") + 1);
    expect(ids.indexOf("unclaimed_email_read")).toBe(ids.indexOf("card") + 1);
    expect(ids.indexOf("unclaimed_email_read")).toBeLessThan(ids.indexOf("offer_gate"));
    expect(ids.length).toBeLessThanOrEqual(30);

    const emailNow = find(def, "email_now");
    expect(emailNow?.fillOnlyEmpty).toBe(false);
    expect(emailNow?.when).toBeUndefined();
    expect(emailNow?.continueOnFailure).toBe(true);
    const recheck = find(def, "unclaimed_email_read");
    expect(recheck?.continueOnFailure).toBe(true);

    const click = find(def, "claim_click") as {
      continueWhenMissingControl?: boolean;
      missingControlSaveAs?: string;
      actions?: Array<{ alternateTargets?: string[] }>;
    };
    expect(click.continueWhenMissingControl).toBe(true);
    expect(click.missingControlSaveAs).toBe("claim_click_miss");
    expect(click.actions?.[0].alternateTargets).toEqual([
      '[data-test="submit-claim-referral"]',
      "Claim referral"
    ]);

    const route = find(def, "route_unconfirmed") as { offerTemplate?: string };
    expect(route.offerTemplate).toBe(UNCONFIRMED_OFFER);
    expect(route.offerTemplate).toContain("{{vars.lead_phone}}");

    const team = find(def, "route") as { offerTemplate?: string };
    expect(team.offerTemplate).toContain("Phone: {{vars.lead_phone}}");

    const options = def.options as Record<string, unknown>;
    expect(options.dedupeLeadRunsByFields).toEqual(["lead_first_name", "price", "city"]);
    expect(options.dedupeLeadRunsWindowMinutes).toBe(720);
    expect(options.idempotentLeadMessages).toBe(true);
    expect(options.alertOnRunFailure).toBe(true);
    expect(options.dedupeLeadRuns).toBe(true);

    const never = JSON.stringify(def);
    expect(never).toContain("no phone in the notification email or the portal");
    expect(never).not.toContain("also has no phone.");
  });

  it("lets a later run mark an already-placed mailbox read as optional", () => {
    const def = structuredClone(live);
    patchDefinition(def);
    const emailNow = find(def, "email_now");
    const recheck = find(def, "unclaimed_email_read");
    delete emailNow?.continueOnFailure;
    delete recheck?.continueOnFailure;
    expect(homeLightEmailPrimaryApplied(def)).toBe(false);
    expect(patchDefinition(def)).toEqual([
      "email_now: a mailbox failure does not block the team offer",
      "unclaimed_email_read: a mailbox failure does not block the team offer"
    ]);
    expect(emailNow?.continueOnFailure).toBe(true);
    expect(recheck?.continueOnFailure).toBe(true);
    expect(homeLightEmailPrimaryApplied(def)).toBe(true);
    expect(patchDefinition(def)).toEqual([]);
  });

  it("rejects a definition with no steps", () => {
    expect(() => patchDefinition({} as { steps: never[] })).toThrow(/steps/);
  });

  it("puts the same email read on the starter template, ahead of the offer", () => {
    const def = buildDefinition({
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
    }) as { steps: Array<{ id?: string; type?: string }>; options?: Record<string, unknown> };
    expect(() => parseAiFlowDefinition(def)).not.toThrow();
    const ids = def.steps.map((step) => step.id);
    expect(ids.indexOf("email_now")).toBeGreaterThan(ids.indexOf("alert"));
    expect(ids.indexOf("email_now")).toBeLessThan(ids.indexOf("route"));
    const emailNow = def.steps.find((step) => step.id === "email_now") as { continueOnFailure?: boolean };
    expect(emailNow.continueOnFailure).toBe(true);
    expect(def.options?.alertOnRunFailure).toBe(true);
    expect(def.options?.idempotentLeadMessages).toBe(true);
    const offer = def.steps.find((step) => step.id === "route") as { offerTemplate?: string };
    expect(offer.offerTemplate).toContain("{{vars.lead_phone}}");
  });

  it("keeps a real newline before the sender in the default lead email body", () => {
    // The redaction once ate the n of \n in the signature, leaving a \r
    // escape, so the seeded flow's signature read as a carriage return plus
    // a garbled address. The default body is module-private, so this pins
    // the source literal directly.
    const source = readFileSync(
      new URL("../scripts/oneshot/seed-homelight-lead-aiflow.ts", import.meta.url),
      "utf8"
    );
    expect(source).not.toContain("\\redacted15@example.com");
    expect(source).toContain("\\nredacted15@example.com\\n");
  });
});
