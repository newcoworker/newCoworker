import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getAuthUser: vi.fn(),
  requireBusinessRole: vi.fn()
}));

vi.mock("@/lib/documents/cleanup", () => ({
  deleteContactLinkedDocuments: vi.fn(async () => ({ deleted: 0, keptSigned: 0 }))
}));

vi.mock("@/lib/notes/db", () => ({
  deleteNotesForContact: vi.fn(async () => 0)
}));

vi.mock("@/lib/custom-tables/db", () => ({
  deleteCustomTableRowsForContact: vi.fn(async () => 0)
}));

// The routes branch on `err instanceof <Error class>`, so the mock has to carry
// real classes, not stubs: an undefined right-hand side makes every error path
// throw a TypeError instead of returning its response. They are declared inside
// the factory because vi.mock is hoisted above every module-level binding.
vi.mock("@/lib/customer-memory/db", () => ({
  listCustomerMemories: vi.fn(),
  getCustomerMemory: vi.fn(),
  listSmsHistoryForCustomer: vi.fn(),
  updateCustomerOwnerFields: vi.fn(),
  setContactSmsReplyMode: vi.fn(),
  deleteCustomerMemory: vi.fn(),
  createCustomerMemory: vi.fn(),
  ensureEmailContact: vi.fn(),
  EmailKeyedContactError: class EmailKeyedContactError extends Error {
    constructor(public readonly customerE164: string) {
      super("This contact is identified by their email address");
      this.name = "EmailKeyedContactError";
    }
  },
  CustomerExistsError: class CustomerExistsError extends Error {
    constructor(public readonly customerE164: string) {
      super(`A customer profile already exists for ${customerE164}`);
      this.name = "CustomerExistsError";
    }
  },
  DEFAULT_LIST_LIMIT: 50,
  MAX_LIST_LIMIT: 200
}));

vi.mock("@/lib/rate-limit", () => ({
  rateLimit: vi.fn(() => ({ success: true, limit: 60, remaining: 59, reset: 0 }))
}));

vi.mock("@/lib/db/employees", () => ({
  getTeamMember: vi.fn()
}));

vi.mock("@/lib/ai-flows/goal-hooks", () => ({ fireGoalEvent: vi.fn() }));
vi.mock("@/lib/ai-flows/contact-event-hooks", () => ({ fireContactEvent: vi.fn() }));
vi.mock("@/lib/ai-flows/drip-estimate", () => ({
  dripQueuesForAddedTags: vi.fn(async () => [])
}));

import { GET as LIST_GET, POST as LIST_POST } from "@/app/api/dashboard/customers/route";
import {
  GET as DETAIL_GET,
  PATCH as DETAIL_PATCH,
  DELETE as DETAIL_DELETE
} from "@/app/api/dashboard/customers/[customerE164]/route";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import {
  createCustomerMemory,
  deleteCustomerMemory,
  ensureEmailContact,
  EmailKeyedContactError,
  getCustomerMemory,
  listCustomerMemories,
  listSmsHistoryForCustomer,
  setContactSmsReplyMode,
  updateCustomerOwnerFields
} from "@/lib/customer-memory/db";
import { rateLimit } from "@/lib/rate-limit";
import { getTeamMember } from "@/lib/db/employees";
import { fireGoalEvent } from "@/lib/ai-flows/goal-hooks";
import { fireContactEvent } from "@/lib/ai-flows/contact-event-hooks";
import { deleteContactLinkedDocuments } from "@/lib/documents/cleanup";
import { deleteNotesForContact } from "@/lib/notes/db";
import { deleteCustomTableRowsForContact } from "@/lib/custom-tables/db";

const BIZ = "11111111-1111-4111-8111-111111111111";
const CUSTOMER = "+15551234567";

function listUrl(qs = `?businessId=${BIZ}`): Request {
  return new Request(`http://localhost/api/dashboard/customers${qs}`);
}

function detailUrl(e164 = CUSTOMER, qs = `?businessId=${BIZ}`): Request {
  return new Request(
    `http://localhost/api/dashboard/customers/${encodeURIComponent(e164)}${qs}`
  );
}

