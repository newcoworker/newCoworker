import { describe, expect, it } from "vitest";
import {
  locationSlotForStep,
  resolveRunLocationTimezone,
  stepNamesLocation,
  type RunLocationSupabase
} from "../supabase/functions/_shared/ai_flows/run_location";

// Inline fixtures: no migration, no seed rows. The stub answers the one
// business_locations query the helper makes, keyed by business + location id.
const BUSINESS_ID = "biz-ba-fitness";
const WLC_DENVER_ID = "loc-wlc-denver";
const EASTERN_CLINIC_ID = "loc-eastern-clinic";

function stubDb(rows: Record<string, string | null>): RunLocationSupabase {
  return {
    from(table: string) {
      if (table !== "business_locations") throw new Error(`unexpected table ${table}`);
      return {
        select(_columns: string) {
          const filters: Record<string, string> = {};
          const query = {
            eq(column: string, value: string) {
              filters[column] = value;
              return query;
            },
            async maybeSingle() {
              const zone = rows[`${filters.business_id}:${filters.id}`];
              return { data: zone === undefined ? null : { timezone: zone }, error: null };
            }
          };
          return query;
        }
      };
    }
  };
}

describe("resolveRunLocationTimezone", () => {
  const rows = {
    [`${BUSINESS_ID}:${WLC_DENVER_ID}`]: "America/Denver",
    [`${BUSINESS_ID}:${EASTERN_CLINIC_ID}`]: "America/New_York"
  };

  it("resolves a Weight Loss Champion lead to Mountain time", async () => {
    await expect(
      resolveRunLocationTimezone(stubDb(rows), BUSINESS_ID, {
        clinic_location_id: WLC_DENVER_ID
      })
    ).resolves.toBe("America/Denver");
  });

  it("keeps an Eastern clinic on Eastern time", async () => {
    await expect(
      resolveRunLocationTimezone(stubDb(rows), BUSINESS_ID, {
        clinic_location_id: EASTERN_CLINIC_ID
      })
    ).resolves.toBe("America/New_York");
  });

  it("answers undefined when the trigger carries no clinic location", async () => {
    await expect(resolveRunLocationTimezone(stubDb(rows), BUSINESS_ID, {})).resolves.toBeUndefined();
    await expect(
      resolveRunLocationTimezone(stubDb(rows), BUSINESS_ID, { clinic_location_id: "  " })
    ).resolves.toBeUndefined();
    await expect(
      resolveRunLocationTimezone(stubDb(rows), BUSINESS_ID, { clinic_location_id: 42 })
    ).resolves.toBeUndefined();
  });

  it("answers undefined for an unknown location id", async () => {
    await expect(
      resolveRunLocationTimezone(stubDb(rows), BUSINESS_ID, {
        clinic_location_id: "loc-no-such-clinic"
      })
    ).resolves.toBeUndefined();
  });

  it("answers undefined for another business's location id", async () => {
    await expect(
      resolveRunLocationTimezone(stubDb(rows), "biz-someone-else", {
        clinic_location_id: WLC_DENVER_ID
      })
    ).resolves.toBeUndefined();
  });

  it("answers undefined when the row has a blank zone", async () => {
    const blank = { [`${BUSINESS_ID}:${WLC_DENVER_ID}`]: "" };
    await expect(
      resolveRunLocationTimezone(stubDb(blank), BUSINESS_ID, {
        clinic_location_id: WLC_DENVER_ID
      })
    ).resolves.toBeUndefined();
    const nulled = { [`${BUSINESS_ID}:${WLC_DENVER_ID}`]: null };
    await expect(
      resolveRunLocationTimezone(stubDb(nulled), BUSINESS_ID, {
        clinic_location_id: WLC_DENVER_ID
      })
    ).resolves.toBeUndefined();
  });

  it("trusts the row, never the trigger's clinic_timezone string", async () => {
    // A forged or stale zone on the trigger must not move the clock: an
    // unknown id answers undefined even when the trigger names Denver.
    await expect(
      resolveRunLocationTimezone(stubDb(rows), BUSINESS_ID, {
        clinic_location_id: "loc-no-such-clinic",
        clinic_timezone: "America/Denver"
      })
    ).resolves.toBeUndefined();
    // And a known id answers the row's zone even when the trigger disagrees.
    await expect(
      resolveRunLocationTimezone(stubDb(rows), BUSINESS_ID, {
        clinic_location_id: EASTERN_CLINIC_ID,
        clinic_timezone: "America/Denver"
      })
    ).resolves.toBe("America/New_York");
  });

  it("trims a padded location id and zone", async () => {
    await expect(
      resolveRunLocationTimezone(stubDb(rows), BUSINESS_ID, {
        clinic_location_id: ` ${WLC_DENVER_ID} `
      })
    ).resolves.toBe("America/Denver");
    const padded = { [`${BUSINESS_ID}:${WLC_DENVER_ID}`]: " America/Denver " };
    await expect(
      resolveRunLocationTimezone(stubDb(padded), BUSINESS_ID, {
        clinic_location_id: WLC_DENVER_ID
      })
    ).resolves.toBe("America/Denver");
  });

  it("answers undefined on a query error instead of throwing", async () => {
    const failing: RunLocationSupabase = {
      from() {
        return {
          select() {
            const query = {
              eq() {
                return query;
              },
              async maybeSingle() {
                return { data: null, error: { message: "boom" } };
              }
            };
            return query;
          }
        };
      }
    };
    await expect(
      resolveRunLocationTimezone(failing, BUSINESS_ID, { clinic_location_id: WLC_DENVER_ID })
    ).resolves.toBeUndefined();
  });

  it("answers undefined when the client throws instead of throwing", async () => {
    const throwing: RunLocationSupabase = {
      from() {
        throw new Error("box unreachable");
      }
    };
    await expect(
      resolveRunLocationTimezone(throwing, BUSINESS_ID, { clinic_location_id: WLC_DENVER_ID })
    ).resolves.toBeUndefined();
  });
});

describe("locationSlotForStep", () => {
  const clinic = "America/Denver";
  const named = stepNamesLocation({ locationId: " loc-phoenix " });
  const unnamed = stepNamesLocation({});

  it("uses the clinic when the step names no location", () => {
    expect(named).not.toBe(unnamed);
    expect(unnamed).toBe(stepNamesLocation({ locationId: "  " }));
    expect(unnamed).toBe(stepNamesLocation({ locationId: 42 }));
    expect(locationSlotForStep(unnamed, undefined, clinic)).toBe(clinic);
  });

  it("keeps a resolved step location ahead of the clinic", () => {
    expect(named).toBe(stepNamesLocation({ locationId: "loc-phoenix" }));
    expect(locationSlotForStep(named, "America/Phoenix", clinic)).toBe("America/Phoenix");
  });

  it("does not use the clinic when a named location cannot be resolved", () => {
    // Missing row, blank zone, or a read failure: the slot stays unset so
    // the business zone decides. The clinic must not fill that gap.
    expect(locationSlotForStep(named, undefined, clinic)).toBeUndefined();
    expect(locationSlotForStep(unnamed, undefined, undefined)).toBeUndefined();
  });
});
