import { Client } from "pg";
import { describe, expect, it } from "vitest";

import { seedBusiness, seedContact, serviceDb } from "./harness";

function dbUrl(): string {
  const url = process.env.ITEST_DB_URL;
  if (!url) throw new Error("ITEST_DB_URL is not set");
  return url;
}

async function must<T extends { error: { message: string } | null }>(
  label: string,
  result: PromiseLike<T>
): Promise<T> {
  const value = await result;
  if (value.error) throw new Error(`${label}: ${value.error.message}`);
  return value;
}

function rowOf<T>(data: unknown): T {
  const value = Array.isArray(data) ? data[0] : data;
  if (!value || typeof value !== "object") throw new Error("rpc returned no row");
  return value as T;
}

/**
 * promote_email_contact_to_phone against the local schema. A mocked builder
 * would accept a rekey the CHECK constraint rejects. docs/AUDIT-2026-08.md,
 * Lesson 1.
 */
describe("promote_email_contact_to_phone", () => {
  const db = serviceDb();

  it("takes the advisory lock before any row lock", async () => {
    const client = new Client({ connectionString: dbUrl() });
    await client.connect();
    try {
      const { rows } = await client.query<{ def: string }>(
        `select pg_get_functiondef(p.oid) as def
           from pg_proc p
           join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = 'promote_email_contact_to_phone'`
      );
      const def = rows[0]?.def ?? "";
      expect(def).toContain("pg_advisory_xact_lock");
      expect(def.indexOf("pg_advisory_xact_lock")).toBeLessThan(def.indexOf("for update"));
    } finally {
      await client.end();
    }
  });

  it("rekeys in place and keeps STOP, a second alias, a pending text, and the thread", async () => {
    const businessId = await seedBusiness(db, "Phone primary stop");
    const phone = "+15555550119";
    const other = "+15555550120";
    const emailKey = "email:gina@example.com";
    await seedContact(db, businessId, emailKey, {
      email: "gina@example.com",
      display_name: "Gina",
      alias_e164s: [phone, other],
      do_not_contact: true,
      do_not_contact_reason: "texted STOP",
      do_not_contact_quote: "STOP",
      do_not_contact_source: "sms_stop",
      tags: ["Member"]
    });
    await must(
      "opt out",
      db.rpc("sms_set_opt_out", {
        p_business_id: businessId,
        p_sender_e164: phone,
        p_kind: "stop"
      })
    );
    await must(
      "email opt",
      db.from("sms_opt_outs").insert({
        business_id: businessId,
        sender_e164: emailKey,
        kind: "owner_spam"
      })
    );
    await must(
      "sms",
      db.from("scheduled_sms").insert({
        business_id: businessId,
        to_e164: emailKey,
        body: "Following up",
        send_at: new Date(Date.now() + 86_400_000).toISOString(),
        status: "pending"
      })
    );
    await must(
      "thread",
      db.from("sms_rowboat_threads").insert({
        business_id: businessId,
        customer_e164: emailKey,
        rowboat_conversation_id: "conv-email"
      })
    );
    // Journal only the promote. The seed insert above stays off the journal
    // because the business is still in supabase mode.
    await must(
      "residency",
      db.from("businesses").update({ data_residency_mode: "dual" }).eq("id", businessId)
    );

    const promoted = await must(
      "promote",
      db.rpc("promote_email_contact_to_phone", {
        p_business_id: businessId,
        p_email_key: emailKey,
        p_phone: phone
      })
    );
    const row = rowOf<{
      customer_e164?: string;
      email?: string;
      do_not_contact?: boolean;
      alias_e164s?: string[];
    }>(promoted.data);
    expect(row).toMatchObject({
      customer_e164: phone,
      email: "gina@example.com",
      do_not_contact: true
    });
    expect(row.alias_e164s ?? []).toContain(other);
    expect(row.alias_e164s ?? []).not.toContain(phone);
    expect(row.alias_e164s ?? []).not.toContain(emailKey);

    const optOuts = await must(
      "read opt",
      db.from("sms_opt_outs").select("sender_e164, kind").eq("business_id", businessId)
    );
    expect(optOuts.data).toEqual([{ sender_e164: phone, kind: "stop" }]);
    const scheduled = await must(
      "read sms",
      db
        .from("scheduled_sms")
        .select("to_e164, status")
        .eq("business_id", businessId)
        .eq("status", "pending")
        .single()
    );
    expect(scheduled.data).toMatchObject({ to_e164: phone });
    const thread = await must(
      "read thread",
      db
        .from("sms_rowboat_threads")
        .select("customer_e164")
        .eq("business_id", businessId)
        .eq("customer_e164", phone)
        .single()
    );
    expect(thread.data).toMatchObject({ customer_e164: phone });
    const oldThread = await must(
      "old thread",
      db
        .from("sms_rowboat_threads")
        .select("customer_e164")
        .eq("business_id", businessId)
        .eq("customer_e164", emailKey)
        .maybeSingle()
    );
    expect(oldThread.data).toBeNull();
    const journal = await must(
      "journal",
      db
        .from("residency_write_journal")
        .select("op, payload")
        .eq("business_id", businessId)
        .eq("table_name", "sms_rowboat_threads")
        .order("seq")
    );
    expect(
      ((journal.data ?? []) as { op: string; payload: { customer_e164?: string } }[]).map(
        (entry) => `${entry.op}:${entry.payload.customer_e164}`
      )
    ).toEqual([`delete:${emailKey}`, `upsert:${phone}`]);
    const byAlias = await must(
      "alias",
      db
        .from("contacts")
        .select("customer_e164")
        .eq("business_id", businessId)
        .or(`customer_e164.eq.${other},alias_e164s.cs.{${other}}`)
        .maybeSingle()
    );
    expect(byAlias.data).toMatchObject({ customer_e164: phone });

    const again = await must(
      "again",
      db.rpc("promote_email_contact_to_phone", {
        p_business_id: businessId,
        p_email_key: emailKey,
        p_phone: phone
      })
    );
    expect(rowOf<{ customer_e164?: string }>(again.data).customer_e164).toBe(phone);
    const count = await must(
      "count",
      db.from("contacts").select("id", { count: "exact", head: true }).eq("business_id", businessId)
    );
    expect(count.count).toBe(1);
  });

  it("rejects a short code and leaves the email key in place", async () => {
    const businessId = await seedBusiness(db, "Phone primary short");
    await seedContact(db, businessId, "email:short@example.com", {
      email: "short@example.com",
      alias_e164s: ["73339"]
    });
    const { error } = await db.rpc("promote_email_contact_to_phone", {
      p_business_id: businessId,
      p_email_key: "email:short@example.com",
      p_phone: "73339"
    });
    expect(error?.message ?? "").toMatch(/not a usable E\.164/);
    const still = await must(
      "still",
      db
        .from("contacts")
        .select("customer_e164")
        .eq("business_id", businessId)
        .eq("customer_e164", "email:short@example.com")
        .single()
    );
    expect(still.data).toMatchObject({ customer_e164: "email:short@example.com" });
  });

  it("merges into the contact that already owns the phone and keeps both tags and STOP", async () => {
    const businessId = await seedBusiness(db, "Phone primary collision");
    const phone = "+15555550121";
    const emailKey = "email:arcely@example.com";
    await seedContact(db, businessId, emailKey, {
      email: "arcely@example.com",
      display_name: "Arcely",
      alias_e164s: [phone],
      tags: ["FromEmail"],
      summary_md: "Email memory",
      interaction_count: 2,
      total_interaction_count: 4,
      do_not_contact: true,
      do_not_contact_reason: "texted STOP",
      do_not_contact_quote: "STOP",
      do_not_contact_source: "sms_stop",
      name_source: "manual"
    });
    await seedContact(db, businessId, phone, {
      display_name: "Phone Person",
      tags: ["FromPhone"],
      summary_md: "Phone memory",
      interaction_count: 3,
      total_interaction_count: 5,
      do_not_contact: false
    });
    const emailRow = await must(
      "email id",
      db.from("contacts").select("id").eq("business_id", businessId).eq("customer_e164", emailKey).single()
    );
    const phoneRow = await must(
      "phone id",
      db.from("contacts").select("id").eq("business_id", businessId).eq("customer_e164", phone).single()
    );
    const emailId = (emailRow.data as { id: string }).id;
    const phoneId = (phoneRow.data as { id: string }).id;
    await must(
      "note",
      db.from("contact_notes").insert({
        business_id: businessId,
        contact_id: emailId,
        author_label: "Owner",
        body: "Met at the desk"
      })
    );
    await must(
      "email thread",
      db.from("sms_rowboat_threads").insert({
        business_id: businessId,
        customer_e164: emailKey,
        rowboat_conversation_id: "conv-email"
      })
    );
    await must(
      "phone thread",
      db.from("sms_rowboat_threads").insert({
        business_id: businessId,
        customer_e164: phone,
        rowboat_conversation_id: "conv-phone"
      })
    );
    await must(
      "residency",
      db.from("businesses").update({ data_residency_mode: "dual" }).eq("id", businessId)
    );

    const promoted = await must(
      "promote",
      db.rpc("promote_email_contact_to_phone", {
        p_business_id: businessId,
        p_email_key: emailKey,
        p_phone: phone
      })
    );
    const survivor = rowOf<{
      id?: string;
      customer_e164?: string;
      display_name?: string;
      name_source?: string;
      tags?: string[];
      interaction_count?: number;
      total_interaction_count?: number;
      summary_md?: string;
      do_not_contact?: boolean;
      do_not_contact_quote?: string;
      email?: string;
    }>(promoted.data);
    expect(survivor.id).toBe(phoneId);
    expect(survivor).toMatchObject({
      customer_e164: phone,
      display_name: "Arcely",
      name_source: "manual",
      email: "arcely@example.com",
      interaction_count: 5,
      total_interaction_count: 9,
      do_not_contact: true,
      do_not_contact_quote: "STOP"
    });
    expect(survivor.tags ?? []).toEqual(expect.arrayContaining(["FromPhone", "FromEmail"]));
    expect(survivor.summary_md).toContain("Phone memory");
    expect(survivor.summary_md).toContain("Email memory");

    const count = await must(
      "count",
      db.from("contacts").select("id", { count: "exact", head: true }).eq("business_id", businessId)
    );
    expect(count.count).toBe(1);
    const note = await must(
      "read note",
      db.from("contact_notes").select("contact_id, body").eq("business_id", businessId).single()
    );
    expect(note.data).toMatchObject({ contact_id: survivor.id, body: "Met at the desk" });
    const threads = await must(
      "threads",
      db
        .from("sms_rowboat_threads")
        .select("customer_e164, rowboat_conversation_id")
        .eq("business_id", businessId)
    );
    expect(threads.data).toEqual([{ customer_e164: phone, rowboat_conversation_id: "conv-phone" }]);
    const journal = await must(
      "journal",
      db
        .from("residency_write_journal")
        .select("op, payload")
        .eq("business_id", businessId)
        .eq("table_name", "sms_rowboat_threads")
        .order("seq")
    );
    expect(
      ((journal.data ?? []) as { op: string; payload: { customer_e164?: string } }[]).map(
        (entry) => `${entry.op}:${entry.payload.customer_e164}`
      )
    ).toEqual([`delete:${emailKey}`]);
  });
});
