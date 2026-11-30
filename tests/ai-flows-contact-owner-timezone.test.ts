/**
 * Source pins for the worker's contactOwnerAgent
 * (supabase/functions/ai-flow-worker/index.ts).
 *
 * The worker is Deno-side and outside `npx tsc --noEmit` and the vitest
 * coverage gate, so these pins are the CI guard for the structural claim
 * Bugbot reviewed: a preferContactOwner first offer must resolve its claim
 * deadline and {{offer.deadline}} on the offered teammate's own clock, not
 * the location or business clock. The worker already passes agent.timezone
 * into resolveOfferWindow; what was missing was the zone on the RoutedAgent
 * contactOwnerAgent returns. The style matches
 * tests/ai-flows-solo-owner-routing.test.ts, which pins worker literals the
 * same way.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { resolveOfferWindow } from "../supabase/functions/_shared/ai_flows/steps";

const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");

/** The helper body, sliced so the pins cannot match elsewhere. */
const fnStart = worker.indexOf("async function contactOwnerAgent(");
const fnBody = worker.slice(fnStart, worker.indexOf("\nasync function ", fnStart + 10));

describe("contactOwnerAgent: preferred-owner offers carry the teammate timezone", () => {
  it("returns the owner's zone on the RoutedAgent, trimmed, like pickRosterAgent", () => {
    expect(fnStart).toBeGreaterThan(-1);
    // The zone is trimmed exactly the way pickRosterAgent trims it.
    expect(fnBody).toContain('const zone = typeof m.timezone === "string" ? m.timezone.trim() : "";');
    const retIdx = fnBody.indexOf("return { name: m.name");
    expect(retIdx).toBeGreaterThan(-1);
    const ret = fnBody.slice(retIdx, fnBody.indexOf(";", retIdx));
    expect(ret).toContain("...(zone ? { timezone: zone } : {})");
  });

  it("leaves the timezone off when the owner has no stored zone", () => {
    // The conditional spread means a blank or missing m.timezone yields no
    // timezone key at all, so resolveOfferWindow falls through to the
    // location, then the business, exactly as a roster pick with no zone
    // does. The return carries the zone only through the trimmed `zone`
    // variable, never the raw row value (the function's availability block
    // passes m.timezone to attachMemberClocks separately, which is not the
    // return).
    const retIdx = fnBody.indexOf("return { name: m.name");
    expect(retIdx).toBeGreaterThan(-1);
    const ret = fnBody.slice(retIdx, fnBody.indexOf(";", retIdx));
    expect(ret).not.toContain("timezone: m.timezone");
    expect(ret).toContain("...(zone ? { timezone: zone } : {})");
  });
});

describe("preferred-owner offer deadline resolves on the owner clock", () => {
  it("uses America/Phoenix for a Phoenix owner when the business is New York", () => {
    // The brief's exact scenario: preferred owner in America/Phoenix,
    // business in America/New_York, offer window timezone set to the staff
    // sentinel ("recipient" resolves at run time against the staff clock).
    // resolveOfferWindow is the call routeToTeamStep makes with the
    // agent.timezone contactOwnerAgent now returns.
    const window = { timezone: "recipient", quietStart: "21:00", quietEnd: "08:30" };
    expect(
      resolveOfferWindow({ vars: {}, businessTimezone: "America/New_York" }, window, "America/Phoenix")
        ?.timezone
    ).toBe("America/Phoenix");
    // And without an offered teammate the window still falls through to
    // the business clock, unchanged.
    expect(
      resolveOfferWindow({ vars: {}, businessTimezone: "America/New_York" }, window)?.timezone
    ).toBe("America/New_York");
  });
});
