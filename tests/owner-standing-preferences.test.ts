import { describe, expect, it } from "vitest";
import {
  applyDeferredAlertAsks,
  guardOwnerAlertReply,
  mergeAlertFields,
  parseStandingAlertInstruction,
  prepareOwnerAlertTurn,
  readStandingAlertFields,
  saveStandingAlertPreference,
  UNSAVED_ALERT_REPLY
} from "../supabase/functions/_shared/owner_alert_preferences";

const AMY =
  "Please always make every lead alert say Buyer or Seller and include the full property address.";

type Read = { data: unknown; error: { code?: string; message: string } | null } | "throw";

function scriptedDb(script: {
  reads?: Read[];
  inserts?: { error: { code?: string; message: string } | null }[];
  updates?: { error: { code?: string; message: string } | null }[];
}) {
  const reads = [...(script.reads ?? [])];
  const inserts = [...(script.inserts ?? [])];
  const updates = [...(script.updates ?? [])];
  const inserted: Record<string, unknown>[] = [];
  const updated: Record<string, unknown>[] = [];
  const db = {
    inserted,
    updated,
    from() {
      return {
        select() {
          return this;
        },
        eq() {
          return this;
        },
        maybeSingle() {
          const next = reads.shift() ?? { data: null, error: null };
          if (next === "throw") return Promise.reject(new Error("down"));
          return Promise.resolve(next);
        },
        insert(row: Record<string, unknown>) {
          inserted.push(row);
          return Promise.resolve(inserts.shift() ?? { error: null });
        },
        update(row: Record<string, unknown>) {
          return {
            eq() {
              updated.push(row);
              return Promise.resolve(updates.shift() ?? { error: null });
            }
          };
        }
      };
    }
  };
  return db;
}