function params(rawSegment: string) {
  return { params: Promise.resolve({ customerE164: rawSegment }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(rateLimit).mockReturnValue({
    success: true,
    limit: 60,
    remaining: 59,
    reset: 0
  });
});

describe("GET /api/dashboard/customers (list)", () => {
  it("returns 401 when unauthenticated", async () => {
    vi.mocked(getAuthUser).mockResolvedValue(null);
    const res = await LIST_GET(listUrl());
    expect(res.status).toBe(401);
  });

  it("requires businessId query (400 on missing)", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({
      userId: "u",
      email: "o@o.com",
      isAdmin: false
    });
    const res = await LIST_GET(listUrl(""));
    expect(res.status).toBe(400);
  });

  it("calls requireBusinessRole for non-admin owners, IDOR guard", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({
      userId: "u",
      email: "o@o.com",
      isAdmin: false
    });
    vi.mocked(listCustomerMemories).mockResolvedValueOnce([]);
    await LIST_GET(listUrl());
    expect(requireBusinessRole).toHaveBeenCalledWith(BIZ, "operate_messages");
  });

  it("returns a summary projection, no summary_md/pinned_md leakage in the list view", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({
      userId: "u",
      email: "o@o.com",
      isAdmin: true
    });
    vi.mocked(listCustomerMemories).mockResolvedValueOnce([
      {
        id: "00000000-0000-0000-0000-0000000000aa",
        business_id: BIZ,
        customer_e164: CUSTOMER,
        display_name: "Joe",
        email: "joe@example.com",
        summary_md: "secret summary",
        pinned_md: "secret pinned",
        interaction_count: 0,
        total_interaction_count: 4,
        last_interaction_at: "2026-05-06T10:00:00Z",
        last_summarized_at: "2026-05-06T10:01:00Z",
        last_channel: "voice",
        created_at: "2026-04-01T00:00:00Z",
        updated_at: "2026-05-06T10:01:00Z"
      }
    ] as never);
    const res = await LIST_GET(listUrl());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.customers).toHaveLength(1);
    const item = body.data.customers[0];
    expect(item.customerE164).toBe(CUSTOMER);
    expect(item.displayName).toBe("Joe");
    expect(item.email).toBe("joe@example.com");
    expect(item.lastChannel).toBe("voice");
    expect(item.totalInteractionCount).toBe(4);
    expect(item.hasPinnedNotes).toBe(true);
    expect(item.hasSummary).toBe(true);
    // Sensitive content NEVER returned in the list, detail route only.
    expect(JSON.stringify(item)).not.toContain("secret summary");
    expect(JSON.stringify(item)).not.toContain("secret pinned");
  });
});

describe("GET /api/dashboard/customers/:e164 (detail)", () => {
  it("returns 404 for missing memory rows", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({
      userId: "u",
      email: "o@o.com",
      isAdmin: true
    });
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(null);
    const res = await DETAIL_GET(detailUrl(), params(encodeURIComponent(CUSTOMER)));
    expect(res.status).toBe(404);
  });

  it("rejects malformed E.164 path segments with 400", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({
      userId: "u",
      email: "o@o.com",
      isAdmin: true
    });
    const res = await DETAIL_GET(detailUrl("not-a-phone"), params("not-a-phone"));
    expect(res.status).toBe(400);
  });

  it("accepts an email: contact key as the path segment", async () => {
    // An email-keyed contact opens a profile page, so every action on that page
    // has to reach this route rather than 400 before any business logic runs.
    vi.mocked(getAuthUser).mockResolvedValue({ userId: "u", email: "o@o.com", isAdmin: true });
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(null);
    const key = "email:redacted20@example.com";
    const res = await DETAIL_GET(detailUrl(key), params(encodeURIComponent(key)));
    // 404 (no such row in this stub), NOT 400: the key itself was accepted.
    expect(res.status).toBe(404);
  });

  it("returns the full memory payload + recent SMS history when found", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({
      userId: "u",
      email: "o@o.com",
      isAdmin: true
    });
    vi.mocked(getCustomerMemory).mockResolvedValueOnce({
      id: "00000000-0000-0000-0000-0000000000aa",
      business_id: BIZ,
      customer_e164: CUSTOMER,
      display_name: "Joe",
      summary_md: "Asking about pricing",
      pinned_md: "VIP",
      interaction_count: 0,
      total_interaction_count: 4,
      last_interaction_at: "2026-05-06T10:00:00Z",
      last_summarized_at: "2026-05-06T10:01:00Z",
      last_channel: "voice",
      created_at: "2026-04-01T00:00:00Z",
      updated_at: "2026-05-06T10:01:00Z"
    } as never);
    vi.mocked(listSmsHistoryForCustomer).mockResolvedValueOnce([
      {
        jobId: "j1",
        inboundText: "hi",
        assistantReply: "hi back",
        receivedAt: "2026-05-05T00:00:00Z"
      }
    ]);

    const res = await DETAIL_GET(detailUrl(), params(encodeURIComponent(CUSTOMER)));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.memory.summaryMd).toBe("Asking about pricing");
    expect(body.data.memory.pinnedMd).toBe("VIP");
    expect(body.data.smsHistory).toHaveLength(1);
  });
});

