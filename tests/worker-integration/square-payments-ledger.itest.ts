/**
 * upsert_square_payments RPC merge rules against the integration
 * database. The stale-snapshot and concurrent-erasure protections live
 * in SQL, so a mocked query builder cannot prove them: seed a newer
 * refunded row, upsert an older snapshot over it, redact a row and
 * upsert identity back at it, and read what actually stuck.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { seedBusiness, serviceDb, SUPABASE_URL } from "./harness";
import { useLocalStackEnv } from "./guarded-fetch";
import { upsertSquarePayments } from "@/lib/db/square-payment-ledger";
import type { SquarePaymentRecord } from "@/lib/square/payloads";

let db: SupabaseClient;

beforeAll(() => {
  useLocalStackEnv(SUPABASE_URL);
  db = serviceDb();
});

function record(over: Partial<SquarePaymentRecord> = {}): SquarePaymentRecord {
  return {
    id: "PAY-ITEST-1",
    orderId: null,
    locationId: "LOC",
    status: "COMPLETED",
    sourceType: "CARD",
    amountCents: 10000,
    tipCents: 0,
    refundedCents: 0,
    currency: "USD",
    customerId: "CUST1",
    buyerEmail: "liz@example.com",
    createdAt: "2026-12-20T18:00:00Z",
    updatedAt: "2026-12-20T19:00:00Z",
    ...over
  };
}

async function readRow(businessId: string, paymentId: string) {
  const { data, error } = await db
    .from("square_payments")
    .select(
      "status,amount_cents,refunded_cents,customer_id,buyer_email,buyer_phone,buyer_redacted,updated_at_square"
    )
    .eq("business_id", businessId)
    .eq("square_payment_id", paymentId)
    .single();
  if (error) throw new Error(error.message);
  return data as Record<string, unknown>;
}

describe("upsert_square_payments RPC", () => {
  it("an older updated_at_square does not overwrite newer state", async () => {
    const businessId = await seedBusiness(db, "Square ledger stale");
    await upsertSquarePayments(
      businessId,
      [
        {
          ...record({
            status: "COMPLETED",
            refundedCents: 10000,
            updatedAt: "2026-12-21T10:00:00Z"
          }),
          buyerPhone: "+14805550100"
        }
      ],
      db as never
    );
    // Stale sync snapshot from before the refund landed.
    await upsertSquarePayments(
      businessId,
      [
        {
          ...record({ refundedCents: 0, updatedAt: "2026-12-20T19:00:00Z" }),
          buyerPhone: null
        }
      ],
      db as never
    );
    const row = await readRow(businessId, "PAY-ITEST-1");
    expect(row.refunded_cents).toBe(10000);
    expect(row.status).toBe("COMPLETED");
    expect(new Date(String(row.updated_at_square)).toISOString()).toBe(
      "2026-12-21T10:00:00.000Z"
    );
    // Identity coalesces: the stale null phone did not wipe the fill.
    expect(row.buyer_phone).toBe("+14805550100");

    // A null incoming timestamp also preserves newer state.
    await upsertSquarePayments(
      businessId,
      [{ ...record({ refundedCents: 0, updatedAt: null }), buyerPhone: null }],
      db as never
    );
    expect((await readRow(businessId, "PAY-ITEST-1")).refunded_cents).toBe(10000);

    // A newer snapshot does move the mutable columns.
    await upsertSquarePayments(
      businessId,
      [
        {
          ...record({ amountCents: 12000, updatedAt: "2026-12-22T10:00:00Z" }),
          buyerPhone: null
        }
      ],
      db as never
    );
    const newer = await readRow(businessId, "PAY-ITEST-1");
    expect(newer.amount_cents).toBe(12000);
    expect(newer.refunded_cents).toBe(0);
  });

  it("a redacted row stays redacted with null identity", async () => {
    const businessId = await seedBusiness(db, "Square ledger redacted");
    await upsertSquarePayments(
      businessId,
      [{ ...record({ id: "PAY-ITEST-2" }), buyerPhone: "+14805550100" }],
      db as never
    );
    const { error } = await db
      .from("square_payments")
      .update({
        buyer_email: null,
        buyer_phone: null,
        customer_id: null,
        buyer_redacted: true
      })
      .eq("business_id", businessId)
      .eq("square_payment_id", "PAY-ITEST-2");
    if (error) throw new Error(error.message);

    // In-flight sync that read the row before the erasure writes back.
    await upsertSquarePayments(
      businessId,
      [
        {
          ...record({ id: "PAY-ITEST-2", updatedAt: "2026-12-22T10:00:00Z" }),
          buyerPhone: "+14805550100"
        }
      ],
      db as never
    );
    const row = await readRow(businessId, "PAY-ITEST-2");
    expect(row.buyer_redacted).toBe(true);
    expect(row.customer_id).toBeNull();
    expect(row.buyer_email).toBeNull();
    expect(row.buyer_phone).toBeNull();
  });
});
