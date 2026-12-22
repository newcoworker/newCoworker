import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/mcp/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/auth")>();
  return {
    ...actual,
    resolveMcpBusinessId: vi.fn(async (_auth, explicit?: string) => explicit ?? "biz-1"),
    requireMcpBusinessRole: vi.fn(async () => "owner")
  };
});
vi.mock("@/lib/customer-memory/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/customer-memory/db")>();
  return {
    ...actual,
    createCustomerMemory: vi.fn(),
    getCustomerMemory: vi.fn(),
    updateCustomerOwnerFields: vi.fn()
  };
});
vi.mock("@/lib/ai-flows/contact-event-hooks", () => ({ fireContactEvent: vi.fn() }));
vi.mock("@/lib/ai-flows/goal-hooks", () => ({ fireGoalEvent: vi.fn() }));
vi.mock("@/lib/db/employees", () => ({ getTeamMember: vi.fn() }));

import { requireMcpBusinessRole } from "@/lib/mcp/auth";
import { createContactTool, updateContactTool } from "@/lib/mcp/tools/contacts";
import {
  createCustomerMemory,
  CustomerExistsError,
  getCustomerMemory,
  updateCustomerOwnerFields
} from "@/lib/customer-memory/db";
import { fireContactEvent } from "@/lib/ai-flows/contact-event-hooks";
import { fireGoalEvent } from "@/lib/ai-flows/goal-hooks";
import { getTeamMember } from "@/lib/db/employees";
import { runTool } from "./helpers/run-mcp-tool";

const AUTH = { userId: "user-1", email: "owner@biz.com" };

const ROW = {
  customer_e164: "+15550001111",
  display_name: "Ann",
  email: "ann@x.com",
  type: "customer",
  tags: [] as string[],
  owner_employee_id: null as string | null,
  birthday: null as string | null
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireMcpBusinessRole).mockResolvedValue("owner");
});

describe("create_contact", () => {
  it("creates the profile and fires contact_created", async () => {
    vi.mocked(createCustomerMemory).mockResolvedValue(ROW as never);
    const result = await runTool(createContactTool, 
      { phone: "555-000-1111", name: "Ann", email: "ann@x.com", type: "customer" },
      AUTH
    );
    expect(createCustomerMemory).toHaveBeenCalledWith("biz-1", {
      customerE164: "+15550001111",
      displayName: "Ann",
      email: "ann@x.com",
      pinnedMd: null,
      type: "customer"
    });
    expect(fireContactEvent).toHaveBeenCalledWith(
      "biz-1",
      expect.objectContaining({
        kind: "contact_created",
        contact: { e164: "+15550001111", name: "Ann", email: "ann@x.com" }
      })
    );
    expect(result).toEqual({
      created: true,
      phone: "+15550001111",
      name: "Ann",
      email: "ann@x.com",
      type: "customer",
      birthday: null
    });
  });

  it("passes a birthday through and returns it", async () => {
    vi.mocked(createCustomerMemory).mockResolvedValue({
      ...ROW,
      birthday: "1990-03-05"
    } as never);
    const result = await runTool(
      createContactTool,
      { phone: "+15550001111", birthday: "1990-03-05" },
      AUTH
    );
    expect(createCustomerMemory).toHaveBeenCalledWith(
      "biz-1",
      expect.objectContaining({ birthday: "1990-03-05" })
    );
    expect(result).toMatchObject({ birthday: "1990-03-05" });
  });

  it("accepts a placeholder year, matching update_contact", async () => {
    vi.mocked(createCustomerMemory).mockResolvedValue({
      ...ROW,
      birthday: "1600-03-05"
    } as never);
    await runTool(createContactTool, { phone: "+15550001111", birthday: "1600-03-05" }, AUTH);
    expect(createCustomerMemory).toHaveBeenCalledWith(
      "biz-1",
      expect.objectContaining({ birthday: "1600-03-05" })
    );
  });

  it("rejects an impossible birthday before creating anything", async () => {
    await expect(
      runTool(createContactTool, { phone: "+15550001111", birthday: "1990-02-30" }, AUTH)
    ).rejects.toThrow(/not a real calendar date/);
    expect(createCustomerMemory).not.toHaveBeenCalled();
  });

  it("rejects a future birthday before creating anything", async () => {
    await expect(
      runTool(createContactTool, { phone: "+15550001111", birthday: "2999-01-01" }, AUTH)
    ).rejects.toThrow(/in the future/);
    expect(createCustomerMemory).not.toHaveBeenCalled();
  });

  it("omits name/email from the trigger payload when absent", async () => {
    vi.mocked(createCustomerMemory).mockResolvedValue({
      ...ROW,
      display_name: null,
      email: null
    } as never);
    await runTool(createContactTool, { phone: "+15550001111" }, AUTH);
    expect(createCustomerMemory).toHaveBeenCalledWith("biz-1", {
      customerE164: "+15550001111",
      displayName: null,
      email: null,
      pinnedMd: null
    });
    expect(fireContactEvent).toHaveBeenCalledWith(
      "biz-1",
      expect.objectContaining({ contact: { e164: "+15550001111" } })
    );
  });

  it("points duplicates at update_contact", async () => {
    vi.mocked(createCustomerMemory).mockRejectedValue(
      new CustomerExistsError("+15550001111")
    );
    await expect(
      runTool(createContactTool, { phone: "+15550001111" }, AUTH)
    ).rejects.toThrow(/use update_contact/);
  });

  it("rethrows unexpected failures", async () => {
    vi.mocked(createCustomerMemory).mockRejectedValue(new Error("db down"));
    await expect(
      runTool(createContactTool, { phone: "+15550001111" }, AUTH)
    ).rejects.toThrow("db down");
  });
});

