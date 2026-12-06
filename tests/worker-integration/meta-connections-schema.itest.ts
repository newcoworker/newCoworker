import { afterAll, afterEach, describe, expect, it } from "vitest";
import { seedBusiness, serviceDb } from "./harness";

/**
 * Multi-Meta-Page schema (PR 2 of 6), against the local stack. The
 * one-row-per-business unique index is gone; the narrower guard is a
 * partial unique index allowing at most one unfinished add (page_id
 * null) per business. The label column names each connected Page.
 */
describe("meta connections schema (multi-Page, PR 2 of 6)", () => {
  const db = serviceDb();
  const businessIds: string[] = [];

  async function business(name: string): Promise<string> {
    const id = await seedBusiness(db, name);
    businessIds.push(id);
    return id;
  }

  async function insertConnection(
    businessId: string,
    over: Record<string, unknown> = {}
  ) {
    return db.from("meta_connections").insert({
      business_id: businessId,
      status: "pending",
      is_active: true,
      ...over
    });
  }

  afterEach(async () => {
    if (businessIds.length === 0) return;
    await db.from("meta_connections").delete().in("business_id", businessIds);
  });

  afterAll(async () => {
    if (businessIds.length === 0) return;
    await db.from("businesses").delete().in("id", businessIds);
  });

  it("allows several rows per business, but at most one unfinished add", async () => {
    const id = await business("CAPI schema multi");
    // Two finished connections on distinct Pages: allowed.
    const first = await insertConnection(id, { page_id: "page-schema-1", status: "active" });
    expect(first.error).toBeNull();
    const second = await insertConnection(id, { page_id: "page-schema-2", status: "active" });
    expect(second.error).toBeNull();
    // One unfinished add (page_id null): allowed.
    const pending = await insertConnection(id, { page_id: null });
    expect(pending.error).toBeNull();
    // A second unfinished add for the same business: refused.
    const dup = await insertConnection(id, { page_id: null });
    expect(dup.error).not.toBeNull();
    expect(dup.error?.message).toMatch(/duplicate/i);
  });

  it("stores and returns the owner label", async () => {
    const id = await business("CAPI schema label");
    const { error } = await insertConnection(id, {
      page_id: "page-schema-label",
      status: "active",
      label: "Downtown office"
    });
    expect(error).toBeNull();
    const { data, error: readError } = await db
      .from("meta_connections")
      .select("label")
      .eq("business_id", id)
      .single();
    expect(readError).toBeNull();
    expect((data as { label: string | null } | null)?.label).toBe("Downtown office");
  });
});