describe("parseStandingAlertInstruction", () => {
  it("reads an always-on alert instruction and ignores everything else", () => {
    const parsed = parseStandingAlertInstruction(AMY);
    expect(parsed?.fields).toEqual(["lead_type", "address"]);
    expect(
      parseStandingAlertInstruction(
        "From now on, alerts should include price, phone, email, and the website source."
      )?.fields
    ).toEqual(["price", "phone", "email", "source"]);
    expect(parseStandingAlertInstruction("always be polite")).toBeNull();
    expect(parseStandingAlertInstruction("always text the lead faster")).toBeNull();
    expect(parseStandingAlertInstruction("call me later")).toBeNull();
    expect(parseStandingAlertInstruction("   ")).toBeNull();
    expect(parseStandingAlertInstruction("Every alert needs the address")?.fields).toEqual(["address"]);
    expect(parseStandingAlertInstruction("Always include the property.")?.fields).toEqual(["address"]);
    expect(parseStandingAlertInstruction("Every time include the full address")?.fields).toEqual(["address"]);
    expect(parseStandingAlertInstruction("Next time include the address")?.fields).toEqual(["address"]);
    expect(parseStandingAlertInstruction("From now on, include buyer or seller")?.fields).toEqual(["lead_type"]);
    expect(parseStandingAlertInstruction("Always include buyer or seller and the full address")?.fields).toEqual([
      "lead_type",
      "address"
    ]);
    expect(parseStandingAlertInstruction("Each time, include the lead type")?.fields).toEqual(["lead_type"]);
    expect(parseStandingAlertInstruction("Whenever the alert goes out, include the address")?.fields).toEqual([
      "address"
    ]);
    expect(parseStandingAlertInstruction("Moving forward, include the price on alerts")?.fields).toEqual(["price"]);
    expect(parseStandingAlertInstruction("From here on, include the address")?.fields).toEqual(["address"]);
    expect(
      parseStandingAlertInstruction("Every single time, include whether they are a buyer or a seller")?.fields
    ).toEqual(["lead_type"]);
    expect(parseStandingAlertInstruction("Always call buyers back within an hour")).toBeNull();
    expect(parseStandingAlertInstruction("Whenever a seller calls, add the property to my CRM")).toBeNull();
    expect(parseStandingAlertInstruction("Always add the property address to my CRM")).toBeNull();
    expect(parseStandingAlertInstruction("Always add the buyer phone to my CRM")).toBeNull();
    expect(parseStandingAlertInstruction("Always add the property price to my CRM")).toBeNull();
    expect(parseStandingAlertInstruction("Always add buyer or seller to my CRM")).toBeNull();
    expect(parseStandingAlertInstruction("Always add the property's address to my CRM")).toBeNull();
    expect(parseStandingAlertInstruction("Always add the property\u2019s address to my CRM")).toBeNull();
    expect(parseStandingAlertInstruction("Always include the property\u2019s address.")?.fields).toEqual(["address"]);
    expect(parseStandingAlertInstruction("Always add the property, the address, and the price to my CRM")).toBeNull();
    expect(parseStandingAlertInstruction("Always include the price, the address, and the phone.")?.fields).toEqual([
      "address",
      "price",
      "phone"
    ]);
    expect(parseStandingAlertInstruction("Every time a buyer asks, show them the price list")).toBeNull();
    expect(parseStandingAlertInstruction("Always show the price list")).toBeNull();
    expect(parseStandingAlertInstruction("Always list the property")).toBeNull();
    expect(parseStandingAlertInstruction("Every time show a buyer the price")).toBeNull();
    expect(parseStandingAlertInstruction("Always include the address and add the property to my CRM.")?.fields).toEqual([
      "address"
    ]);
    expect(
      parseStandingAlertInstruction("Always include the address, and add the property to my CRM.")?.fields
    ).toEqual(["address"]);
    expect(parseStandingAlertInstruction("From now on, tell sellers about our listing fee")).toBeNull();
    expect(parseStandingAlertInstruction("Always mention alerts.")).toBeNull();
    expect(parseStandingAlertInstruction("Always text buyers back")).toBeNull();
    expect(parseStandingAlertInstruction("Always text the lead the address")).toBeNull();
    expect(parseStandingAlertInstruction("Always text the lead type")?.fields).toEqual(["lead_type"]);
    expect(parseStandingAlertInstruction("Always text the lead source")?.fields).toEqual(["source"]);
    expect(parseStandingAlertInstruction("Always text the lead phone and the lead email")?.fields).toEqual([
      "phone",
      "email"
    ]);
    expect(parseStandingAlertInstruction("Always text the lead price")?.fields).toEqual(["price"]);
    expect(parseStandingAlertInstruction("Always text the lead address")?.fields).toEqual(["address"]);
    expect(parseStandingAlertInstruction("Always texts buyers the full address")).toBeNull();
    expect(parseStandingAlertInstruction("Always texting the lead the price")).toBeNull();
    expect(parseStandingAlertInstruction("Every afternoon, text buyers the address")).toBeNull();
    expect(parseStandingAlertInstruction("Every text needs the address")?.fields).toEqual(["address"]);
    expect(parseStandingAlertInstruction("Always text me the full address")?.fields).toEqual(["address"]);
    expect(parseStandingAlertInstruction("From now on, texts should say buyer or seller")?.fields).toEqual([
      "lead_type"
    ]);
    expect(parseStandingAlertInstruction("Always include the address in the text")?.fields).toEqual([
      "address"
    ]);
    expect(
      parseStandingAlertInstruction("From now on, notifications should include the phone")?.fields
    ).toEqual(["phone"]);
    expect(
      parseStandingAlertInstruction(
        "Next time please let me know if it's a buyer lead or a seller lead. Next time please let me know the address."
      )?.fields
    ).toEqual(["lead_type", "address"]);
    expect(
      parseStandingAlertInstruction(
        "Is this a buyer lead or a seller lead and can you please tell me this every time?"
      )?.fields
    ).toEqual(["lead_type"]);
    expect(parseStandingAlertInstruction("Next time, call buyers back")).toBeNull();
    expect(parseStandingAlertInstruction("Please let me know the address")).toBeNull();
    expect(parseStandingAlertInstruction(`Always include the address on alerts. ${"a".repeat(2000)}`)?.instruction).toHaveLength(2000);
    expect(mergeAlertFields([["source"], ["lead_type", "price"]])).toEqual([
      "lead_type",
      "price",
      "source"
    ]);
  });
});

