/**
 * deals_value_sums against the local database. A mocked builder cannot prove
 * the function, the won-window filter, the open-book filter, or the
 * service_role grant.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { seedBusiness, serviceDb } from "./harness";

let db: SupabaseClient;

beforeAll(() => {
  db = serviceDb();
});

describe("deals value sums", () => {
  it("sums the won window and the open book, and ignores the rest", async () => {
    const businessId = await seedBusiness(db, "Deal sums itest");
    const otherId = await seedBusiness(db, "Deal sums other");
    try {
      const { error } = await db.from("deals").insert([
        {
          business_id: businessId,
          title: "won in window",
          status: "won",
          value_cents: 5000,
          won_at: "2026-08-10T00:00:00.000Z"
        },
        {
          business_id: businessId,
          title: "won before the window",
          status: "won",
          value_cents: 9000,
          won_at: "2026-07-01T00:00:00.000Z"
        },
        { business_id: businessId, title: "open sized", status: "open", value_cents: 2000 },
        {
          business_id: businessId,
          title: "under contract",
          status: "under_contract",
          value_cents: 3000
        },
        { business_id: businessId, title: "open unsized", status: "open", value_cents: null },
        {
          business_id: businessId,
          title: "lost",
          status: "lost",
          value_cents: 8000,
          lost_at: "2026-08-10T00:00:00.000Z"
        },
        {
          business_id: otherId,
          title: "other won",
          status: "won",
          value_cents: 111,
          won_at: "2026-08-10T00:00:00.000Z"
        }
      ]);
      if (error) throw new Error(error.message);

      const { data, error: rpcError } = await db.rpc("deals_value_sums", {
        p_business_id: businessId,
        p_since: "2026-08-01T00:00:00.000Z"
      });
      if (rpcError) throw new Error(rpcError.message);
      const row = (Array.isArray(data) ? data[0] : data) as {
        won_value_cents: number | string;
        open_value_cents: number | string;
      };
      expect(Number(row.won_value_cents)).toBe(5000);
      expect(Number(row.open_value_cents)).toBe(5000);
    } finally {
      await db.from("businesses").delete().eq("id", businessId);
      await db.from("businesses").delete().eq("id", otherId);
    }
  });
});
