/**
 * Filing one Ageless lead: contact write, fill-only name and source,
 * the Ageless AI tag, contact events, and the webhook follow-up flow.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({ createSupabaseServiceClient: vi.fn() }));
vi.mock("@/lib/contacts/identity", () => ({ upsertContactIdentity: vi.fn() }));
vi.mock("@/lib/ai-flows/webhook-events", () => ({ processWebhookFlowEvent: vi.fn() }));
vi.mock("@/lib/ai-flows/contact-event-hooks", () => ({ fireContactEvent: vi.fn() }));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { upsertContactIdentity } from "@/lib/contacts/identity";
import { processWebhookFlowEvent } from "@/lib/ai-flows/webhook-events";
import { fireContactEvent } from "@/lib/ai-flows/contact-event-hooks";
import { emailContactKey } from "../supabase/functions/_shared/contact_key";
import {
  agelessContactKey,
  agelessFlowData,
  agelessFlowEventId,
  ingestAgelessLead
} from "@/lib/ageless/ingest";
import { AGELESS_AI_SOURCE, AGELESS_LEAD_LABEL } from "@/lib/ageless/catalog";
import type { AgelessLead } from "@/lib/ageless/parse";

const BIZ = "11111111-1111-4111-8111-111111111111";
const db = { from: vi.fn() };

function lead(over: Partial<AgelessLead> = {}): AgelessLead {
  return {
    kind: "new_contact",
    externalId: "ext-1",
    name: "Ada Lovelace",
    phoneE164: "+13054885455",
    email: "ada@example.com",
    assessmentId: "as-1",
    concerns: "scar",
    goal: "glow",
    treatments: "microneedling",
    score: "4",
    imageUrl: "https://cdn.example/a.jpg",
    createdAt: "2026-10-23T00:00:00Z",
    ...over
  };
}

function asUpsert(result: {
  kind: "created" | "updated";
  via: "insert" | "update" | "fold_promoted";
  contactId: string | null;
  before: Record<string, unknown> | null;
}) {
  vi.mocked(upsertContactIdentity).mockResolvedValue(result);
}

beforeEach(() => {
  vi.clearAllMocks();
  db.from.mockReset();
  vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
  asUpsert({ kind: "created", via: "insert", contactId: "c1", before: null });
  vi.mocked(processWebhookFlowEvent).mockResolvedValue({
    enqueued: 0,
    flowsEvaluated: 0,
    flowsMatched: 0,
    tierBlocked: false
  });
  vi.mocked(fireContactEvent).mockResolvedValue(undefined);
});

describe("ageless lead helpers", () => {
  it("keys on the phone, then the email", () => {
    expect(agelessContactKey(lead())).toBe("+13054885455");
    expect(agelessContactKey(lead({ phoneE164: null }))).toBe(emailContactKey("ada@example.com"));
    expect(agelessContactKey(lead({ phoneE164: null, email: null }))).toBeNull();
    expect(agelessContactKey(lead({ phoneE164: null, email: "not-an-email" }))).toBeNull();
  });

  it("builds a stable flow event id and drops empty flow fields", () => {
    expect(agelessFlowEventId(lead())).toBe("ageless:new_contact:ext-1");
    const sliced = agelessFlowEventId(lead({ kind: "unknown", externalId: "x".repeat(200) }));
    expect(sliced).toHaveLength(180);
    expect(sliced.startsWith("ageless:unknown:")).toBe(true);

    const hashed = agelessFlowEventId(
      lead({ externalId: null, phoneE164: null, email: null, createdAt: null })
    );
    const hashedAgain = agelessFlowEventId(
      lead({ externalId: null, phoneE164: "+13054885455", email: "ada@example.com", createdAt: "t" })
    );
    expect(hashed).toMatch(/^ageless:[a-f0-9]{32}$/);
    expect(hashedAgain).toMatch(/^ageless:[a-f0-9]{32}$/);
    expect(hashed).not.toBe(hashedAgain);

    const full = agelessFlowData(lead({ concerns: "c".repeat(600) }));
    expect(full.concerns).toHaveLength(500);
    expect(full.event_kind).toBe("new_contact");
    expect(full.full_name).toBe("Ada Lovelace");
    const bare = agelessFlowData(
      lead({
        name: null,
        phoneE164: null,
        email: null,
        externalId: null,
        assessmentId: null,
        concerns: null,
        goal: null,
        treatments: null,
        score: null,
        imageUrl: null,
        createdAt: null
      })
    );
    expect(bare).toEqual({ event_kind: "new_contact" });
  });
});

describe("ingestAgelessLead", () => {
  it("does not write a contact when there is no phone and no email", async () => {
    const result = await ingestAgelessLead(BIZ, lead({ phoneE164: null, email: null }));
    expect(result).toEqual({ ok: false, reason: "missing_phone_and_email" });
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("inserts a new contact and starts follow-up", async () => {
    vi.mocked(processWebhookFlowEvent).mockResolvedValue({
      enqueued: 2,
      flowsEvaluated: 2,
      flowsMatched: 1,
      tierBlocked: true
    });
    const result = await ingestAgelessLead(BIZ, lead());
    expect(result).toMatchObject({
      ok: true,
      contactId: "c1",
      contactKey: "+13054885455",
      created: true,
      flowEnqueued: 2,
      tierBlocked: true,
      flowError: null
    });
    expect(upsertContactIdentity).toHaveBeenCalledWith(
      db,
      BIZ,
      expect.objectContaining({
        key: "+13054885455",
        email: "ada@example.com",
        insert: {
          type: "customer",
          display_name: "Ada Lovelace",
          name_source: "manual",
          email: "ada@example.com",
          lead_source: AGELESS_LEAD_LABEL,
          tags: [AGELESS_LEAD_LABEL]
        },
        readColumns: ["tags", "lead_source", "display_name", "email"]
      })
    );
    expect(fireContactEvent).toHaveBeenCalledTimes(1);
    expect(fireContactEvent).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({
        kind: "contact_created",
        note: "scar",
        contact: {
          e164: "+13054885455",
          name: "Ada Lovelace",
          email: "ada@example.com",
          tags: [AGELESS_LEAD_LABEL],
          source: AGELESS_LEAD_LABEL
        },
        dedupeKey: "ce:created:+13054885455:ageless:ageless:new_contact:ext-1"
      })
    );
    expect(processWebhookFlowEvent).toHaveBeenCalledWith(BIZ, {
      source: AGELESS_AI_SOURCE,
      eventId: "ageless:new_contact:ext-1",
      data: expect.objectContaining({
        event_kind: "new_contact",
        full_name: "Ada Lovelace",
        phone_number: "+13054885455",
        concerns: "scar"
      })
    });
    expect(db.from).not.toHaveBeenCalled();
  });

  it("inserts a phone-only contact without a name, email, or note", async () => {
    const result = await ingestAgelessLead(
      BIZ,
      lead({
        name: null,
        email: null,
        concerns: null,
        goal: null,
        assessmentId: null,
        treatments: null,
        score: null,
        imageUrl: null,
        createdAt: null
      })
    );
    expect(result).toMatchObject({ ok: true, created: true, tierBlocked: false, flowError: null });
    const input = vi.mocked(upsertContactIdentity).mock.calls[0][2];
    expect(input.insert).toEqual({
      type: "customer",
      display_name: null,
      email: null,
      lead_source: AGELESS_LEAD_LABEL,
      tags: [AGELESS_LEAD_LABEL]
    });
    const event = vi.mocked(fireContactEvent).mock.calls[0][1];
    expect(event.kind).toBe("contact_created");
    expect(event.contact).toEqual({
      e164: "+13054885455",
      tags: [AGELESS_LEAD_LABEL],
      source: AGELESS_LEAD_LABEL
    });
    expect(event).not.toHaveProperty("note");
  });

  it("fills an existing contact and adds the tag once", async () => {
    asUpsert({
      kind: "updated",
      via: "update",
      contactId: "c9",
      before: { tags: ["VIP"], lead_source: 5, display_name: "   ", email: "" }
    });
    const eq = vi.fn(async () => ({ error: null }));
    const update = vi.fn(() => ({ eq }));
    db.from.mockReturnValue({ update });
    const result = await ingestAgelessLead(BIZ, lead({ concerns: null }));
    expect(result).toMatchObject({ ok: true, created: false, contactId: "c9" });
    const patch = (update.mock.calls as unknown as Array<[Record<string, unknown>]>)[0]?.[0];
    if (!patch) throw new Error("missing contact patch");
    expect(patch).toMatchObject({
      tags: ["VIP", AGELESS_LEAD_LABEL],
      lead_source: AGELESS_LEAD_LABEL,
      display_name: "Ada Lovelace",
      name_source: "manual",
      email: "ada@example.com"
    });
    expect(eq).toHaveBeenCalledWith("id", "c9");
    expect(fireContactEvent).toHaveBeenCalledTimes(1);
    expect(fireContactEvent).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({
        kind: "tag_changed",
        tag: AGELESS_LEAD_LABEL,
        change: "added",
        note: "glow",
        contact: expect.objectContaining({ tags: ["VIP", AGELESS_LEAD_LABEL] })
      })
    );
  });

  it("leaves a contact that already has the tag, source, name, and email", async () => {
    asUpsert({
      kind: "updated",
      via: "update",
      contactId: "c9",
      before: {
        tags: ["ageless ai"],
        lead_source: "Meta",
        display_name: "Pat",
        email: "pat@example.com"
      }
    });
    const result = await ingestAgelessLead(BIZ, lead({ concerns: null, goal: null }));
    expect(result).toMatchObject({ ok: true, created: false });
    expect(db.from).not.toHaveBeenCalled();
    expect(fireContactEvent).not.toHaveBeenCalled();
    expect(processWebhookFlowEvent).toHaveBeenCalled();
  });

  it("adds the tag and source without inventing a name or email", async () => {
    asUpsert({
      kind: "updated",
      via: "update",
      contactId: "c9",
      before: { tags: "nope", lead_source: null, display_name: null, email: null }
    });
    const eq = vi.fn(async () => ({ error: null }));
    const update = vi.fn(() => ({ eq }));
    db.from.mockReturnValue({ update });
    await ingestAgelessLead(
      BIZ,
      lead({ name: null, email: null, concerns: null, goal: null })
    );
    const patch = (update.mock.calls as unknown as Array<[Record<string, unknown>]>)[0]?.[0];
    if (!patch) throw new Error("missing contact patch");
    expect(patch).toMatchObject({
      tags: [AGELESS_LEAD_LABEL],
      lead_source: AGELESS_LEAD_LABEL
    });
    expect(patch).not.toHaveProperty("display_name");
    expect(patch).not.toHaveProperty("email");
    const event = vi.mocked(fireContactEvent).mock.calls[0][1];
    expect(event.kind).toBe("tag_changed");
    expect(event).not.toHaveProperty("note");
  });

  it("still files the flow when the matched row has no id to patch", async () => {
    asUpsert({ kind: "created", via: "fold_promoted", contactId: null, before: null });
    const result = await ingestAgelessLead(BIZ, lead());
    expect(result).toMatchObject({ ok: true, contactId: null, created: true });
    expect(db.from).not.toHaveBeenCalled();
    expect(fireContactEvent).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ kind: "contact_created" })
    );
    expect(fireContactEvent).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ kind: "tag_changed", tag: AGELESS_LEAD_LABEL })
    );
  });

  it("throws when the tag update fails and does not start a flow", async () => {
    asUpsert({
      kind: "updated",
      via: "update",
      contactId: "c9",
      before: { tags: [], lead_source: null, display_name: null, email: null }
    });
    const eq = vi.fn(async () => ({ error: { message: "nope" } }));
    db.from.mockReturnValue({ update: vi.fn(() => ({ eq })) });
    await expect(ingestAgelessLead(BIZ, lead())).rejects.toThrow("ageless contact update: nope");
    expect(fireContactEvent).not.toHaveBeenCalled();
    expect(processWebhookFlowEvent).not.toHaveBeenCalled();
  });

  it("keeps the contact when the follow-up flow throws", async () => {
    vi.mocked(processWebhookFlowEvent).mockRejectedValueOnce(new Error("flow down"));
    const erred = await ingestAgelessLead(BIZ, lead({ externalId: null }));
    expect(erred).toMatchObject({ ok: true, flowError: "flow down", flowEnqueued: 0 });
    expect(erred.ok && erred.contactKey).toBe("+13054885455");
    const eventId = vi.mocked(processWebhookFlowEvent).mock.calls[0][1].eventId;
    expect(eventId).toMatch(/^ageless:[a-f0-9]{32}$/);

    vi.mocked(processWebhookFlowEvent).mockRejectedValueOnce("flow-string");
    const stringErr = await ingestAgelessLead(BIZ, lead());
    expect(stringErr).toMatchObject({ ok: true, flowError: "flow-string" });
  });

  it("uses the email key when the lead has no dialable phone", async () => {
    await ingestAgelessLead(BIZ, lead({ phoneE164: null }));
    expect(vi.mocked(upsertContactIdentity).mock.calls[0][2].key).toBe(emailContactKey("ada@example.com"));
  });
});
