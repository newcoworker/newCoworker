/**
 * The email-axis erasure filter is a real PostgREST predicate a mocked
 * builder cannot prove: `.or("lead_phone.is.null,lead_phone.eq.")` must keep
 * another lead's queued rows when two leads share one email, while still
 * deleting rows with no phone at all.
 *
 * The deletes below are verbatim copies of the two passes
 * src/lib/privacy/deletion.ts issues for one erasure (phone pass, then
 * email pass), run in that order against the local Supabase stack. The
 * deletion module itself is not imported here: it pulls in next/headers
 * through the supabase server client, which the itest node process cannot
 * load. The unit suite (tests/privacy-deletion.test.ts) pins that the code
 * emits exactly this email-pass query, with the `.or(...)` filter; this
 * file proves the filter behaves correctly on real Postgres/PostgREST.
 *
 * The fail-first case, from the #2303 review: Lead A is +15551111111 /
 * shared@x.com and Lead B is +15552222222 / shared@x.com (a shared email
 * is real). Erase A: the phone pass deletes A's rows, and the email pass
 * must NOT delete B's queued updates. An email-only row (lead_phone null
 * or empty, lead_email shared@x.com) must still be deleted.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { seedBusiness, serviceDb } from "./harness";

let db: SupabaseClient;

beforeAll(() => {
  db = serviceDb();
});

const SHARED_EMAIL = "shared@x.com";
const PHONE_A = "+15551111111";
const PHONE_B = "+15552222222";

async function seedPortalRow(
  biz: string,
  leadPhone: string | null,
  leadEmail: string
): Promise<string> {
  const runId = randomUUID();
  const { data, error } = await db
    .from("portal_updates")
    .insert({
      business_id: biz,
      run_id: runId,
      flow_id: randomUUID(),
      partner: "referral_exchange",
      state: "nurture",
      reason: "paused",
      reached: false,
      first_name: "Jim",
      lead_phone: leadPhone,
      lead_email: leadEmail,
      idempotency_key: `${runId}:nurture:referral_exchange`,
      status: "pending",
      attempts: 0,
      dry_run: false
    })
    .select("id")
    .single();
  if (error) throw new Error(`seedPortalRow: ${error.message}`);
  return (data as { id: string }).id;
}

async function remainingPortalRows(biz: string): Promise<
  Array<{ id: string; lead_phone: string | null; lead_email: string }>
> {
  const { data, error } = await db
    .from("portal_updates")
    .select("id, lead_phone, lead_email")
    .eq("business_id", biz)
    .order("created_at", { ascending: true });
  if (error) throw new Error(`remainingPortalRows: ${error.message}`);
  return data as Array<{ id: string; lead_phone: string | null; lead_email: string }>;
}

describe("portal_updates email-axis erasure", () => {
  it("deletes only email-only rows on the email pass, never another lead's queued rows", async () => {
    const biz = await seedBusiness(db, "Portal email erasure");
    const aRow = await seedPortalRow(biz, PHONE_A, SHARED_EMAIL);
    const bRow = await seedPortalRow(biz, PHONE_B, SHARED_EMAIL);
    const nullPhoneRow = await seedPortalRow(biz, null, SHARED_EMAIL);
    const emptyPhoneRow = await seedPortalRow(biz, "", SHARED_EMAIL);

    // Phone pass, exactly as deletion.ts: every portal_updates row in the
    // business whose lead_phone is the erased lead's number.
    const phonePass = await db
      .from("portal_updates")
      .delete()
      .eq("business_id", biz)
      .in("lead_phone", [PHONE_A])
      .select("id");
    expect(phonePass.error).toBeNull();
    expect((phonePass.data as Array<{ id: string }>).map((r) => r.id)).toEqual([aRow]);

    // Email pass, exactly as deletion.ts: every portal_updates row in the
    // business whose lead_email matches AND whose lead_phone is null or
    // empty.
    const emailPass = await db
      .from("portal_updates")
      .delete()
      .eq("business_id", biz)
      .ilike("lead_email", SHARED_EMAIL)
      .or("lead_phone.is.null,lead_phone.eq.")
      .select("id");
    expect(emailPass.error).toBeNull();
    expect(
      (emailPass.data as Array<{ id: string }>).map((r) => r.id).sort()
    ).toEqual([emptyPhoneRow, nullPhoneRow].sort());

    // B's queued update is the only row left.
    expect(await remainingPortalRows(biz)).toEqual([
      { id: bRow, lead_phone: PHONE_B, lead_email: SHARED_EMAIL }
    ]);
  });
});
