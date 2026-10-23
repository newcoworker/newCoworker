/**
 * Matching an inbound message to outreach we sent
 * (src/lib/outreach/inbound-reply.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/residency/read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/residency/read")>();
  return { ...actual, readMovedRows: vi.fn(async () => []) };
});

import {
  findOutreachReply,
  internetHeader,
  outreachRfcMessageId,
  scanOutreachInboxReplies
} from "@/lib/outreach/inbound-reply";
import { __clearResidencyModeCache, readMovedRows } from "@/lib/residency/read";

const BIZ = "11111111-1111-4111-8111-111111111111";

type Step = { data: unknown; error?: { message: string } | null; throw?: boolean };

function scriptedDb(steps: Step[], mode = "supabase") {
  let index = 0;
  const ins: string[][] = [];
  const db = {
    from: (table: string) => {
      if (table === "businesses") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({ data: { data_residency_mode: mode }, error: null })
            })
          })
        };
      }
      const step = steps[index++] ?? { data: [] };
      const api = {
        select: () => api,
        eq: () => api,
        in: (_column: string, values: string[]) => {
          ins.push(values);
          return api;
        },
        limit: () => {
          if (step.throw) return Promise.reject(new Error("down"));
          return Promise.resolve({ data: step.data, error: step.error ?? null });
        }
      };
      return api;
    }
  };
  return { db: db as never, ins, calls: () => index };
}

beforeEach(() => {
  __clearResidencyModeCache();
  vi.mocked(readMovedRows).mockReset();
  vi.mocked(readMovedRows).mockResolvedValue([]);
});

describe("internetHeader", () => {
  it("matches the header name without caring about case, and ignores blanks", () => {
    expect(
      internetHeader(
        [
          { name: "Received", value: "x" },
          { name: "In-Reply-To", value: "  <id@host>  " },
          { name: "", value: "nope" }
        ],
        "in-reply-to"
      )
    ).toBe("<id@host>");
    expect(internetHeader([{ name: "In-Reply-To", value: "  " }], "In-Reply-To")).toBe("");
    expect(internetHeader(undefined, "References")).toBe("");
    expect(internetHeader(null, "References")).toBe("");
    expect(internetHeader([], "  ")).toBe("");
    expect(internetHeader([{ name: undefined, value: "<id@host>" }], "In-Reply-To")).toBe("");
    expect(internetHeader([{ name: "In-Reply-To", value: undefined }], "In-Reply-To")).toBe("");
  });
});

describe("outreachRfcMessageId", () => {
  it("builds an angle-bracket id on the tenant mail domain", () => {
    expect(outreachRfcMessageId("abc")).toMatch(/^<outreach\.abc@[^>]+>$/);
  });
});

describe("findOutreachReply", () => {
  it("is not a match when the message names no thread, no message id, and no sender", async () => {
    const { db, calls } = scriptedDb([]);
    expect(await findOutreachReply(BIZ, {}, db)).toEqual({
      matched: false,
      correspondentEmails: []
    });
    expect(calls()).toBe(0);
    expect(await findOutreachReply(BIZ, { fromEmail: "not-an-email" }, db)).toEqual({
      matched: false,
      correspondentEmails: []
    });
    expect(calls()).toBe(0);
  });

  it("matches the sender only when the message is a reply to mail we already sent", async () => {
    const bare = scriptedDb([]);
    expect(await findOutreachReply(BIZ, { fromEmail: "lead@acme.com" }, bare.db)).toEqual({
      matched: false,
      correspondentEmails: []
    });
    expect(
      await findOutreachReply(BIZ, { fromEmail: "lead@acme.com", inReplyTo: "  " }, bare.db)
    ).toEqual({ matched: false, correspondentEmails: [] });
    expect(bare.calls()).toBe(0);

    const sent = scriptedDb([{ data: [{ status: "sent", sent_at: "2026-10-01T00:00:00.000Z" }] }]);
    expect(
      await findOutreachReply(BIZ, { fromEmail: "Owner@Acme.com", inReplyTo: "reply" }, sent.db)
    ).toEqual({
      matched: true,
      correspondentEmails: ["owner@acme.com"]
    });
    expect(sent.calls()).toBe(1);

    const byReferences = scriptedDb([{ data: [{ status: "replied" }] }]);
    expect(
      await findOutreachReply(BIZ, { fromEmail: "lead@acme.com", references: "reply" }, byReferences.db)
    ).toEqual({
      matched: true,
      correspondentEmails: ["lead@acme.com"]
    });

    const afterMiss = scriptedDb([
      { data: [] },
      { data: [] },
      { data: [] },
      { data: [{ status: "sent", sent_at: "2026-10-01T00:00:00.000Z" }] }
    ]);
    expect(
      await findOutreachReply(
        BIZ,
        { fromEmail: "lead@acme.com", inReplyTo: "<other@host>" },
        afterMiss.db
      )
    ).toEqual({
      matched: true,
      correspondentEmails: ["lead@acme.com"]
    });

    const booked = scriptedDb([{ data: [{ status: "failed", sent_at: "2026-10-01T00:00:00.000Z" }] }]);
    expect(
      await findOutreachReply(BIZ, { fromEmail: "lead@acme.com", inReplyTo: "reply" }, booked.db)
    ).toEqual({
      matched: true,
      correspondentEmails: ["lead@acme.com"]
    });

    const drafted = scriptedDb([{ data: [{ status: "drafted", sent_at: null }] }]);
    expect(
      await findOutreachReply(BIZ, { fromEmail: "lead@acme.com", inReplyTo: "reply" }, drafted.db)
    ).toEqual({
      matched: false,
      correspondentEmails: []
    });

    const blankStamp = scriptedDb([{ data: [{ status: "skipped", sent_at: "  " }] }]);
    expect(
      await findOutreachReply(BIZ, { fromEmail: "lead@acme.com", inReplyTo: "reply" }, blankStamp.db)
    ).toEqual({
      matched: false,
      correspondentEmails: []
    });

    const oddStatus = scriptedDb([{ data: [{ status: 1, sent_at: "2026-10-01" }] }]);
    expect(
      await findOutreachReply(BIZ, { fromEmail: "lead@acme.com", inReplyTo: "reply" }, oddStatus.db)
    ).toEqual({
      matched: true,
      correspondentEmails: ["lead@acme.com"]
    });

    const empty = scriptedDb([{ data: [] }]);
    expect(
      await findOutreachReply(BIZ, { fromEmail: "lead@acme.com", references: "reply" }, empty.db)
    ).toEqual({
      matched: false,
      correspondentEmails: []
    });

    const errored = scriptedDb([{ data: null, error: { message: "down" } }]);
    expect(
      await findOutreachReply(BIZ, { fromEmail: "lead@acme.com", inReplyTo: "reply" }, errored.db)
    ).toBeNull();

    const thrown = scriptedDb([{ data: [], throw: true }]);
    expect(
      await findOutreachReply(BIZ, { fromEmail: "lead@acme.com", inReplyTo: "reply" }, thrown.db)
    ).toBeNull();
  });

  it("matches a coworker thread and keeps the correspondent address", async () => {
    const { db } = scriptedDb([
      { data: [{ correspondent_email: "Info@Acme.com", note: 1 }] },
      { data: [] }
    ]);
    expect(await findOutreachReply(BIZ, { threadId: "t-1" }, db)).toEqual({
      matched: true,
      correspondentEmails: ["info@acme.com"]
    });
  });

  it("matches an outbound email_log row on the same thread", async () => {
    const { db } = scriptedDb([{ data: [] }, { data: [{ to_email: "lead@acme.com" }] }]);
    const hit = await findOutreachReply(BIZ, { threadId: " t-1 " }, db);
    expect(hit).toEqual({ matched: true, correspondentEmails: ["lead@acme.com"] });
  });

  it("matches In-Reply-To and References against the ids we stored", async () => {
    const byRef = scriptedDb([
      { data: [] },
      { data: [] },
      { data: [{ to_email: "lead@acme.com" }] }
    ]);
    expect(
      await findOutreachReply(
        BIZ,
        { threadId: "t-1", inReplyTo: "<Outreach.ABC@host>", references: "<outreach.abc@host>" },
        byRef.db
      )
    ).toEqual({ matched: true, correspondentEmails: ["lead@acme.com"] });
    expect(byRef.ins[0]?.some((id) => id.toLowerCase() === "<outreach.abc@host>")).toBe(true);
    expect(byRef.ins[0]?.some((id) => id.toLowerCase() === "outreach.abc@host")).toBe(true);

    const byProvider = scriptedDb([
      { data: [] },
      { data: [{ to_email: "other@acme.com" }] }
    ]);
    expect(
      await findOutreachReply(BIZ, { inReplyTo: "plain-id@host" }, byProvider.db)
    ).toEqual({ matched: true, correspondentEmails: ["other@acme.com"] });

    const bySent = scriptedDb([
      { data: [] },
      { data: [] },
      { data: [{ correspondent_email: "sent@acme.com" }] }
    ]);
    expect(
      await findOutreachReply(BIZ, { references: "id@host also" }, bySent.db)
    ).toEqual({ matched: true, correspondentEmails: ["sent@acme.com"] });
  });

  it("returns null when a lookup errors, and not a match when nothing hits", async () => {
    const errored = scriptedDb([{ data: null, error: { message: "down" } }]);
    expect(await findOutreachReply(BIZ, { threadId: "t-1" }, errored.db)).toBeNull();

    const thrown = scriptedDb([{ data: [], throw: true }]);
    expect(await findOutreachReply(BIZ, { threadId: "t-1" }, thrown.db)).toBeNull();

    const logThrown = scriptedDb([{ data: [] }, { data: [], throw: true }]);
    expect(await findOutreachReply(BIZ, { threadId: "t-1" }, logThrown.db)).toBeNull();

    // A row with no usable address is still our thread. The address is only
    // an extra candidate for the ledger lookup.
    const junkEmail = scriptedDb([
      { data: [{ correspondent_email: "not-an-email" }, null, "nope"] },
      { data: [] }
    ]);
    expect(await findOutreachReply(BIZ, { threadId: "t-1" }, junkEmail.db)).toEqual({
      matched: true,
      correspondentEmails: []
    });

    const miss = scriptedDb([
      { data: [null, "nope"] },
      { data: "not-rows" },
      { data: [] },
      { data: [] },
      { data: [] }
    ]);
    expect(
      await findOutreachReply(BIZ, { threadId: "t-1", inReplyTo: "<id@host>" }, miss.db)
    ).toEqual({ matched: false, correspondentEmails: [] });

    const threadThenError = scriptedDb([
      { data: [] },
      { data: null, error: { message: "down" } }
    ]);
    expect(await findOutreachReply(BIZ, { threadId: "t-1" }, threadThenError.db)).toBeNull();

    const refError = scriptedDb([{ data: null, error: { message: "down" } }]);
    expect(await findOutreachReply(BIZ, { inReplyTo: "<id@host>" }, refError.db)).toBeNull();

    const providerError = scriptedDb([
      { data: [] },
      { data: null, error: { message: "down" } }
    ]);
    expect(await findOutreachReply(BIZ, { inReplyTo: "<id@host>" }, providerError.db)).toBeNull();

    const sentError = scriptedDb([
      { data: [] },
      { data: [] },
      { data: null, error: { message: "down" } }
    ]);
    expect(await findOutreachReply(BIZ, { references: "<id@host>" }, sentError.db)).toBeNull();
  });

  it("looks up at most eight referenced ids, once each", async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `<id${i}@host>`);
    const { db, ins } = scriptedDb([{ data: [{ to_email: "lead@acme.com" }] }]);
    await findOutreachReply(
      BIZ,
      { references: `${ids[0]} ${ids[0]} ${ids.slice(1).join(" ")}` },
      db
    );
    const lookedUp = ins[0] ?? [];
    expect(lookedUp.some((id) => id.toLowerCase() === "<id0@host>")).toBe(true);
    expect(lookedUp.some((id) => id.toLowerCase() === "<id7@host>")).toBe(true);
    expect(lookedUp.some((id) => id.toLowerCase() === "<id8@host>")).toBe(false);
  });

  it("reads email_log from the tenant box when residency moved the rows", async () => {
    vi.mocked(readMovedRows).mockResolvedValueOnce([{ to_email: "Box@Acme.com" }]);
    const { db, calls } = scriptedDb([{ data: [] }], "vps");
    expect(await findOutreachReply(BIZ, { threadId: "t-box" }, db)).toEqual({
      matched: true,
      correspondentEmails: ["box@acme.com"]
    });
    // The coworker thread is still central. The send log is not.
    expect(calls()).toBe(1);
    expect(readMovedRows).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({ table: "email_log", limit: 5 })
    );

    vi.mocked(readMovedRows).mockResolvedValueOnce([{ to_email: "ref@acme.com" }]);
    const byRef = scriptedDb([], "vps");
    expect(await findOutreachReply(BIZ, { inReplyTo: "<id@host>" }, byRef.db)).toEqual({
      matched: true,
      correspondentEmails: ["ref@acme.com"]
    });
    expect(readMovedRows).toHaveBeenCalledWith(
      BIZ,
      expect.objectContaining({
        filters: expect.arrayContaining([
          expect.objectContaining({ column: "message_ref", op: "in" })
        ])
      })
    );

    vi.mocked(readMovedRows).mockRejectedValueOnce(new Error("box down"));
    const down = scriptedDb([{ data: [] }], "vps");
    expect(await findOutreachReply(BIZ, { threadId: "t-box" }, down.db)).toBeNull();
  });

  it("keeps reading central when the residency mode lookup throws", async () => {
    const db = {
      from: (table: string) => {
        if (table === "businesses") throw new Error("mode down");
        const api = {
          select: () => api,
          eq: () => api,
          in: () => api,
          limit: () => Promise.resolve({ data: [{ to_email: "lead@acme.com" }], error: null })
        };
        return api;
      }
    };
    expect(await findOutreachReply(BIZ, { threadId: "t-1" }, db as never)).toEqual({
      matched: true,
      correspondentEmails: ["lead@acme.com"]
    });
  });
});

describe("scanOutreachInboxReplies", () => {
  it("records each matching message and skips a lookup that throws", async () => {
    const note = vi.fn(async () => "replied" as const);
    const find = vi
      .fn()
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValueOnce({ matched: false, correspondentEmails: [] })
      .mockResolvedValueOnce({ matched: true, correspondentEmails: ["lead@acme.com"] })
      .mockResolvedValueOnce({ matched: true, correspondentEmails: [] });
    const count = await scanOutreachInboxReplies(
      BIZ,
      [
        { fromEmail: "a@b.com", bodyText: "one" },
        { fromEmail: "b@b.com", bodyText: "two" },
        { fromEmail: "Owner@Acme.com", bodyText: "take me off" },
        { fromEmail: "c@b.com" }
      ],
      {} as never,
      { find, note }
    );
    expect(count).toBe(2);
    expect(note).toHaveBeenCalledWith(
      BIZ,
      ["Owner@Acme.com", "lead@acme.com"],
      "take me off",
      expect.anything()
    );
    expect(note).toHaveBeenLastCalledWith(BIZ, ["c@b.com"], "", expect.anything());
  });

  it("uses the real matcher and recorder when no substitutes are passed", async () => {
    const db = { from() { throw new Error("down"); } };
    const count = await scanOutreachInboxReplies(
      BIZ,
      [{ fromEmail: "a@b.com", bodyText: "hi", threadId: "t-1" }],
      db as never
    );
    expect(count).toBe(0);

    const matched = await scanOutreachInboxReplies(
      BIZ,
      [{ fromEmail: "a@b.com", bodyText: "hi" }],
      db as never,
      { find: async () => ({ matched: true, correspondentEmails: [] }) }
    );
    expect(matched).toBe(1);
  });
});
