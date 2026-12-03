import { Client } from "pg";
import { describe, expect, it } from "vitest";

import { upsertContactIdentity } from "@/lib/contacts/identity";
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
 * Phone promotion against the local schema. A mocked builder would accept a
 * rekey of a column the CHECK constraint rejects, and would not prove that
 * STOP, tags, and alias lookup survive. docs/AUDIT-2026-08.md, Lesson 1.
 */
describe("email contact phone primary", () => {
  const db = serviceDb();

  it("locks the phone before the email row on the inbound path", async () => {
    const client = new Client({ connectionString: dbUrl() });
    await client.connect();
    try {
      const { rows } = await client.query<{ name: string; def: string }>(
        `select p.proname as name, pg_get_functiondef(p.oid) as def
           from pg_proc p
           join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = any($1::text[])`,
        [["record_customer_interaction", "promote_email_contact_to_phone"]]
      );
      const defOf = (name: string) => rows.find((row) => row.name === name)?.def ?? "";
      const recordDef = defOf("record_customer_interaction");
      const promoteDef = defOf("promote_email_contact_to_phone");
      expect(recordDef).toContain("pg_advisory_xact_lock");
      expect(recordDef.indexOf("pg_advisory_xact_lock")).toBeLessThan(recordDef.indexOf("alias_e164s @>"));
      expect(promoteDef).toContain("pg_advisory_xact_lock");
      expect(promoteDef.indexOf("pg_advisory_xact_lock")).toBeLessThan(promoteDef.indexOf("for update"));
    } finally {
      await client.end();
    }
  });

  it("imports an email-only contact, then promotes a later phone, and leaves a phoneless contact", async () => {
    const businessId = await seedBusiness(db, "Phone primary import");
    const created = await upsertContactIdentity(db, businessId, {
      key: "email:arcely@example.com",
      email: "arcely@example.com",
      patch: { updated_at: new Date().toISOString(), display_name: "Arcely" },
      insert: { display_name: "Arcely", email: "arcely@example.com", name_source: "manual" }
    });
    expect(created).toMatchObject({ kind: "created", via: "insert" });

    await seedContact(db, businessId, "email:only@example.com", {
      email: "only@example.com",
      display_name: "Email Only"
    });

    const promoted = await upsertContactIdentity(db, businessId, {
      key: "+15555550118",
      email: "arcely@example.com",
      patch: { updated_at: new Date().toISOString(), display_name: "Arcely M" },
      insert: { display_name: "Arcely M", email: "arcely@example.com" }
    });
    expect(promoted.via).toBe("phone_promoted");
    expect(promoted.contactId).toBe(created.contactId);

    const row = await must(
      "row",
      db
        .from("contacts")
        .select("id, customer_e164, email, display_name, alias_e164s")
        .eq("id", created.contactId ?? "")
        .single()
    );
    const contact = row.data as {
      customer_e164?: string;
      email?: string;
      display_name?: string;
      alias_e164s?: string[];
    };
    expect(contact).toMatchObject({
      customer_e164: "+15555550118",
      email: "arcely@example.com",
      display_name: "Arcely M"
    });
    expect(contact.alias_e164s ?? []).not.toContain("email:arcely@example.com");
    expect(contact.alias_e164s ?? []).not.toContain("+15555550118");

    const untouched = await must(
      "untouched",
      db
        .from("contacts")
        .select("customer_e164, email")
        .eq("business_id", businessId)
        .eq("customer_e164", "email:only@example.com")
        .single()
    );
    expect(untouched.data).toMatchObject({
      customer_e164: "email:only@example.com",
      email: "only@example.com"
    });

    const byAlias = await must(
      "alias",
      db
        .from("contacts")
        .select("id")
        .eq("business_id", businessId)
        .or("customer_e164.eq.+15555550118,alias_e164s.cs.{+15555550118}")
        .maybeSingle()
    );
    expect((byAlias.data as { id?: string } | null)?.id).toBe(created.contactId);
  });

  it("flags a phone mismatch instead of folding a second number in as an alias", async () => {
    const businessId = await seedBusiness(db, "Phone mismatch import");
    await seedContact(db, businessId, "+15550009999", {
      email: "jane@example.com",
      display_name: "Jane",
      tags: ["Member"]
    });

    // A mocked builder would accept a rekey of a column the CHECK
    // constraint rejects and would not prove the imported number stays
    // out of alias_e164s: only the real schema proves that.
    const result = await upsertContactIdentity(db, businessId, {
      key: "+16025551234",
      email: "jane@example.com",
      patch: { updated_at: new Date().toISOString(), display_name: "Jane Doe" },
      insert: { display_name: "Jane Doe", email: "jane@example.com" }
    });
    expect(result.kind).toBe("updated");
    expect(result.via).toBe("phone_mismatch");
    expect(result.mismatch).toEqual({
      importedPhone: "+16025551234",
      establishedPhone: "+15550009999",
      contactId: result.contactId
    });

    const row = await must(
      "row",
      db
        .from("contacts")
        .select("id, customer_e164, email, display_name, alias_e164s, imported_phone_mismatches")
        .eq("id", result.contactId ?? "")
        .single()
    );
    const contact = row.data as {
      customer_e164?: string;
      email?: string;
      display_name?: string;
      alias_e164s?: string[];
      imported_phone_mismatches?: string[];
    };
    // The established phone is kept, the row's name lands on the survivor.
    expect(contact).toMatchObject({
      customer_e164: "+15550009999",
      email: "jane@example.com",
      display_name: "Jane Doe"
    });
    // The imported number is NOT an alias (an alias is a number the
    // business may text): it is recorded for review only.
    expect(contact.alias_e164s ?? []).not.toContain("+16025551234");
    expect(contact.imported_phone_mismatches ?? []).toContain("+16025551234");

    // No second contact was created for the imported number.
    const byNumber = await must(
      "by number",
      db
        .from("contacts")
        .select("id")
        .eq("business_id", businessId)
        .eq("customer_e164", "+16025551234")
        .maybeSingle()
    );
    expect(byNumber.data).toBeNull();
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

  it("promotes when the next inbound text arrives on the alias, and ignores a short code", async () => {
    const businessId = await seedBusiness(db, "Phone primary inbound");
    const phone = "+15555550122";
    await seedContact(db, businessId, "email:inbound@example.com", {
      email: "inbound@example.com",
      alias_e164s: [phone],
      do_not_contact: true,
      do_not_contact_quote: "STOP",
      do_not_contact_source: "sms_stop",
      total_interaction_count: 1,
      interaction_count: 1
    });
    await seedContact(db, businessId, "email:short@example.com", {
      email: "short@example.com",
      alias_e164s: ["73339"]
    });

    const hit = await must(
      "inbound",
      db.rpc("record_customer_interaction", {
        p_business_id: businessId,
        p_customer_e164: phone,
        p_channel: "sms",
        p_display_name: null
      })
    );
    const row = rowOf<{
      customer_e164?: string;
      do_not_contact?: boolean;
      total_interaction_count?: number;
      email?: string;
    }>(hit.data);
    expect(row.customer_e164).toBe(phone);
    expect(row.email).toBe("inbound@example.com");
    expect(row.do_not_contact).toBe(true);
    expect(row.total_interaction_count).toBe(2);

    const shortHit = await must(
      "short",
      db.rpc("record_customer_interaction", {
        p_business_id: businessId,
        p_customer_e164: "73339",
        p_channel: "sms",
        p_display_name: null
      })
    );
    const shortRow = rowOf<{ customer_e164?: string }>(shortHit.data);
    expect(shortRow.customer_e164).toBe("email:short@example.com");

    const { error: badErr } = await db.rpc("promote_email_contact_to_phone", {
      p_business_id: businessId,
      p_email_key: "email:short@example.com",
      p_phone: "73339"
    });
    expect(badErr?.message ?? "").toMatch(/not a usable E\.164/);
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

  it("promotes on the inbound path, moves the thread, and leaves one phone-keyed contact", async () => {
    const businessId = await seedBusiness(db, "Phone primary lock after promote");
    const phone = "+15555550123";
    const emailKey = "email:lockafter@example.com";
    await seedContact(db, businessId, emailKey, {
      email: "lockafter@example.com",
      display_name: "Lock After",
      alias_e164s: [phone],
      interaction_count: 1,
      total_interaction_count: 1
    });
    await must(
      "thread",
      db.from("sms_rowboat_threads").insert({
        business_id: businessId,
        customer_e164: emailKey,
        rowboat_conversation_id: "conv-lockafter"
      })
    );
    // Journal only the promote. The seed inserts above stay off the journal
    // because the business is still in supabase mode.
    await must(
      "residency",
      db.from("businesses").update({ data_residency_mode: "dual" }).eq("id", businessId)
    );

    // The inbound text on the alias promotes the contact to the phone.
    const hit = await must(
      "inbound",
      db.rpc("record_customer_interaction", {
        p_business_id: businessId,
        p_customer_e164: phone,
        p_channel: "sms",
        p_display_name: null
      })
    );
    const row = rowOf<{ id?: string; customer_e164?: string; email?: string }>(hit.data);
    expect(row.customer_e164).toBe(phone);
    expect(row.email).toBe("lockafter@example.com");

    // The promotion moves the thread the residency-safe way (delete the old
    // key, insert the new one), so no email-keyed thread row lingers on a
    // tenant box.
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

    // A second inbound on the promoted phone still resolves to the same
    // phone-keyed contact instead of recreating the email row.
    const again = await must(
      "again",
      db.rpc("record_customer_interaction", {
        p_business_id: businessId,
        p_customer_e164: phone,
        p_channel: "sms",
        p_display_name: null
      })
    );
    const againRow = rowOf<{ id?: string; customer_e164?: string }>(again.data);
    expect(againRow.id).toBe(row.id);
    expect(againRow.customer_e164).toBe(phone);
    const count = await must(
      "count",
      db.from("contacts").select("id", { count: "exact", head: true }).eq("business_id", businessId)
    );
    expect(count.count).toBe(1);
  });
});
