/**
 * Chat confirmation of a knowledge conflict
 * (src/lib/knowledge-contradictions/chat-resolve.ts): owner-only, the
 * card's rate limit, the card's resolveConflict path, and the card's undo.
 * Every test here fails on the pre-fix code: the module does not exist.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import {
  ACTION_TOOL_NAMES,
  actionToolDeclarations,
  type ActionToolGates
} from "@/lib/dashboard-chat/action-tools";
import { TOOL_GATES } from "@/lib/agent-tools/rowboat-gates";
import {
  KNOWLEDGE_CONFLICT_WRITE_RATE,
  knowledgeConflictActorKey,
  knowledgeConflictWriteRateKey,
  resolveKnowledgeConflictFromChat
} from "@/lib/knowledge-contradictions/chat-resolve";
import { detectConflicts } from "@/lib/knowledge-contradictions/detect";
import type {
  ConflictResolution,
  KnowledgeConflictRow
} from "@/lib/knowledge-contradictions/store";
import {
  replaceIdentitySection,
  sectionBody,
  splitIdentitySections
} from "@/lib/knowledge-tools/identity-sections";
import { createSupabaseServiceClient } from "@/lib/supabase/server";

const BIZ = "biz-chat-resolve-1";
const RATE_BIZ = "biz-chat-resolve-rate";
const REAL_BIZ = "biz-chat-resolve-real";
const CONFLICT_ID = "22222222-2222-4222-8222-222222222222";
const ACTOR = "owner-1";

function openRow(overrides: Partial<KnowledgeConflictRow> = {}): KnowledgeConflictRow {
  return {
    id: CONFLICT_ID,
    business_id: BIZ,
    fact_key: "price",
    fact_label: "price",
    kind: "price",
    values: [],
    status: "open",
    detected_at: "2026-11-20T15:00:00Z",
    resolved_at: null,
    resolved_by: null,
    resolution: null,
    alerted_at: null,
    created_at: "2026-11-20T15:00:00Z",
    updated_at: "2026-11-20T15:00:00Z",
    ...overrides
  };
}

describe("resolveKnowledgeConflictFromChat: owner-only", () => {
  it.each([["manager" as const], ["staff" as const], [null]])(
    "refuses a %s speaker before counting or reading",
    async (role) => {
      const rateLimitFn = vi.fn(() => ({ success: true, limit: 30, remaining: 29, reset: 0 }));
      const resolve = vi.fn();
      const result = await resolveKnowledgeConflictFromChat(
        {
          businessId: BIZ,
          conflictId: CONFLICT_ID,
          confirmedValue: "$150/week",
          actor: ACTOR,
          role
        },
        { rateLimitFn: rateLimitFn as never, resolve: resolve as never }
      );
      expect(result).toEqual({
        ok: false,
        code: "forbidden",
        message: "Only the business owner can confirm knowledge values"
      });
      expect(rateLimitFn).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
    }
  );

  it("refuses an owner role with no actor to record", async () => {
    const resolve = vi.fn();
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        conflictId: CONFLICT_ID,
        confirmedValue: "$150/week",
        actor: "   ",
        role: "owner"
      },
      { resolve: resolve as never }
    );
    expect(result.ok).toBe(false);
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe("resolveKnowledgeConflictFromChat: the card's rate limit", () => {
  it("canonicalizes the actor key: normalized email, else the user id", () => {
    expect(knowledgeConflictActorKey("Owner@Example.com", "owner-1")).toBe("owner@example.com");
    expect(knowledgeConflictActorKey("  owner@example.com  ", "owner-1")).toBe("owner@example.com");
    expect(knowledgeConflictActorKey(null, "owner-1")).toBe("owner-1");
    expect(knowledgeConflictActorKey(undefined, "owner-1")).toBe("owner-1");
    expect(knowledgeConflictActorKey("", "owner-1")).toBe("owner-1");
    expect(knowledgeConflictActorKey("   ", "owner-1")).toBe("owner-1");
    expect(knowledgeConflictActorKey(null, null)).toBe("");
    expect(knowledgeConflictActorKey(undefined, undefined)).toBe("");
  });

  it("shares the card's key and budget", () => {
    expect(KNOWLEDGE_CONFLICT_WRITE_RATE).toEqual({ interval: 60 * 1000, maxRequests: 30 });
    expect(knowledgeConflictWriteRateKey(BIZ, ACTOR)).toBe(
      `knowledge-conflicts-write:${BIZ}:${ACTOR}`
    );
  });

  it("checks the limiter with that key and budget, and stops when it refuses", async () => {
    const rateLimitFn = vi.fn(() => ({ success: false, limit: 30, remaining: 0, reset: 0 }));
    const resolve = vi.fn();
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        conflictId: CONFLICT_ID,
        confirmedValue: "$150/week",
        actor: ACTOR,
        role: "owner"
      },
      { rateLimitFn: rateLimitFn as never, resolve: resolve as never }
    );
    expect(rateLimitFn).toHaveBeenCalledWith(
      `knowledge-conflicts-write:${BIZ}:${ACTOR}`,
      { interval: 60 * 1000, maxRequests: 30 }
    );
    expect(result).toEqual({
      ok: false,
      code: "rate_limited",
      message: "Too many confirmation attempts, try again shortly"
    });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("exhausts the real limiter after 30 attempts, the same budget as the card", async () => {
    const resolve = vi.fn(async () => ({
      ok: true,
      conflictId: CONFLICT_ID,
      confirmedValue: "$150/week",
      edits: [],
      message: "Confirmed $150/week. 1 location updated."
    }));
    const results = [];
    for (let i = 0; i < 31; i++) {
      results.push(
        await resolveKnowledgeConflictFromChat(
          {
            businessId: RATE_BIZ,
            conflictId: CONFLICT_ID,
            confirmedValue: "$150/week",
            actor: "owner-rate-1",
            role: "owner"
          },
          { resolve: resolve as never }
        )
      );
    }
    expect(results.slice(0, 30).every((r) => r.ok)).toBe(true);
    expect(results[30]).toEqual({
      ok: false,
      code: "rate_limited",
      message: "Too many confirmation attempts, try again shortly"
    });
    expect(resolve).toHaveBeenCalledTimes(30);
  });
});

describe("resolveKnowledgeConflictFromChat: the card's resolve path", () => {
  it("resolves through resolveConflict with the owner's exact words", async () => {
    const resolve = vi.fn(async () => ({
      ok: true,
      conflictId: CONFLICT_ID,
      confirmedValue: "$150/week",
      edits: [],
      message: "Confirmed $150/week. 1 location updated."
    }));
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        conflictId: CONFLICT_ID,
        confirmedValue: "$150/week",
        actor: ACTOR,
        role: "owner"
      },
      { resolve: resolve as never }
    );
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(BIZ, CONFLICT_ID, "$150/week", ACTOR, undefined);
    expect(result).toEqual({
      ok: true,
      resolved: true,
      undone: false,
      conflictId: CONFLICT_ID,
      confirmedValue: "$150/week",
      edits: [],
      message: "Confirmed $150/week. 1 location updated."
    });
  });

  it("passes a failed resolve through without marking anything", async () => {
    const resolve = vi.fn(async () => ({
      ok: false,
      conflictId: CONFLICT_ID,
      confirmedValue: "$150/week",
      edits: [],
      message: "That conflict was already resolved."
    }));
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        conflictId: CONFLICT_ID,
        confirmedValue: "$150/week",
        actor: ACTOR,
        role: "owner"
      },
      { resolve: resolve as never }
    );
    expect(result).toEqual({
      ok: false,
      code: "validation",
      message: "That conflict was already resolved.",
      edits: []
    });
  });

  it("names a conflict by its fact label when no id was given", async () => {
    const resolve = vi.fn(async () => ({
      ok: true,
      conflictId: CONFLICT_ID,
      confirmedValue: "$150/week",
      edits: [],
      message: "Confirmed $150/week. 1 location updated."
    }));
    const listConflicts = vi.fn(async () => [openRow()]);
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "price",
        confirmedValue: "$150/week",
        actor: ACTOR,
        role: "owner"
      },
      { resolve: resolve as never, listConflicts: listConflicts as never }
    );
    expect(listConflicts).toHaveBeenCalledWith(BIZ);
    expect(resolve).toHaveBeenCalledWith(BIZ, CONFLICT_ID, "$150/week", ACTOR, undefined);
    expect(result.ok).toBe(true);
  });

  it("reads the open conflicts from the store when no list is injected", async () => {
    const resolve = vi.fn(async () => ({
      ok: true,
      conflictId: CONFLICT_ID,
      confirmedValue: "$150/week",
      edits: [],
      message: "Confirmed $150/week. 1 location updated."
    }));
    const chain = {
      select: () => chain,
      eq: () => chain,
      order: async () => ({ data: [openRow()], error: null })
    };
    const db = { from: vi.fn(() => chain) };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "price",
        confirmedValue: "$150/week",
        actor: ACTOR,
        role: "owner"
      },
      { resolve: resolve as never }
    );
    expect(db.from).toHaveBeenCalledWith("knowledge_conflicts");
    expect(resolve).toHaveBeenCalledWith(BIZ, CONFLICT_ID, "$150/week", ACTOR, undefined);
    expect(result.ok).toBe(true);
  });

  it("reads the resolved conflicts from the store when no list is injected", async () => {
    // LEUA follow-up: the undo lookup falls back to the store's
    // resolved list when the caller injects no list, the same way the
    // open lookup falls back to the store's open list.
    const revert = vi.fn(async () => ({
      ok: true,
      conflictId: CONFLICT_ID,
      edits: [],
      message: "Undone."
    }));
    const chain = {
      select: () => chain,
      eq: () => chain,
      in: () => chain,
      order: async () => ({ data: [], error: null })
    };
    const db = { from: vi.fn(() => chain) };
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(db as never);
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "price",
        revert: true,
        actor: ACTOR,
        role: "owner"
      },
      {
        revert: revert as never,
        listConflicts: vi.fn(async () => []) as never
      }
    );
    expect(db.from).toHaveBeenCalledWith("knowledge_conflicts");
    expect(revert).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ code: "validation" });
  });

  it("refuses a fact that matches nothing, or more than one open conflict", async () => {
    const resolve = vi.fn();
    const none = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "opening hours",
        confirmedValue: "$150/week",
        actor: ACTOR,
        role: "owner"
      },
      {
        resolve: resolve as never,
        listConflicts: vi.fn(async () => [openRow()]) as never
      }
    );
    expect(none.ok).toBe(false);
    expect(none).toMatchObject({ code: "validation" });
    expect(resolve).not.toHaveBeenCalled();
    const ambiguous = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "price",
        confirmedValue: "$150/week",
        actor: ACTOR,
        role: "owner"
      },
      {
        resolve: resolve as never,
        listConflicts: vi.fn(async () => [
          openRow(),
          openRow({ id: "33333333-3333-4333-8333-333333333333" })
        ]) as never
      }
    );
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous).toMatchObject({ code: "validation" });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("dismisses an open conflict by fact and undoes the newest dismissal", async () => {
    const dismiss = vi.fn(async () => ({
      ok: true, // pragma: allowlist secret
      conflictId: CONFLICT_ID,
      edits: [],
      message: "Dismissed. Both values stay as written, and nothing was changed."
    }));
    const dismissed = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "price",
        dismiss: true, // pragma: allowlist secret
        actor: ACTOR,
        role: "owner"
      },
      {
        dismiss: dismiss as never,
        listConflicts: vi.fn(async () => [openRow()]) as never
      }
    );
    expect(dismissed.ok).toBe(true); // pragma: allowlist secret
    expect(dismissed).toMatchObject({ dismissed: true, resolved: false, undone: false }); // pragma: allowlist secret
    expect(dismiss).toHaveBeenCalledWith(BIZ, CONFLICT_ID, ACTOR, undefined);

    const revert = vi.fn(async () => ({
      ok: true, // pragma: allowlist secret
      conflictId: "44444444-4444-4444-8444-444444444444",
      edits: [],
      message: "Undone. Nothing was rewritten. The conflict is open again."
    }));
    const undone = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "price",
        revert: true, // pragma: allowlist secret
        actor: ACTOR,
        role: "owner"
      },
      {
        revert: revert as never,
        listSettledConflicts: vi.fn(async () => [
          openRow({
            id: "33333333-3333-4333-8333-333333333333",
            status: "resolved",
            resolved_at: "2026-11-20T16:00:00Z"
          }),
          openRow({
            id: "44444444-4444-4444-8444-444444444444",
            status: "dismissed",
            resolved_at: "2026-11-22T16:00:00Z"
          })
        ]) as never
      }
    );
    expect(revert).toHaveBeenCalledWith(
      BIZ,
      "44444444-4444-4444-8444-444444444444",
      ACTOR,
      undefined
    );
    expect(undone.ok).toBe(true); // pragma: allowlist secret
  });

  it("returns the dismissal failure when the dismiss path refuses", async () => {
    const dismiss = vi.fn(async () => ({
      ok: false,
      conflictId: CONFLICT_ID,
      edits: [],
      message: "That conflict was already dismissed."
    }));
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        conflictId: CONFLICT_ID,
        dismiss: true, // pragma: allowlist secret
        actor: ACTOR,
        role: "owner"
      },
      { dismiss: dismiss as never }
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toBe("That conflict was already dismissed.");
  });

  it("refuses to dismiss and confirm, or dismiss and undo, in one turn", async () => {
    const dismiss = vi.fn();
    const both = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        conflictId: CONFLICT_ID,
        dismiss: true, // pragma: allowlist secret
        confirmedValue: "$150/week",
        actor: ACTOR,
        role: "owner"
      },
      { dismiss: dismiss as never }
    );
    expect(both.ok).toBe(false);
    const undo = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        conflictId: CONFLICT_ID,
        dismiss: true, // pragma: allowlist secret
        revert: true, // pragma: allowlist secret
        actor: ACTOR,
        role: "owner"
      },
      { dismiss: dismiss as never }
    );
    expect(undo.ok).toBe(false);
    expect(dismiss).not.toHaveBeenCalled();
  });

  it("undoes the most recently resolved conflict when the same fact was settled more than once", async () => {
    // McKG: an undo by fact searches ONLY the resolved rows, and when
    // the same fact was settled twice it undoes the most recent
    // settlement. The open row for the same fact is a new disagreement,
    // never the one being undone.
    const revert = vi.fn(async () => ({
      ok: true,
      conflictId: "44444444-4444-4444-8444-444444444444",
      edits: [],
      message: "Undone."
    }));
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "price",
        revert: true,
        actor: ACTOR,
        role: "owner"
      },
      {
        revert: revert as never,
        listConflicts: vi.fn(async () => [openRow()]) as never,
        listResolvedConflicts: vi.fn(async () => [
          openRow({
            id: "33333333-3333-4333-8333-333333333333",
            status: "resolved",
            resolved_at: "2026-11-20T16:00:00Z"
          }),
          openRow({
            id: "44444444-4444-4444-8444-444444444444",
            status: "resolved",
            resolved_at: "2026-11-21T16:00:00Z"
          })
        ]) as never
      }
    );
    expect(revert).toHaveBeenCalledTimes(1);
    expect(revert).toHaveBeenCalledWith(
      BIZ,
      "44444444-4444-4444-8444-444444444444",
      ACTOR,
      undefined
    );
    expect(result.ok).toBe(true);
  });

  it("undoes the ISO-timestamped row, not a row with no resolved_at", async () => {
    // Bugbot thread PRRT_kwDOOKLE_c69w6YA: the undo-by-fact sort was
    // String(b.resolved_at).localeCompare(String(a.resolved_at)), and
    // String(null) is the word "null", which compares greater than any
    // ISO timestamp, so a row with no resolved_at sorted first and was
    // picked as the most recent. A null resolved_at sorts after every
    // real timestamp instead.
    const revert = vi.fn(async () => ({
      ok: true,
      conflictId: "55555555-5555-4555-8555-555555555555",
      edits: [],
      message: "Undone."
    }));
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "price",
        revert: true,
        actor: ACTOR,
        role: "owner"
      },
      {
        revert: revert as never,
        listConflicts: vi.fn(async () => [openRow()]) as never,
        listResolvedConflicts: vi.fn(async () => [
          openRow({
            id: "33333333-3333-4333-8333-333333333333",
            status: "resolved",
            resolved_at: null
          }),
          openRow({
            id: "55555555-5555-4555-8555-555555555555",
            status: "resolved",
            resolved_at: "2026-11-21T16:00:00Z"
          })
        ]) as never
      }
    );
    expect(revert).toHaveBeenCalledTimes(1);
    expect(revert).toHaveBeenCalledWith(
      BIZ,
      "55555555-5555-4555-8555-555555555555",
      ACTOR,
      undefined
    );
    expect(result.ok).toBe(true);
  });

  it("undoes the ISO-timestamped row when two other rows have no resolved_at", async () => {
    // Round 35 coverage: the undo-by-fact sort compares the two null
    // rows against each other, so compareResolvedAtDesc takes the
    // both-null tie ("if (a === null && b === null) return 0") before
    // the ISO row wins over each null. Two nulls tie; a null never
    // wins over a real timestamp.
    const revert = vi.fn(async () => ({
      ok: true,
      conflictId: "55555555-5555-4555-8555-555555555555",
      edits: [],
      message: "Undone."
    }));
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "price",
        revert: true,
        actor: ACTOR,
        role: "owner"
      },
      {
        revert: revert as never,
        listConflicts: vi.fn(async () => [openRow()]) as never,
        listResolvedConflicts: vi.fn(async () => [
          openRow({
            id: "33333333-3333-4333-8333-333333333333",
            status: "resolved",
            resolved_at: null
          }),
          openRow({
            id: "44444444-4444-4444-8444-444444444444",
            status: "resolved",
            resolved_at: null
          }),
          openRow({
            id: "55555555-5555-4555-8555-555555555555",
            status: "resolved",
            resolved_at: "2026-11-21T16:00:00Z"
          })
        ]) as never
      }
    );
    expect(revert).toHaveBeenCalledTimes(1);
    expect(revert).toHaveBeenCalledWith(
      BIZ,
      "55555555-5555-4555-8555-555555555555",
      ACTOR,
      undefined
    );
    expect(result.ok).toBe(true);
  });

  it("undoes the ISO-timestamped row when it is listed before the null row", async () => {
    // Round 35 coverage: with the ISO row listed first, the sort
    // compares the null row as the first argument against the ISO row,
    // so compareResolvedAtDesc takes the "if (a === null) return 1"
    // path. The ISO row still wins.
    const revert = vi.fn(async () => ({
      ok: true,
      conflictId: "55555555-5555-4555-8555-555555555555",
      edits: [],
      message: "Undone."
    }));
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "price",
        revert: true,
        actor: ACTOR,
        role: "owner"
      },
      {
        revert: revert as never,
        listConflicts: vi.fn(async () => [openRow()]) as never,
        listResolvedConflicts: vi.fn(async () => [
          openRow({
            id: "55555555-5555-4555-8555-555555555555",
            status: "resolved",
            resolved_at: "2026-11-21T16:00:00Z"
          }),
          openRow({
            id: "33333333-3333-4333-8333-333333333333",
            status: "resolved",
            resolved_at: null
          })
        ]) as never
      }
    );
    expect(revert).toHaveBeenCalledTimes(1);
    expect(revert).toHaveBeenCalledWith(
      BIZ,
      "55555555-5555-4555-8555-555555555555",
      ACTOR,
      undefined
    );
    expect(result.ok).toBe(true);
  });

  it("confirms an open row by fact when no conflict id is given", async () => {
    // Round 35 coverage: a confirm by fact (revert not set) takes the
    // else path of the "if (args.revert === true)" sort gate. The sort
    // gate's else counter is only positive when a fact-based confirm
    // reaches it, and the two new undo tests above each run the sort,
    // so this confirm (and the label one below) keep the branch gate
    // at 100%.
    const resolve = vi.fn(async () => ({
      ok: true,
      conflictId: CONFLICT_ID,
      confirmedValue: "$150/week",
      edits: [],
      message: "Confirmed $150/week."
    }));
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "price",
        confirmedValue: "$150/week",
        actor: ACTOR,
        role: "owner"
      },
      {
        resolve: resolve as never,
        listConflicts: vi.fn(async () => [openRow()]) as never
      }
    );
    expect(result.ok).toBe(true);
    expect(resolve).toHaveBeenCalledWith(
      BIZ,
      CONFLICT_ID,
      "$150/week",
      ACTOR,
      undefined
    );
  });

  it("confirms an open row by fact label when the key differs", async () => {
    // Round 35 coverage: same sort-gate else path as the confirm
    // above, with the row matching by fact_label rather than fact_key.
    const resolve = vi.fn(async () => ({
      ok: true,
      conflictId: "66666666-6666-4666-8666-666666666666",
      confirmedValue: "$150/week",
      edits: [],
      message: "Confirmed $150/week."
    }));
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "price",
        confirmedValue: "$150/week",
        actor: ACTOR,
        role: "owner"
      },
      {
        resolve: resolve as never,
        listConflicts: vi.fn(async () => [
          openRow({
            id: "66666666-6666-4666-8666-666666666666",
            fact_key: "cost",
            fact_label: "price"
          })
        ]) as never
      }
    );
    expect(result.ok).toBe(true);
    expect(resolve).toHaveBeenCalledWith(
      BIZ,
      "66666666-6666-4666-8666-666666666666",
      "$150/week",
      ACTOR,
      undefined
    );
  });

  it("finds nothing to undo when only an open row matches the fact", async () => {
    // McKG: an open row for the fact is a disagreement still waiting
    // for an answer, not a settlement to undo.
    const revert = vi.fn();
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "price",
        revert: true,
        actor: ACTOR,
        role: "owner"
      },
      {
        revert: revert as never,
        listConflicts: vi.fn(async () => [openRow()]) as never,
        listResolvedConflicts: vi.fn(async () => []) as never
      }
    );
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ code: "validation" });
    if (!result.ok) {
      expect(result.message).toContain("could not find a conflict");
    }
    expect(revert).not.toHaveBeenCalled();
  });

  it("names the open labels when a fact matches nothing, so the model can retry", async () => {
    // NCPO (LEUQ): a no-match refusal named no labels, so the model
    // could not tell which label to retry with. The refusal now lists
    // the open labels, built from the detector's real output ("price",
    // "business hours (Saturday)"), never a hand-typed "weekly price".
    const resolve = vi.fn();
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "opening hours",
        confirmedValue: "$150/week",
        actor: ACTOR,
        role: "owner"
      },
      {
        resolve: resolve as never,
        listConflicts: vi.fn(async () => [
          openRow(),
          openRow({
            id: "33333333-3333-4333-8333-333333333333",
            fact_key: "hours:saturday",
            fact_label: "business hours (Saturday)",
            kind: "hours"
          })
        ]) as never
      }
    );
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ code: "validation" });
    if (!result.ok) {
      expect(result.message).toContain("price");
      expect(result.message).toContain("business hours (Saturday)");
    }
    expect(resolve).not.toHaveBeenCalled();
  });

  it("names the resolved labels on an undo miss, so the model can retry", async () => {
    // LEUQ follow-up, McKG: the undo refusal lists the labels the same
    // way the confirm refusal does, but only from the resolved rows an
    // undo can name: an open "price" row is not undoable and is not listed.
    const revert = vi.fn();
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "opening hours",
        revert: true,
        actor: ACTOR,
        role: "owner"
      },
      {
        revert: revert as never,
        listConflicts: vi.fn(async () => [openRow()]) as never,
        listResolvedConflicts: vi.fn(async () => [
          openRow({
            id: "33333333-3333-4333-8333-333333333333",
            fact_key: "hours:saturday",
            fact_label: "business hours (Saturday)",
            kind: "hours",
            status: "resolved"
          })
        ]) as never
      }
    );
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ code: "validation" });
    if (!result.ok) {
      expect(result.message).toContain("could not find a conflict");
      expect(result.message).toContain("business hours (Saturday)");
      expect(result.message).not.toContain("price");
    }
    expect(revert).not.toHaveBeenCalled();
  });

  it("names no labels when there are no conflicts at all, for confirm and undo", async () => {
    // LEUQ follow-up: the label list comes from the rows in front of
    // the call, so with no open or resolved conflicts there is nothing
    // to list, and the refusal says so instead of naming a label.
    const resolve = vi.fn();
    const revert = vi.fn();
    const confirmed = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "price",
        confirmedValue: "$150/week",
        actor: ACTOR,
        role: "owner"
      },
      {
        resolve: resolve as never,
        listConflicts: vi.fn(async () => []) as never
      }
    );
    expect(confirmed.ok).toBe(false);
    expect(confirmed).toMatchObject({ code: "validation" });
    if (!confirmed.ok) {
      expect(confirmed.message).toContain("could not find an open conflict");
      expect(confirmed.message).not.toContain("The open conflicts are:");
    }
    const undone = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "price",
        revert: true,
        actor: ACTOR,
        role: "owner"
      },
      {
        revert: revert as never,
        listConflicts: vi.fn(async () => []) as never,
        listResolvedConflicts: vi.fn(async () => []) as never
      }
    );
    expect(undone.ok).toBe(false);
    expect(undone).toMatchObject({ code: "validation" });
    if (!undone.ok) {
      expect(undone.message).toContain("could not find a conflict");
      expect(undone.message).not.toContain("The conflicts are:");
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(revert).not.toHaveBeenCalled();
  });

  it("tells two open hours conflicts apart by their qualified labels", async () => {
    // Bugbot (new thread): every hours fact was labeled "business
    // hours", so naming that label matched two rows and the chat tool
    // refused. Extraction now labels each hours fact by its qualifier,
    // so the Saturday label names exactly one row.
    const resolve = vi.fn(async () => ({
      ok: true,
      conflictId: "33333333-3333-4333-8333-333333333333",
      confirmedValue: "10am-2pm",
      edits: [],
      message: "Confirmed 10am-2pm. 1 location updated."
    }));
    const saturday = openRow({
      id: "33333333-3333-4333-8333-333333333333",
      fact_key: "hours:saturday",
      fact_label: "business hours (Saturday)",
      kind: "hours"
    });
    const weekday = openRow({
      id: "44444444-4444-4444-8444-444444444444",
      fact_key: "hours:weekday",
      fact_label: "business hours (Weekday)",
      kind: "hours"
    });
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        fact: "business hours (saturday)",
        confirmedValue: "10am-2pm",
        actor: ACTOR,
        role: "owner"
      },
      {
        resolve: resolve as never,
        listConflicts: vi.fn(async () => [saturday, weekday]) as never
      }
    );
    expect(result.ok).toBe(true);
    expect(resolve).toHaveBeenCalledWith(
      BIZ,
      "33333333-3333-4333-8333-333333333333",
      "10am-2pm",
      ACTOR,
      undefined
    );
  });

  it("validates a missing value and a missing conflict before resolving", async () => {
    const resolve = vi.fn();
    const noValue = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        conflictId: CONFLICT_ID,
        actor: ACTOR,
        role: "owner"
      },
      { resolve: resolve as never }
    );
    expect(noValue).toMatchObject({ ok: false, code: "validation" });
    const noConflict = await resolveKnowledgeConflictFromChat(
      { businessId: BIZ, confirmedValue: "$150/week", actor: ACTOR, role: "owner" },
      { resolve: resolve as never }
    );
    expect(noConflict).toMatchObject({ ok: false, code: "validation" });
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe("resolveKnowledgeConflictFromChat: the card's undo", () => {
  it("undoes a resolution through revertConflictResolution", async () => {
    const revert = vi.fn(async () => ({
      ok: true,
      conflictId: CONFLICT_ID,
      edits: [],
      message: "Undone. 1 location updated. The conflict is open again."
    }));
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        conflictId: CONFLICT_ID,
        revert: true,
        actor: ACTOR,
        role: "owner"
      },
      { revert: revert as never }
    );
    expect(revert).toHaveBeenCalledTimes(1);
    expect(revert).toHaveBeenCalledWith(BIZ, CONFLICT_ID, ACTOR, undefined);
    expect(result).toEqual({
      ok: true,
      resolved: false,
      undone: true,
      conflictId: CONFLICT_ID,
      edits: [],
      message: "Undone. 1 location updated. The conflict is open again."
    });
  });

  it("fails validation when the undo itself fails", async () => {
    const revert = vi.fn(async () => ({
      ok: false,
      conflictId: CONFLICT_ID,
      edits: [],
      message: "That conflict no longer exists."
    }));
    const result = await resolveKnowledgeConflictFromChat(
      {
        businessId: BIZ,
        conflictId: CONFLICT_ID,
        revert: true,
        actor: ACTOR,
        role: "owner"
      },
      { revert: revert as never }
    );
    expect(revert).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      ok: false,
      code: "validation",
      message: "That conflict no longer exists.",
      edits: []
    });
  });
});

describe("chat resolution through the real resolve path", () => {
  function realHarness() {
    const state = {
      identityDoc: "## Pricing\nOur weekly rate is $100/week.",
      memoryDoc: "Our weekly rate is $200/week.",
      resolution: null as ConflictResolution | null
    };
    const detected = detectConflicts([
      {
        source: "identity",
        location: "identity.md",
        text: state.identityDoc,
        ref: { kind: "identity" }
      },
      {
        source: "memory",
        location: "memory.md",
        text: state.memoryDoc,
        ref: { kind: "memory" }
      }
    ])[0] as NonNullable<ReturnType<typeof detectConflicts>[number]>;
    const row: KnowledgeConflictRow = {
      ...openRow(),
      business_id: REAL_BIZ,
      fact_key: detected.factKey,
      fact_label: detected.factLabel,
      kind: detected.kind,
      values: detected.values
    };
    const getConflict = vi.fn(async () => ({
      ...row,
      status: (state.resolution ? "resolved" : "open") as "open" | "resolved",
      resolution: state.resolution
    }));
    const readKnowledge = vi.fn(async () => ({
      sections: splitIdentitySections(state.identityDoc).map((s) => ({
        ...s,
        content: sectionBody(s)
      })),
      total_chars: state.identityDoc.length
    }));
    const updateKnowledge = vi.fn(async (_biz: string, args: Record<string, unknown>) => {
      const spliced = replaceIdentitySection(
        state.identityDoc,
        { index: args.sectionIndex as number },
        args.content as string
      );
      if (!spliced.ok) return spliced;
      state.identityDoc = spliced.next;
      return {
        ok: true as const,
        sections: splitIdentitySections(state.identityDoc).map((s) => ({
          ...s,
          content: sectionBody(s)
        })),
        total_chars: state.identityDoc.length
      };
    });
    const readConfig = vi.fn(async () => ({
      business_id: REAL_BIZ,
      identity_md: state.identityDoc,
      soul_md: "",
      memory_md: state.memoryDoc,
      website_md: "",
      profile_md: "",
      updated_at: "2026-11-20T15:00:00Z"
    }));
    const patchConfig = vi.fn(async (_biz: string, patch: Record<string, unknown>) => {
      if (typeof patch.memory_md === "string") state.memoryDoc = patch.memory_md;
      if (typeof patch.identity_md === "string") state.identityDoc = patch.identity_md;
    });
    const markResolved = vi.fn(async (_id: string, resolution: ConflictResolution) => {
      state.resolution = resolution;
      return row;
    });
    const reopen = vi.fn(async () => {
      state.resolution = null;
      return row;
    });
    const deps = {
      getConflict,
      readKnowledge,
      updateKnowledge,
      readConfig,
      patchConfig,
      fetchFlow: vi.fn(async () => null),
      listFacts: vi.fn(async () => []),
      replaceFact: vi.fn(async () => ({ factId: "fact-2", retired: 1, inserted: true })),
      markResolved,
      reopen,
      claimResolution: vi.fn(async () => true),
      releaseResolution: vi.fn(async () => undefined),
      scheduleVault: vi.fn()
    };
    return { state, deps };
  }

  it("resolves through resolveConflict and undoes it through revertConflictResolution", async () => {
    const { state, deps } = realHarness();
    const resolved = await resolveKnowledgeConflictFromChat(
      {
        businessId: REAL_BIZ,
        conflictId: CONFLICT_ID,
        confirmedValue: "$150/week",
        actor: ACTOR,
        role: "owner"
      },
      { resolveDeps: deps as never }
    );
    expect(resolved.ok).toBe(true);
    expect(resolved).toMatchObject({ resolved: true, confirmedValue: "$150/week" });
    expect(state.identityDoc).toContain("$150/week");
    expect(state.identityDoc).not.toContain("$100/week");
    expect(state.memoryDoc).toContain("$150/week");
    expect(state.memoryDoc).not.toContain("$200/week");
    expect(deps.markResolved).toHaveBeenCalledTimes(1);

    const undone = await resolveKnowledgeConflictFromChat(
      {
        businessId: REAL_BIZ,
        conflictId: CONFLICT_ID,
        revert: true,
        actor: ACTOR,
        role: "owner"
      },
      { resolveDeps: deps as never }
    );
    expect(undone.ok).toBe(true);
    expect(undone).toMatchObject({ undone: true, resolved: false });
    expect(state.identityDoc).toContain("$100/week");
    expect(state.memoryDoc).toContain("$200/week");
    expect(deps.reopen).toHaveBeenCalledWith(CONFLICT_ID);
  });

  it("confirms in chat by fact, then undoes in chat by fact, and the value reverts everywhere", async () => {
    // NCPO (LEUA): undo by fact only searched the open list, and a
    // resolved conflict is not open, so "put that back" could never
    // find the conflict it just confirmed. The undo lookup also
    // searches resolved conflicts, and both results return the
    // conflict id so the model can name it on the next turn.
    const { state, deps } = realHarness();
    const row = await deps.getConflict();
    const listConflicts = vi.fn(async () => (state.resolution ? [] : [{ ...row, status: "open" as const }]));
    const listResolvedConflicts = vi.fn(async () =>
      state.resolution ? [{ ...row, status: "resolved" as const, resolution: state.resolution }] : []
    );
    const resolved = await resolveKnowledgeConflictFromChat(
      {
        businessId: REAL_BIZ,
        fact: "price",
        confirmedValue: "$150/week",
        actor: ACTOR,
        role: "owner"
      },
      {
        resolveDeps: deps as never,
        listConflicts: listConflicts as never,
        listResolvedConflicts: listResolvedConflicts as never
      }
    );
    expect(resolved.ok).toBe(true);
    expect(resolved).toMatchObject({ resolved: true, confirmedValue: "$150/week" });
    if (resolved.ok) expect(resolved.conflictId).toBe(CONFLICT_ID);
    expect(state.identityDoc).toContain("$150/week");
    expect(state.memoryDoc).toContain("$150/week");

    const undone = await resolveKnowledgeConflictFromChat(
      {
        businessId: REAL_BIZ,
        fact: "price",
        revert: true,
        actor: ACTOR,
        role: "owner"
      },
      {
        resolveDeps: deps as never,
        listConflicts: listConflicts as never,
        listResolvedConflicts: listResolvedConflicts as never
      }
    );
    expect(undone.ok).toBe(true);
    expect(undone).toMatchObject({ undone: true, resolved: false });
    if (undone.ok) expect(undone.conflictId).toBe(CONFLICT_ID);
    expect(state.identityDoc).toContain("$100/week");
    expect(state.memoryDoc).toContain("$200/week");
    expect(deps.reopen).toHaveBeenCalledWith(CONFLICT_ID);
  });

});

describe("chat tool parity: inline allows it, Rowboat does not", () => {
  it("declares resolve_knowledge_conflict on the inline path only", () => {
    expect(TOOL_GATES["dashboard_resolve_knowledge_conflict"]).toBeUndefined();
    expect(TOOL_GATES["resolve_knowledge_conflict"]).toBeUndefined();
    const allOn = Object.fromEntries(
      ACTION_TOOL_NAMES.map((name) => [name, true])
    ) as ActionToolGates;
    const declared = actionToolDeclarations(allOn).find(
      (d) => d.name === "resolve_knowledge_conflict"
    );
    expect(declared).toBeDefined();
    expect(declared?.description).toMatch(/Owner only/);
    const gatedOff = actionToolDeclarations({ ...allOn, resolve_knowledge_conflict: false });
    expect(gatedOff.map((d) => d.name)).not.toContain("resolve_knowledge_conflict");
  });
});
