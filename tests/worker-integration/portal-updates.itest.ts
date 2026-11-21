/**
 * The portal write-back tables are real predicates a mocked builder cannot
 * prove: the link upsert conflict, the idempotency unique key, and the
 * per-business flag default. This seeds rows through the service-role
 * client against the local Supabase stack (every migration applied) and
 * asserts the constraints the sweep relies on.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { seedBusiness, seedContact, serviceDb } from "./harness";

let db: SupabaseClient;

beforeAll(() => {
  db = serviceDb();
});

describe("portal status write-back tables", () => {
  it("upserts one partner link per contact and keeps the latest URL", async () => {
    const biz = await seedBusiness(db, "Portal links");
    await seedContact(db, biz, "+14805551234");
    const { data: contacts } = await db
      .from("contacts")
      .select("id")
      .eq("business_id", biz)
      .eq("customer_e164", "+14805551234")
      .limit(1);
    const contactId = (contacts as Array<{ id: string }>)[0].id;

    const link = {
      business_id: biz,
      contact_id: contactId,
      partner: "referral_exchange",
      lead_url: "https://referralexchange.example/leads/1",
      external_id: "1"
    };
    const first = await db.from("contact_partner_links").upsert(link, {
      onConflict: "business_id,contact_id,partner"
    });
    expect(first.error).toBeNull();

    const second = await db.from("contact_partner_links").upsert(
      { ...link, lead_url: "https://referralexchange.example/leads/1?v=2" },
      { onConflict: "business_id,contact_id,partner" }
    );
    expect(second.error).toBeNull();

    const { data, error } = await db
      .from("contact_partner_links")
      .select("lead_url")
      .eq("business_id", biz)
      .eq("contact_id", contactId)
      .eq("partner", "referral_exchange");
    expect(error).toBeNull();
    expect(data).toHaveLength(1);
    expect((data as Array<{ lead_url: string }>)[0].lead_url).toBe(
      "https://referralexchange.example/leads/1?v=2"
    );

    // The partner check constraint rejects an unknown partner.
    const bad = await db.from("contact_partner_links").insert({
      ...link,
      partner: "realtor",
      lead_url: "https://example.com/leads/9"
    });
    expect(bad.error).not.toBeNull();
  });

  it("rejects a second portal_updates row on the same idempotency key", async () => {
    const biz = await seedBusiness(db, "Portal idempotency");
    const runId = randomUUID();
    const row = {
      business_id: biz,
      run_id: runId,
      flow_id: randomUUID(),
      partner: "referral_exchange",
      state: "nurture",
      reason: "paused",
      reached: false,
      first_name: "Jim",
      lead_phone: "+14805551234",
      lead_email: "jim@example.com",
      idempotency_key: `${runId}:nurture:referral_exchange`,
      status: "pending",
      attempts: 0,
      dry_run: false
    };
    const first = await db.from("portal_updates").insert(row);
    expect(first.error).toBeNull();

    const second = await db.from("portal_updates").insert({
      ...row,
      id: randomUUID()
    });
    expect(second.error?.code).toBe("23505");

    // A different state is a different key and inserts fine.
    const other = await db.from("portal_updates").insert({
      ...row,
      id: randomUUID(),
      state: "ended",
      idempotency_key: `${runId}:ended:referral_exchange`
    });
    expect(other.error).toBeNull();
  });

  it("stores a custom stop tag and a superseded status", async () => {
    const biz = await seedBusiness(db, "Portal stop tag");
    const runId = randomUUID();
    const tagged = await db.from("portal_updates").insert({
      business_id: biz,
      run_id: runId,
      flow_id: randomUUID(),
      partner: "referral_exchange",
      state: "converted",
      reason: "converted",
      conversion_kind: "claimed",
      reached: true,
      first_name: "Jim",
      lead_phone: "+14805551234",
      lead_email: "jim@example.com",
      idempotency_key: `${runId}:converted:referral_exchange`,
      status: "pending",
      attempts: 0,
      dry_run: false,
      stop_tag: "Sold"
    });
    expect(tagged.error).toBeNull();

    const superseded = await db.from("portal_updates").insert({
      business_id: biz,
      run_id: runId,
      flow_id: randomUUID(),
      partner: "referral_exchange",
      state: "nurture",
      reason: "paused",
      reached: false,
      first_name: "Jim",
      lead_phone: "+14805551234",
      lead_email: "jim@example.com",
      idempotency_key: `${runId}:nurture:referral_exchange`,
      status: "superseded",
      last_error: "superseded",
      attempts: 0,
      dry_run: false
    });
    expect(superseded.error).toBeNull();

    const { data, error } = await db
      .from("portal_updates")
      .select("stop_tag, status")
      .eq("business_id", biz)
      .order("created_at", { ascending: true });
    expect(error).toBeNull();
    expect(data).toEqual([
      { stop_tag: "Sold", status: "pending" },
      { stop_tag: null, status: "superseded" }
    ]);
  });

  it("defaults the write-back flag off for a new business", async () => {
    const biz = await seedBusiness(db, "Portal flag");
    const { error: insErr } = await db.from("business_configs").insert({
      business_id: biz,
      soul_md: "",
      identity_md: "",
      memory_md: ""
    });
    expect(insErr).toBeNull();

    const { data, error } = await db
      .from("business_configs")
      .select("portal_status_writeback_enabled")
      .eq("business_id", biz)
      .maybeSingle();
    expect(error).toBeNull();
    expect(
      (data as { portal_status_writeback_enabled: boolean })
        .portal_status_writeback_enabled
    ).toBe(false);

    const { error: updErr } = await db
      .from("business_configs")
      .update({ portal_status_writeback_enabled: true })
      .eq("business_id", biz);
    expect(updErr).toBeNull();
  });
});
