import { describe, it } from "vitest";
import {
  AVAILABILITY_PROVIDERS,
  runAvailabilityProvider,
  runPrimaryCalendarIncident
} from "../availability-confirmation-scenarios";

/**
 * Provider matrix for every booking source the platform can read.
 * Deterministic mocks, no live model: the send-time guard is the contract,
 * and a live generation would only restate the prompt.
 *
 * Each provider covers a busy or outside-hours request, an open request,
 * a Pacific ask against an Eastern business, a failed lookup, and a day
 * with no openings whose next real slots are on later days.
 */
describe("availability confirmation, every booking provider", () => {
  for (const provider of AVAILABILITY_PROVIDERS) {
    it(`${provider}: busy, open, cross-timezone, lookup failure, no openings today`, async () => {
      await runAvailabilityProvider(provider);
    });
  }
});

describe("primary calendar, no fallback", () => {
  it("hands off a dead primary, keeps a healthy primary, and answers a double text once", async () => {
    await runPrimaryCalendarIncident();
  });
});
