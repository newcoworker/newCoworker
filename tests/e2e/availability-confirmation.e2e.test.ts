import { describe, it } from "vitest";
import {
  AVAILABILITY_PROVIDERS,
  runAvailabilityProvider
} from "../availability-confirmation-scenarios";

/**
 * Provider matrix for every booking source the platform can read.
 * Deterministic mocks, no live model: the send-time guard is the contract,
 * and a live generation would only restate the prompt.
 *
 * Each provider covers a busy or outside-hours request, an open request,
 * a Pacific ask against an Eastern business, and a failed lookup.
 */
describe("availability confirmation, every booking provider", () => {
  for (const provider of AVAILABILITY_PROVIDERS) {
    it(`${provider}: busy slot, open slot, cross-timezone, lookup failure`, async () => {
      await runAvailabilityProvider(provider);
    });
  }
});
