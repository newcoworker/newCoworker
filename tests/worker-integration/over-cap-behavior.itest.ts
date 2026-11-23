import { beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, serviceDb } from "./harness";
import { getOverCapBehavior, setOverCapBehavior } from "@/lib/db/businesses";

/**
 * businesses.over_cap_behavior is the owner's over-cap choice ('local' |
 * 'pause', default 'local'). These assertions hit the real table through the
 * real helpers. A mocked query builder cannot prove the column exists, the
 * CHECK constraint holds, or the default applies to a fresh row.
 */

describe("over_cap_behavior column", () => {
  let businessId: string;

  beforeAll(async () => {
    const db = serviceDb();
    businessId = await seedBusiness(db, "Over cap behavior default");
  });

  it("defaults a fresh business to local", async () => {
    const db = serviceDb();
    const { data, error } = await db
      .from("businesses")
      .select("over_cap_behavior")
      .eq("id", businessId)
      .maybeSingle();
    expect(error).toBeNull();
    expect((data as { over_cap_behavior: string } | null)?.over_cap_behavior).toBe("local");
    await expect(getOverCapBehavior(businessId, db as never)).resolves.toBe("local");
  });

  it("persists pause and reads it back through the helper", async () => {
    const db = serviceDb();
    await setOverCapBehavior(businessId, "pause", db as never);
    await expect(getOverCapBehavior(businessId, db as never)).resolves.toBe("pause");
    await setOverCapBehavior(businessId, "local", db as never);
    await expect(getOverCapBehavior(businessId, db as never)).resolves.toBe("local");
  });

  it("rejects values outside the enum", async () => {
    const db = serviceDb();
    const { error } = await db
      .from("businesses")
      .update({ over_cap_behavior: "mystery" })
      .eq("id", businessId);
    expect(error).not.toBeNull();
  });
});