describe("update_contact", () => {
  it("errors when the contact does not exist", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValue(null);
    await expect(
      runTool(updateContactTool, { phone: "+15550001111", name: "Ann" }, AUTH)
    ).rejects.toThrow(/use create_contact/);
    expect(updateCustomerOwnerFields).not.toHaveBeenCalled();
  });

  it("patches only the supplied fields (manual name provenance)", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValue(ROW as never);
    const result = await runTool(updateContactTool, 
      { phone: "+15550001111", name: "Annie", notes: "VIP", type: "tester", birthday: null },
      AUTH
    );
    expect(updateCustomerOwnerFields).toHaveBeenCalledWith("biz-1", "+15550001111", {
      displayName: "Annie",
      nameSource: "manual",
      pinnedMd: "VIP",
      type: "tester",
      birthday: null
    });
    expect(fireContactEvent).not.toHaveBeenCalled();
    expect(result).toEqual({
      updated: true,
      phone: "+15550001111",
      contact_name: "Ann",
      changes: [
        { field: "name", from: "Ann", to: "Annie" },
        { field: "notes", from: "none", to: "VIP" },
        { field: "type", from: "customer", to: "tester" }
      ]
    });
  });

  it("also patches email when supplied", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValue(ROW as never);
    await runTool(updateContactTool, { phone: "+15550001111", email: "new@x.com" }, AUTH);
    expect(updateCustomerOwnerFields).toHaveBeenCalledWith("biz-1", "+15550001111", {
      email: "new@x.com"
    });
  });

  it("diffs tags and fires goal + tag_changed events for adds and removes", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValue({
      ...ROW,
      tags: ["New Lead", "Contacted"]
    } as never);
    await runTool(updateContactTool, 
      { phone: "+15550001111", tags: ["Contacted", "Booked"] },
      AUTH
    );
    expect(updateCustomerOwnerFields).toHaveBeenCalledWith("biz-1", "+15550001111", {
      tags: ["Contacted", "Booked"]
    });
    // "Booked" was added → goal fast-forward + tag_changed(added).
    expect(fireGoalEvent).toHaveBeenCalledTimes(1);
    expect(fireGoalEvent).toHaveBeenCalledWith("biz-1", "+15550001111", {
      kind: "tag_added",
      tag: "Booked"
    });
    // "New Lead" was removed → tag_changed(removed). "Contacted" unchanged.
    const tagEvents = vi
      .mocked(fireContactEvent)
      .mock.calls.filter(([, e]) => (e as { kind: string }).kind === "tag_changed");
    expect(tagEvents).toHaveLength(2);
    expect(tagEvents[0][1]).toMatchObject({ tag: "Booked", change: "added" });
    expect(tagEvents[1][1]).toMatchObject({ tag: "New Lead", change: "removed" });
  });

  it("handles a null stored tag set", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValue({ ...ROW, tags: null } as never);
    await runTool(updateContactTool, { phone: "+15550001111", tags: ["Won"] }, AUTH);
    expect(fireGoalEvent).toHaveBeenCalledWith("biz-1", "+15550001111", {
      kind: "tag_added",
      tag: "Won"
    });
  });

  it("fans goal events out to merged alias numbers", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValue({
      ...ROW,
      alias_e164s: ["+15550009999"]
    } as never);
    await runTool(updateContactTool, { phone: "+15550001111", tags: ["Won"] }, AUTH);
    // A parked run may be keyed on the merged-away number, both must jump.
    expect(fireGoalEvent).toHaveBeenCalledTimes(2);
    expect(fireGoalEvent).toHaveBeenCalledWith("biz-1", "+15550001111", {
      kind: "tag_added",
      tag: "Won"
    });
    expect(fireGoalEvent).toHaveBeenCalledWith("biz-1", "+15550009999", {
      kind: "tag_added",
      tag: "Won"
    });
  });

  it("fires owner_assigned with the member's name on a real owner change", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValue(ROW as never);
    vi.mocked(getTeamMember).mockResolvedValue({ name: "Sam" } as never);
    await runTool(updateContactTool, 
      { phone: "+15550001111", owner_employee_id: "3b241101-e2bb-4255-8caf-4136c566a962" },
      AUTH
    );
    expect(updateCustomerOwnerFields).toHaveBeenCalledWith("biz-1", "+15550001111", {
      ownerEmployeeId: "3b241101-e2bb-4255-8caf-4136c566a962"
    });
    expect(fireContactEvent).toHaveBeenCalledWith(
      "biz-1",
      expect.objectContaining({ kind: "owner_assigned", ownerName: "Sam" })
    );
  });

  it("refuses an owner who is not on this business's roster", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValue(ROW as never);
    vi.mocked(getTeamMember).mockResolvedValue(null);
    await expect(
      runTool(updateContactTool, 
        { phone: "+15550001111", owner_employee_id: "3b241101-e2bb-4255-8caf-4136c566a962" },
        AUTH
      )
    ).rejects.toThrow(/not on this business's roster/);
    expect(updateCustomerOwnerFields).not.toHaveBeenCalled();
    expect(fireContactEvent).not.toHaveBeenCalled();
  });

  it("omits ownerName when the roster row has an empty name", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValue(ROW as never);
    vi.mocked(getTeamMember).mockResolvedValue({ name: "" } as never);
    await runTool(updateContactTool, 
      { phone: "+15550001111", owner_employee_id: "3b241101-e2bb-4255-8caf-4136c566a962" },
      AUTH
    );
    const call = vi.mocked(fireContactEvent).mock.calls[0][1] as Record<string, unknown>;
    expect(call.kind).toBe("owner_assigned");
    expect("ownerName" in call).toBe(false);
  });

  it("fills a name, email, and type when the stored values are empty", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValue({
      ...ROW,
      display_name: null,
      email: null,
      type: null
    } as never);
    const result = await runTool(
      updateContactTool,
      { phone: "+15550001111", name: "Ann", email: "ann@x.com", type: "customer" },
      AUTH
    );
    expect(result).toMatchObject({
      changes: expect.arrayContaining([
        { field: "name", from: "none", to: "Ann" },
        { field: "email", from: "none", to: "ann@x.com" },
        { field: "type", from: "none", to: "customer" }
      ])
    });
  });

  it("skips a field when the new value matches what is stored", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValue({
      ...ROW,
      pinned_md: "VIP",
      birthday: "1990-01-01",
      tags: ["New"]
    } as never);
    const result = await runTool(
      updateContactTool,
      {
        phone: "+15550001111",
        name: "Ann",
        email: "ann@x.com",
        notes: "VIP",
        type: "customer",
        tags: ["New"],
        birthday: "1990-01-01"
      },
      AUTH
    );
    expect(result).toMatchObject({ changes: [] });
  });

  it("records an email and birthday change, and names a missing previous owner", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValue({
      ...ROW,
      email: "old@x.com",
      birthday: "1990-01-01",
      owner_employee_id: "3b241101-e2bb-4255-8caf-4136c566a962"
    } as never);
    vi.mocked(getTeamMember)
      .mockResolvedValueOnce({ name: "" } as never)
      .mockRejectedValueOnce(new Error("roster row unreadable"));
    const result = await runTool(
      updateContactTool,
      {
        phone: "+15550001111",
        email: "new@x.com",
        birthday: "1991-02-02",
        owner_employee_id: "4b241101-e2bb-4255-8caf-4136c566a962"
      },
      AUTH
    );
    expect(result).toMatchObject({
      changes: expect.arrayContaining([
        { field: "email", from: "old@x.com", to: "new@x.com" },
        { field: "birthday", from: "1990-01-01", to: "1991-02-02" },
        { field: "owner", from: "another teammate", to: "another teammate" }
      ])
    });
  });

  it("does not fire owner_assigned on a clear or a no-op owner write", async () => {
    vi.mocked(getCustomerMemory).mockResolvedValue({
      ...ROW,
      owner_employee_id: "3b241101-e2bb-4255-8caf-4136c566a962"
    } as never);
    vi.mocked(getTeamMember).mockResolvedValue({ name: "Sam" } as never);
    const result = await runTool(updateContactTool, 
      { phone: "+15550001111", owner_employee_id: null },
      AUTH
    );
    // Clearing is not an assignment, so owner_assigned does not fire. The
    // change note still looks up the previous owner's name.
    expect(getTeamMember).toHaveBeenCalledWith(
      "biz-1",
      "3b241101-e2bb-4255-8caf-4136c566a962"
    );
    expect(result).toMatchObject({
      changes: [{ field: "owner", from: "Sam", to: "unassigned" }]
    });
    await runTool(updateContactTool, 
      { phone: "+15550001111", owner_employee_id: "3b241101-e2bb-4255-8caf-4136c566a962" },
      AUTH
    );
    expect(fireContactEvent).not.toHaveBeenCalled();
  });
});