describe("guardOwnerAlertReply", () => {
  const on = { applicable: true, saved: false };
  it("rewrites an unsaved alert claim and leaves every other reply alone", () => {
    const original =
      "I updated the flow template.\n\nGoing forward, alerts will include the address.\n\nI saved the appointment.";
    expect(guardOwnerAlertReply(original, { applicable: true, saved: true })).toBe(original);
    expect(guardOwnerAlertReply(original, { applicable: false, saved: false })).toBe(original);

    const unsaved = guardOwnerAlertReply(
      "I edited the automation.\n\nGoing forward, alerts will include the address.\n\nThe number is +14805550100.\n\nI changed the plan.\n\nI saved the new cash flow report.\n\nThe quote will include tax.\n\nThe automation runs nightly.\n\nThe address is on file.",
      on
    );
    expect(unsaved).toContain(UNSAVED_ALERT_REPLY);
    expect(unsaved).not.toContain("edited the automation");
    expect(unsaved).not.toContain("will include the address");
    expect(unsaved).toContain("The number is +14805550100.");
    expect(unsaved).toContain("I changed the plan.");
    expect(unsaved).toContain("I saved the new cash flow report.");
    expect(unsaved).toContain("The quote will include tax.");
    expect(unsaved).toContain("The automation runs nightly.");
    expect(unsaved).toContain("The address is on file.");

    expect(guardOwnerAlertReply("Thanks.\n\n\nGoing forward we should talk.", on)).toBe(
      "Thanks.\n\nGoing forward we should talk."
    );
    expect(
      guardOwnerAlertReply("I changed the alert.\n\nWill include the address? No, I updated the alert.", on)
    ).toBe(UNSAVED_ALERT_REPLY);
    expect(guardOwnerAlertReply("I changed the alert.", on)).toBe(UNSAVED_ALERT_REPLY);
    expect(guardOwnerAlertReply("\n\nHello", on)).toBe("Hello");
    expect(guardOwnerAlertReply("I updated the alert.", { applicable: false, saved: false })).toBe(
      "I updated the alert."
    );
  });
});

describe("saveStandingAlertPreference", () => {
  const args = {
    businessId: "biz-1",
    instruction: AMY,
    fields: ["lead_type", "address"] as const,
    source: "sms" as const
  };

  it("inserts, updates, retries a unique race, and fails closed", async () => {
    const created = scriptedDb({ reads: [{ data: null, error: null }] });
    expect(await saveStandingAlertPreference(created, args)).toEqual({ saved: true });
    expect(created.inserted[0]).toMatchObject({ business_id: "biz-1", source: "sms", fields: ["lead_type", "address"] });

    const existing = scriptedDb({
      reads: [{ data: { id: "row-1", instruction: AMY, fields: ["price", "nope"] }, error: null }]
    });
    expect(await saveStandingAlertPreference(existing, { ...args, instruction: "  " })).toEqual({ saved: false });
    expect(
      await saveStandingAlertPreference(existing, { ...args, source: "chat" })
    ).toEqual({ saved: true });
    expect(existing.updated[0]).toMatchObject({
      fields: ["lead_type", "address", "price"],
      instruction: AMY,
      source: "chat"
    });

    const raced = scriptedDb({
      reads: [
        { data: null, error: null },
        { data: { id: "row-2", instruction: "older", fields: [] }, error: null }
      ],
      inserts: [{ error: { code: "23505", message: "dup" } }]
    });
    expect(await saveStandingAlertPreference(raced, args)).toEqual({ saved: true });
    expect(raced.updated[0]).toMatchObject({ instruction: `older\n${AMY}` });

    const lost = scriptedDb({
      reads: [
        { data: null, error: null },
        { data: null, error: null }
      ],
      inserts: [{ error: { code: "23505", message: "dup" } }]
    });
    expect(await saveStandingAlertPreference(lost, args)).toEqual({ saved: false });

    const badInsert = scriptedDb({
      reads: [{ data: null, error: null }],
      inserts: [{ error: { code: "42501", message: "no" } }]
    });
    expect(await saveStandingAlertPreference(badInsert, args)).toEqual({ saved: false });

    const badUpdate = scriptedDb({
      reads: [{ data: { id: "row-1", instruction: "older", fields: [] }, error: null }],
      updates: [{ error: { message: "no" } }]
    });
    expect(await saveStandingAlertPreference(badUpdate, args)).toEqual({ saved: false });

    const badRetry = scriptedDb({
      reads: [
        { data: null, error: null },
        { data: { id: "row-2", instruction: "older", fields: ["nope"] }, error: null }
      ],
      inserts: [{ error: { code: "23505", message: "dup" } }],
      updates: [{ error: { message: "no" } }]
    });
    expect(await saveStandingAlertPreference(badRetry, args)).toEqual({ saved: false });

    const thrown = scriptedDb({ reads: ["throw"] });
    expect(await saveStandingAlertPreference(thrown, args)).toEqual({ saved: false });

    const long = scriptedDb({ reads: [{ data: null, error: null }] });
    await saveStandingAlertPreference(long, { ...args, instruction: "a".repeat(2500) });
    expect(String(long.inserted[0].instruction).length).toBe(2000);
  });
});

