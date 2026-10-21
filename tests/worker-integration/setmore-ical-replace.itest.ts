import { afterEach, describe, expect, it } from "vitest";
import { seedBusiness, serviceDb } from "./harness";

/**
 * replace_setmore_ical_blocks against the local stack.
 *
 * A mocked client cannot prove that a removed appointment stops blocking
 * time, that a Zapier row survives an iCal replace, or that a bad payload
 * leaves the previous rows in place.
 */

const db = serviceDb();
const created: string[] = [];

async function seedBusy(
  businessId: string,
  source: "ical" | "zapier",
  externalId: string,
  startsAt: string
): Promise<void> {
  const { error } = await db.from("setmore_busy_blocks").insert({
    business_id: businessId,
    source,
    external_id: externalId,
    status: "active",
    starts_at: startsAt,
    ends_at: "2026-07-01T16:00:00.000Z",
    title: externalId
  });
  if (error) throw new Error(`seed busy: ${error.message}`);
}

async function rows(businessId: string): Promise<Array<{ source: string; external_id: string; starts_at: string }>> {
  const { data, error } = await db
    .from("setmore_busy_blocks")
    .select("source, external_id, starts_at")
    .eq("business_id", businessId)
    .order("source")
    .order("external_id");
  if (error) throw new Error(`read busy: ${error.message}`);
  return (data ?? []).map((row) => ({
    source: String(row.source),
    external_id: String(row.external_id),
    starts_at: new Date(String(row.starts_at)).toISOString()
  }));
}

afterEach(async () => {
  for (const businessId of created.splice(0)) {
    await db.from("businesses").delete().eq("id", businessId);
  }
});

describe("setmore iCal replace", () => {
  it("swaps iCal rows in one call and keeps Zapier rows", async () => {
    const businessId = await seedBusiness(db, "Setmore iCal replace");
    created.push(businessId);
    await seedBusy(businessId, "ical", "stay", "2026-07-01T15:00:00.000Z");
    await seedBusy(businessId, "ical", "gone", "2026-07-01T15:00:00.000Z");
    await seedBusy(businessId, "zapier", "zap", "2026-07-01T15:00:00.000Z");

    const bad = await db.rpc("replace_setmore_ical_blocks", {
      p_business_id: businessId,
      p_blocks: [{ external_id: "fresh", status: "active", starts_at: "not-a-time", ends_at: "2026-07-01T16:00:00.000Z" }]
    });
    expect(bad.error).toBeTruthy();
    expect(await rows(businessId)).toEqual([
      { source: "ical", external_id: "gone", starts_at: "2026-07-01T15:00:00.000Z" },
      { source: "ical", external_id: "stay", starts_at: "2026-07-01T15:00:00.000Z" },
      { source: "zapier", external_id: "zap", starts_at: "2026-07-01T15:00:00.000Z" }
    ]);

    const replaced = await db.rpc("replace_setmore_ical_blocks", {
      p_business_id: businessId,
      p_blocks: [
        {
          external_id: "stay",
          status: "active",
          starts_at: "2026-07-02T15:00:00.000Z",
          ends_at: "2026-07-02T16:00:00.000Z",
          title: "Moved"
        },
        {
          external_id: "fresh",
          status: "active",
          starts_at: "2026-07-03T15:00:00.000Z",
          ends_at: "2026-07-03T16:00:00.000Z"
        },
        {
          external_id: "fresh",
          status: "active",
          starts_at: "2026-07-04T15:00:00.000Z",
          ends_at: "2026-07-04T16:00:00.000Z",
          title: "duplicate id"
        }
      ]
    });
    expect(replaced.error).toBeNull();
    expect(await rows(businessId)).toEqual([
      { source: "ical", external_id: "fresh", starts_at: "2026-07-03T15:00:00.000Z" },
      { source: "ical", external_id: "stay", starts_at: "2026-07-02T15:00:00.000Z" },
      { source: "zapier", external_id: "zap", starts_at: "2026-07-01T15:00:00.000Z" }
    ]);

    const cleared = await db.rpc("replace_setmore_ical_blocks", {
      p_business_id: businessId,
      p_blocks: []
    });
    expect(cleared.error).toBeNull();
    expect(await rows(businessId)).toEqual([
      { source: "zapier", external_id: "zap", starts_at: "2026-07-01T15:00:00.000Z" }
    ]);
  });
});