describe("PATCH /api/dashboard/customers/:e164", () => {
  function patchReq(body: object): Request {
    return new Request(detailUrl().url, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
  }

  it("returns 400 when the body provides neither displayName nor pinnedMd, protects against accidental empty saves clobbering nothing but still bumping updated_at", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({
      userId: "u",
      email: "o@o.com",
      isAdmin: true
    });
    const res = await DETAIL_PATCH(patchReq({}), params(encodeURIComponent(CUSTOMER)));
    expect(res.status).toBe(400);
  });

  it("returns 404 when the memory row is gone (e.g. another tab deleted it), UI must not show 'Saved' for a no-op write", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({
      userId: "u",
      email: "o@o.com",
      isAdmin: true
    });
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(null);
    const res = await DETAIL_PATCH(
      patchReq({ pinnedMd: "VIP" }),
      params(encodeURIComponent(CUSTOMER))
    );
    expect(res.status).toBe(404);
    expect(updateCustomerOwnerFields).not.toHaveBeenCalled();
  });

  it("forwards partial updates, only the fields the owner edited", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({
      userId: "u",
      email: "o@o.com",
      isAdmin: true
    });
    vi.mocked(getCustomerMemory).mockResolvedValueOnce({
      id: "x",
      business_id: BIZ,
      customer_e164: CUSTOMER
    } as never);
    const res = await DETAIL_PATCH(
      patchReq({ pinnedMd: "VIP, escalate to owner" }),
      params(encodeURIComponent(CUSTOMER))
    );
    expect(res.status).toBe(200);
    expect(updateCustomerOwnerFields).toHaveBeenCalledWith(BIZ, CUSTOMER, {
      displayName: undefined,
      pinnedMd: "VIP, escalate to owner"
    });
  });

  it("stamps name_source='manual' when the owner sets a non-empty name (wins over the derived overlay)", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ userId: "u", email: "o@o.com", isAdmin: true });
    vi.mocked(getCustomerMemory).mockResolvedValueOnce({
      id: "x",
      business_id: BIZ,
      customer_e164: CUSTOMER
    } as never);
    const res = await DETAIL_PATCH(
      patchReq({ displayName: "Amy (cell)" }),
      params(encodeURIComponent(CUSTOMER))
    );
    expect(res.status).toBe(200);
    expect(updateCustomerOwnerFields).toHaveBeenCalledWith(BIZ, CUSTOMER, {
      displayName: "Amy (cell)",
      nameSource: "manual"
    });
  });

  it("resets name_source to 'auto' when the owner CLEARS the name (null), so a later auto-capture isn't treated as a manual override", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ userId: "u", email: "o@o.com", isAdmin: true });
    vi.mocked(getCustomerMemory).mockResolvedValueOnce({
      id: "x",
      business_id: BIZ,
      customer_e164: CUSTOMER
    } as never);
    const res = await DETAIL_PATCH(
      patchReq({ displayName: null }),
      params(encodeURIComponent(CUSTOMER))
    );
    expect(res.status).toBe(200);
    expect(updateCustomerOwnerFields).toHaveBeenCalledWith(BIZ, CUSTOMER, {
      displayName: null,
      nameSource: "auto"
    });
  });

  it("forwards smsReplyMode edits for an existing contact", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ userId: "u", email: "o@o.com", isAdmin: true });
    vi.mocked(getCustomerMemory).mockResolvedValueOnce({
      id: "x",
      business_id: BIZ,
      customer_e164: CUSTOMER
    } as never);
    const res = await DETAIL_PATCH(
      patchReq({ smsReplyMode: "suppress" }),
      params(encodeURIComponent(CUSTOMER))
    );
    expect(res.status).toBe(200);
    expect(updateCustomerOwnerFields).toHaveBeenCalledWith(BIZ, CUSTOMER, {
      smsReplyMode: "suppress"
    });
    expect(setContactSmsReplyMode).not.toHaveBeenCalled();
  });

  it("rejects an unknown smsReplyMode value (400)", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ userId: "u", email: "o@o.com", isAdmin: true });
    const res = await DETAIL_PATCH(
      patchReq({ smsReplyMode: "off" }),
      params(encodeURIComponent(CUSTOMER))
    );
    expect(res.status).toBe(400);
    expect(updateCustomerOwnerFields).not.toHaveBeenCalled();
    expect(setContactSmsReplyMode).not.toHaveBeenCalled();
  });

  it("creates a minimal contact row on a reply-mode-ONLY patch when none exists (thread page toggle for history-only numbers)", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ userId: "u", email: "o@o.com", isAdmin: true });
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(null);
    const res = await DETAIL_PATCH(
      patchReq({ smsReplyMode: "forward_owner" }),
      params(encodeURIComponent(CUSTOMER))
    );
    expect(res.status).toBe(200);
    expect(setContactSmsReplyMode).toHaveBeenCalledWith(BIZ, CUSTOMER, "forward_owner");
    expect(updateCustomerOwnerFields).not.toHaveBeenCalled();
  });

  it("returns 400, not a raw constraint error, when an edit would change the address an email-keyed contact IS", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ userId: "u", email: "o@o.com", isAdmin: true });
    const key = "email:redacted20@example.com";
    vi.mocked(getCustomerMemory).mockResolvedValueOnce({
      id: "c1",
      business_id: BIZ,
      customer_e164: key,
      email: "redacted20@example.com"
    } as never);
    vi.mocked(updateCustomerOwnerFields).mockRejectedValueOnce(
      new EmailKeyedContactError(key)
    );
    const res = await DETAIL_PATCH(
      new Request(detailUrl(key).url, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "someone.else@example.com" })
      }),
      params(encodeURIComponent(key))
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.message).toMatch(/identified by their email address/);
  });

  it("forwards tag edits (replace-the-set) for an existing contact", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ userId: "u", email: "o@o.com", isAdmin: true });
    vi.mocked(getCustomerMemory).mockResolvedValueOnce({
      id: "x",
      business_id: BIZ,
      customer_e164: CUSTOMER
    } as never);
    const res = await DETAIL_PATCH(
      patchReq({ tags: ["VIP", "spanish"] }),
      params(encodeURIComponent(CUSTOMER))
    );
    expect(res.status).toBe(200);
    expect(updateCustomerOwnerFields).toHaveBeenCalledWith(BIZ, CUSTOMER, {
      tags: ["VIP", "spanish"]
    });
    // Both tags are new (the pre-edit row had none) → two tag_added goals.
    expect(fireGoalEvent).toHaveBeenCalledWith(BIZ, CUSTOMER, { kind: "tag_added", tag: "VIP" });
    expect(fireGoalEvent).toHaveBeenCalledWith(BIZ, CUSTOMER, {
      kind: "tag_added",
      tag: "spanish"
    });
  });

  it("fires tag_added goals only for tags the edit actually ADDED", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ userId: "u", email: "o@o.com", isAdmin: true });
    vi.mocked(getCustomerMemory).mockResolvedValueOnce({
      id: "x",
      business_id: BIZ,
      customer_e164: CUSTOMER,
      // The stored spelling carries legacy whitespace: the diff must
      // normalize BOTH sides, or " VIP " would look like a new tag.
      tags: [" VIP ", "New Lead"]
    } as never);
    const res = await DETAIL_PATCH(
      // Keeps VIP (case changed), drops New Lead, adds Engaged.
      patchReq({ tags: ["vip", "Engaged"] }),
      params(encodeURIComponent(CUSTOMER))
    );
    expect(res.status).toBe(200);
    expect(fireGoalEvent).toHaveBeenCalledTimes(1);
    expect(fireGoalEvent).toHaveBeenCalledWith(BIZ, CUSTOMER, {
      kind: "tag_added",
      tag: "Engaged"
    });
    // tag_changed triggers fire for the ADD and the REMOVE (not the keep).
    expect(fireContactEvent).toHaveBeenCalledTimes(2);
    expect(fireContactEvent).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ kind: "tag_changed", tag: "Engaged", change: "added" })
    );
    expect(fireContactEvent).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ kind: "tag_changed", tag: "New Lead", change: "removed" })
    );
  });

  it("fires owner_assigned only when the owner actually changes to someone new", async () => {
    const MEMBER = "22222222-2222-4222-8222-222222222222";
    vi.mocked(getAuthUser).mockResolvedValue({ userId: "u", email: "o@o.com", isAdmin: true });
    vi.mocked(getTeamMember).mockResolvedValue({ id: MEMBER, name: "Dania" } as never);
    // Already owned by the same member → no event.
    vi.mocked(getCustomerMemory).mockResolvedValueOnce({
      id: "x",
      business_id: BIZ,
      customer_e164: CUSTOMER,
      owner_employee_id: MEMBER
    } as never);
    await DETAIL_PATCH(patchReq({ ownerEmployeeId: MEMBER }), params(encodeURIComponent(CUSTOMER)));
    expect(fireContactEvent).not.toHaveBeenCalled();
    // Newly assigned → event with the member's name.
    vi.mocked(getCustomerMemory).mockResolvedValueOnce({
      id: "x",
      business_id: BIZ,
      customer_e164: CUSTOMER,
      owner_employee_id: null
    } as never);
    await DETAIL_PATCH(patchReq({ ownerEmployeeId: MEMBER }), params(encodeURIComponent(CUSTOMER)));
    expect(fireContactEvent).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ kind: "owner_assigned", ownerName: "Dania" })
    );
  });

  it("forwards a birthday set/clear to updateCustomerOwnerFields", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ userId: "u", email: "o@o.com", isAdmin: true });
    vi.mocked(getCustomerMemory).mockResolvedValueOnce({
      id: "x",
      business_id: BIZ,
      customer_e164: CUSTOMER
    } as never);
    const res = await DETAIL_PATCH(
      patchReq({ birthday: "1990-07-10" }),
      params(encodeURIComponent(CUSTOMER))
    );
    expect(res.status).toBe(200);
    expect(updateCustomerOwnerFields).toHaveBeenCalledWith(BIZ, CUSTOMER, {
      birthday: "1990-07-10"
    });
    // Junk shapes are rejected at the schema layer, BEFORE the contact
    // lookup, so no getCustomerMemory mock is queued for this call.
    const bad = await DETAIL_PATCH(
      patchReq({ birthday: "July 10" }),
      params(encodeURIComponent(CUSTOMER))
    );
    expect(bad.status).toBe(400);
  });

  it("an alias URL writes (and fires goals) against the surviving row's PRIMARY number", async () => {
    const PRIMARY = "+15550009999";
    vi.mocked(getAuthUser).mockResolvedValue({ userId: "u", email: "o@o.com", isAdmin: true });
    // The URL segment is a merged-away alias; the alias-aware lookup resolves
    // to the surviving row keyed on PRIMARY.
    vi.mocked(getCustomerMemory).mockResolvedValueOnce({
      id: "x",
      business_id: BIZ,
      customer_e164: PRIMARY,
      alias_e164s: [CUSTOMER],
      tags: []
    } as never);
    const res = await DETAIL_PATCH(
      patchReq({ tags: ["Engaged"] }),
      params(encodeURIComponent(CUSTOMER))
    );
    expect(res.status).toBe(200);
    expect(updateCustomerOwnerFields).toHaveBeenCalledWith(BIZ, PRIMARY, {
      tags: ["Engaged"]
    });
    // Goal events fan out over every linked number, a parked run may still
    // be keyed on the merged-away alias.
    expect(fireGoalEvent).toHaveBeenCalledWith(BIZ, PRIMARY, {
      kind: "tag_added",
      tag: "Engaged"
    });
    expect(fireGoalEvent).toHaveBeenCalledWith(BIZ, CUSTOMER, {
      kind: "tag_added",
      tag: "Engaged"
    });
  });

  it("non-tag edits fire no goal events", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ userId: "u", email: "o@o.com", isAdmin: true });
    vi.mocked(getCustomerMemory).mockResolvedValueOnce({
      id: "x",
      business_id: BIZ,
      customer_e164: CUSTOMER
    } as never);
    const res = await DETAIL_PATCH(
      patchReq({ pinnedMd: "note" }),
      params(encodeURIComponent(CUSTOMER))
    );
    expect(res.status).toBe(200);
    expect(fireGoalEvent).not.toHaveBeenCalled();
  });

  it("assigns an owner only after validating them against the business roster", async () => {
    const MEMBER = "22222222-2222-4222-8222-222222222222";
    vi.mocked(getAuthUser).mockResolvedValue({ userId: "u", email: "o@o.com", isAdmin: true });
    vi.mocked(getCustomerMemory).mockResolvedValue({
      id: "x",
      business_id: BIZ,
      customer_e164: CUSTOMER
    } as never);
    // Not on the roster → 400, nothing written.
    vi.mocked(getTeamMember).mockResolvedValueOnce(null);
    const rejected = await DETAIL_PATCH(
      patchReq({ ownerEmployeeId: MEMBER }),
      params(encodeURIComponent(CUSTOMER))
    );
    expect(rejected.status).toBe(400);
    expect(updateCustomerOwnerFields).not.toHaveBeenCalled();
    // On the roster → forwarded.
    vi.mocked(getTeamMember).mockResolvedValueOnce({ id: MEMBER, name: "Dave" } as never);
    const ok = await DETAIL_PATCH(
      patchReq({ ownerEmployeeId: MEMBER }),
      params(encodeURIComponent(CUSTOMER))
    );
    expect(ok.status).toBe(200);
    expect(updateCustomerOwnerFields).toHaveBeenCalledWith(BIZ, CUSTOMER, {
      ownerEmployeeId: MEMBER
    });
  });

  it("clears the owner (null) without a roster lookup", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ userId: "u", email: "o@o.com", isAdmin: true });
    vi.mocked(getCustomerMemory).mockResolvedValueOnce({
      id: "x",
      business_id: BIZ,
      customer_e164: CUSTOMER
    } as never);
    const res = await DETAIL_PATCH(
      patchReq({ ownerEmployeeId: null }),
      params(encodeURIComponent(CUSTOMER))
    );
    expect(res.status).toBe(200);
    expect(getTeamMember).not.toHaveBeenCalled();
    expect(updateCustomerOwnerFields).toHaveBeenCalledWith(BIZ, CUSTOMER, {
      ownerEmployeeId: null
    });
  });

  it("still 404s when the row is missing and the patch includes OTHER fields alongside smsReplyMode", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({ userId: "u", email: "o@o.com", isAdmin: true });
    vi.mocked(getCustomerMemory).mockResolvedValueOnce(null);
    const res = await DETAIL_PATCH(
      patchReq({ smsReplyMode: "suppress", displayName: "Bot" }),
      params(encodeURIComponent(CUSTOMER))
    );
    expect(res.status).toBe(404);
    expect(setContactSmsReplyMode).not.toHaveBeenCalled();
    expect(updateCustomerOwnerFields).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/dashboard/customers/:e164", () => {
  it("calls deleteCustomerMemory and returns 200 (idempotent, no 404 if already gone)", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({
      userId: "u",
      email: "o@o.com",
      isAdmin: true
    });
    vi.mocked(getCustomerMemory).mockResolvedValue(null as never);
    const res = await DETAIL_DELETE(detailUrl(), params(encodeURIComponent(CUSTOMER)));
    expect(res.status).toBe(200);
    expect(deleteCustomerMemory).toHaveBeenCalledWith(BIZ, CUSTOMER);
    // Already-gone row → nothing to clean up.
    expect(deleteContactLinkedDocuments).not.toHaveBeenCalled();
  });

  it("deletes the contact's linked record documents before removing the row", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({
      userId: "u",
      email: "o@o.com",
      isAdmin: true
    });
    vi.mocked(getCustomerMemory).mockResolvedValue({
      id: "contact-1",
      customer_e164: CUSTOMER
    } as never);
    const res = await DETAIL_DELETE(detailUrl(), params(encodeURIComponent(CUSTOMER)));
    expect(res.status).toBe(200);
    expect(deleteContactLinkedDocuments).toHaveBeenCalledWith(BIZ, "contact-1");
    // Notes go with the profile too: the FK's SET NULL would otherwise
    // strand them as unreachable orphan rows.
    expect(deleteNotesForContact).toHaveBeenCalledWith(BIZ, "contact-1");
    // And their rows in the owner's own custom tables, for the same reason:
    // a deleted person's policy record must not survive as an unlinked row
    // in a list the owner reads as "everyone else".
    expect(deleteCustomTableRowsForContact).toHaveBeenCalledWith(BIZ, "contact-1");
    expect(deleteCustomerMemory).toHaveBeenCalledWith(BIZ, CUSTOMER);
  });

  it("aborts the contact delete when the custom-table cleanup fails (nothing orphans)", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({
      userId: "u",
      email: "o@o.com",
      isAdmin: true
    });
    vi.mocked(getCustomerMemory).mockResolvedValue({
      id: "contact-1",
      customer_e164: CUSTOMER
    } as never);
    vi.mocked(deleteCustomTableRowsForContact).mockRejectedValueOnce(new Error("rows boom"));
    const res = await DETAIL_DELETE(detailUrl(), params(encodeURIComponent(CUSTOMER)));
    expect(res.status).toBe(500);
    expect(deleteCustomerMemory).not.toHaveBeenCalled();
  });

  it("aborts the contact delete when the notes cleanup fails (nothing orphans)", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({
      userId: "u",
      email: "o@o.com",
      isAdmin: true
    });
    vi.mocked(getCustomerMemory).mockResolvedValue({
      id: "contact-1",
      customer_e164: CUSTOMER
    } as never);
    vi.mocked(deleteNotesForContact).mockRejectedValueOnce(new Error("notes boom"));
    const res = await DETAIL_DELETE(detailUrl(), params(encodeURIComponent(CUSTOMER)));
    expect(res.status).toBe(500);
    expect(deleteCustomerMemory).not.toHaveBeenCalled();
  });

  it("aborts the contact delete when document cleanup fails (nothing orphans)", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({
      userId: "u",
      email: "o@o.com",
      isAdmin: true
    });
    vi.mocked(getCustomerMemory).mockResolvedValue({
      id: "contact-1",
      customer_e164: CUSTOMER
    } as never);
    vi.mocked(deleteContactLinkedDocuments).mockRejectedValueOnce(new Error("cleanup boom"));
    const res = await DETAIL_DELETE(detailUrl(), params(encodeURIComponent(CUSTOMER)));
    expect(res.status).toBe(500);
    expect(deleteCustomerMemory).not.toHaveBeenCalled();
  });

  it("calls requireBusinessRole for non-admin owners before deleting", async () => {
    vi.mocked(getAuthUser).mockResolvedValue({
      userId: "u",
      email: "o@o.com",
      isAdmin: false
    });
    await DETAIL_DELETE(detailUrl(), params(encodeURIComponent(CUSTOMER)));
    expect(requireBusinessRole).toHaveBeenCalledWith(BIZ, "operate_messages");
  });
});