describe("readStandingAlertFields", () => {
  it("returns known fields and fails closed", async () => {
    const ok = scriptedDb({
      reads: [{ data: { id: "row-1", instruction: AMY, fields: ["address", "nope"] }, error: null }]
    });
    expect(await readStandingAlertFields(ok, "biz-1")).toEqual(["address"]);
    const empty = scriptedDb({ reads: [{ data: null, error: null }] });
    expect(await readStandingAlertFields(empty, "biz-1")).toEqual([]);
    const broken = scriptedDb({ reads: [{ data: { instruction: AMY }, error: null }] });
    expect(await readStandingAlertFields(scriptedDb({ reads: [{ data: "x", error: null }] }), "biz-1")).toEqual([]);
    expect(
      await readStandingAlertFields(
        scriptedDb({ reads: [{ data: { id: "row-3", instruction: 1, fields: "no" }, error: null }] }),
        "biz-1"
      )
    ).toEqual([]);
    expect(await readStandingAlertFields(broken, "biz-1")).toEqual([]);
    const erred = scriptedDb({ reads: [{ data: null, error: { message: "no" } }] });
    expect(await readStandingAlertFields(erred, "biz-1")).toEqual([]);
    const thrown = scriptedDb({ reads: ["throw"] });
    expect(await readStandingAlertFields(thrown, "biz-1")).toEqual([]);
  });
});

describe("prepareOwnerAlertTurn", () => {
  it("saves before the model replies and only names deferred asks that parsed", async () => {
    expect(
      await prepareOwnerAlertTurn({ businessId: "biz-1", message: "hello", source: "sms" })
    ).toMatchObject({ saved: false, applicable: false, prompt: null });

    expect(
      await prepareOwnerAlertTurn({ businessId: "biz-1", message: AMY, source: "sms" })
    ).toMatchObject({ saved: false, applicable: true });

    expect(
      await prepareOwnerAlertTurn({
        businessId: "biz-1",
        message: "Always call buyers back within an hour",
        source: "sms",
        db: scriptedDb({ reads: [{ data: null, error: null }] })
      })
    ).toMatchObject({ saved: false, applicable: false });

    const db = scriptedDb({ reads: [{ data: null, error: null }] });
    const saved = await prepareOwnerAlertTurn({
      businessId: "biz-1",
      message: "hello",
      deferredAsks: [
        { id: "ask-1", ask_text: AMY },
        { id: "ask-2", ask_text: "call me later" }
      ],
      source: "sms",
      db
    });
    expect(saved.saved).toBe(true);
    expect(saved.fields).toEqual(["lead_type", "address"]);
    expect(saved.consumeIds).toEqual(["ask-1"]);
    expect(saved.prompt).toContain("STANDING LEAD ALERT PREFERENCE SAVED THIS TURN");
    expect(db.inserted[0]).toMatchObject({ source: "deferred_ask" });

    const chat = scriptedDb({ reads: [{ data: null, error: null }] });
    const fromChat = await prepareOwnerAlertTurn({
      businessId: "biz-1",
      message: AMY,
      source: "chat",
      db: chat
    });
    expect(fromChat.consumeIds).toEqual([]);
    expect(chat.inserted[0]).toMatchObject({ source: "chat" });

    const failed = scriptedDb({ reads: ["throw"] });
    const notSaved = await prepareOwnerAlertTurn({
      businessId: "biz-1",
      message: AMY,
      deferredAsks: [{ id: "ask-1", ask_text: AMY }],
      source: "sms",
      db: failed
    });
    expect(notSaved).toMatchObject({ saved: false, applicable: true, consumeIds: [] });
  });
});

describe("applyDeferredAlertAsks", () => {
  it("consumes only the asks that parsed and saved", async () => {
    const db = scriptedDb({
      reads: [{ data: null, error: null }, { data: null, error: null }],
      updates: [{ error: null }, { error: { message: "no" } }]
    });
    const result = await applyDeferredAlertAsks(db, [
      { id: "keep", business_id: "biz-1", ask_text: "call me later" },
      { id: "saved", business_id: "biz-1", ask_text: AMY },
      { id: "unstamped", business_id: "biz-1", ask_text: "Going forward, every alert needs the address." }
    ]);
    expect(result.savedIds).toEqual(["saved"]);
    expect(result.skippedIds).toEqual(["keep", "unstamped"]);

    const failed = scriptedDb({ reads: ["throw"] });
    const again = await applyDeferredAlertAsks(failed, [
      { id: "open", business_id: "biz-1", ask_text: AMY }
    ]);
    expect(again.skippedIds).toEqual(["open"]);
  });
});