describe("POST /api/dashboard/customers (add with birthday)", () => {
  const ROW = {
    id: "row-1",
    customer_e164: CUSTOMER,
    type: "customer",
    display_name: "Jane",
    email: "jane@example.com",
    last_channel: null,
    last_interaction_at: null,
    total_interaction_count: 0,
    pinned_md: null,
    summary_md: null,
    birthday: "1990-03-05"
  };

  function post(body: Record<string, unknown>): Request {
    return new Request(`http://localhost/api/dashboard/customers?businessId=${BIZ}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
  }

  beforeEach(() => {
    vi.mocked(getAuthUser).mockResolvedValue({ email: "owner@biz.com", isAdmin: true } as never);
  });

  it("passes a birthday through on a phone-keyed add", async () => {
    vi.mocked(createCustomerMemory).mockResolvedValue(ROW as never);
    const res = await LIST_POST(
      post({ customerE164: CUSTOMER, displayName: "Jane", birthday: "1990-03-05" })
    );
    expect(res.status).toBe(201);
    expect(createCustomerMemory).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ birthday: "1990-03-05" })
    );
  });

  it("passes a birthday through on an email-only add", async () => {
    vi.mocked(ensureEmailContact).mockResolvedValue({
      row: { ...ROW, customer_e164: "email:jane@example.com" },
      created: true
    } as never);
    const res = await LIST_POST(post({ email: "jane@example.com", birthday: "1600-03-05" }));
    expect(res.status).toBe(201);
    expect(ensureEmailContact).toHaveBeenCalledWith(
      BIZ,
      "jane@example.com",
      expect.objectContaining({ birthday: "1600-03-05" })
    );
  });

  it("rejects an impossible or future birthday with 400 and creates nothing", async () => {
    for (const birthday of ["1990-02-30", "2999-01-01", "03/05/1990"]) {
      const res = await LIST_POST(post({ customerE164: CUSTOMER, birthday }));
      expect(res.status).toBe(400);
    }
    expect(createCustomerMemory).not.toHaveBeenCalled();
  });
});
