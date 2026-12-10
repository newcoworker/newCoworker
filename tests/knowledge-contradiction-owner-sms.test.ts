/**
 * Owner SMS replies to a knowledge-conflict alert.
 *
 * The hold-off flag stays off in production, so customer prompts still
 * get no conflict note. Owner chat and owner SMS get the full values.
 * A last-four or masked phone reply resolves to the stored number, and
 * a fragment that does not uniquely match is refused before any write.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import { buildBusinessContextBlock } from "@/lib/dashboard-chat/context-blocks";
import { formatHoldOffNote } from "@/lib/knowledge-contradictions/holdoff";
import { formatOwnerOpenConflictsNote } from "@/lib/knowledge-contradictions/owner-brief";
import { canonicalizePhoneConfirmation } from "@/lib/knowledge-contradictions/phone-confirm";
import { resolveConflict } from "@/lib/knowledge-contradictions/resolve";
import type { KnowledgeConflictRow } from "@/lib/knowledge-contradictions/store";
import { buildAgentInstructions } from "@/lib/vps/sync-vault";

const BIZ = "11111111-1111-4111-8111-111111111111";
const KEPT = "(480) 555-8192";
const OTHER = "(602) 555-0100";
const HOLDOFF = process.env.KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED;

afterAll(() => {
  if (HOLDOFF === undefined) delete process.env.KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED;
  else process.env.KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED = HOLDOFF;
});

function phoneRow(overrides: Partial<KnowledgeConflictRow> = {}): KnowledgeConflictRow {
  return {
    id: "conflict-phone",
    business_id: BIZ,
    fact_key: "phone",
    fact_label: "phone number",
    kind: "phone",
    status: "open",
    detected_at: "2026-12-01T00:00:00Z",
    resolved_at: null,
    resolved_by: null,
    resolution: null,
    alerted_at: "2026-12-01T00:00:00Z",
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    values: [
      {
        displayValue: KEPT,
        displayValues: [KEPT],
        normalized: "4805558192",
        locations: [
          {
            source: "identity",
            location: "identity.md",
            excerpt: KEPT,
            subject: "self",
            ref: { kind: "identity" }
          }
        ]
      },
      {
        displayValue: OTHER,
        displayValues: [OTHER],
        normalized: "6025550100",
        locations: [
          {
            source: "memory",
            location: "memory.md",
            excerpt: OTHER,
            subject: "self",
            ref: { kind: "memory" }
          }
        ]
      }
    ],
    ...overrides
  };
}

describe("owner conflict brief", () => {
  it("names the id, the fact, and both full phone numbers", () => {
    const note = formatOwnerOpenConflictsNote([
      phoneRow(),
      phoneRow({
        id: "conflict-price",
        fact_key: "price",
        fact_label: "price",
        kind: "price",
        values: [
          {
            displayValue: "$100/week",
            displayValues: ["$100 a week", "$100/week"],
            normalized: 100,
            locations: [
              {
                source: "identity",
                location: "identity.md",
                excerpt: "$100/week",
                ref: { kind: "identity" }
              }
            ]
          }
        ]
      })
    ]);
    expect(note).toContain("id conflict-phone");
    expect(note).toContain("phone number");
    expect(note).toContain(KEPT);
    expect(note).toContain(OTHER);
    expect(note).toContain("side 1:");
    expect(note).toContain("side 2:");
    expect(note).toContain("$100/week");
    expect(note).not.toContain("$100 a week");
    expect(note).toContain("resolve_knowledge_conflict");
    expect(note).toContain("both are right");
  });

  it("prefers the longer phone spelling and skips settled or empty rows", () => {
    const note = formatOwnerOpenConflictsNote([
      phoneRow({
        values: [
          {
            displayValue: "8192",
            displayValues: ["8192", KEPT],
            normalized: "4805558192",
            locations: [
              {
                source: "identity",
                location: "identity.md",
                excerpt: KEPT,
                ref: { kind: "identity" }
              }
            ]
          }
        ]
      }),
      phoneRow({ id: "gone", status: "dismissed" }),
      phoneRow({ id: "empty", values: [] }),
      phoneRow({ id: "resolved", status: "resolved" })
    ]);
    expect(note).toContain(KEPT);
    expect(note).not.toContain("side 1: 8192");
    expect(note).not.toContain("id gone");
    expect(note).not.toContain("id empty");
    expect(formatOwnerOpenConflictsNote([])).toBeNull();
    expect(formatOwnerOpenConflictsNote([phoneRow({ status: "dismissed" })])).toBeNull();
  });

  it("puts the unmasked conflicts on the owner block while the hold-off flag is off", async () => {
    delete process.env.KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED;
    const row = phoneRow();
    expect(formatHoldOffNote([row])).toBeNull();
    const owner = await buildBusinessContextBlock(
      BIZ,
      {
        fetchConfig: vi.fn(async () => ({
          identity_md: `Call ${KEPT} today.`,
          memory_md: `Old line ${OTHER}.`
        })) as never,
        fetchConflicts: vi.fn(async () => [row]) as never
      },
      { includeOwnerConflictBrief: true } // pragma: allowlist secret
    );
    expect(owner).toContain("OPEN KNOWLEDGE CONFLICTS");
    expect(owner).toContain("id conflict-phone");
    expect(owner).toContain(KEPT);
    expect(owner).toContain(OTHER);
    expect(owner).toContain("quote from it freely");

    const email = await buildBusinessContextBlock(BIZ, {
      fetchConfig: vi.fn(async () => ({ identity_md: "We paint houses.", memory_md: "" })) as never,
      fetchConflicts: vi.fn(async () => [row]) as never
    });
    expect(email).not.toContain("OPEN KNOWLEDGE CONFLICTS");
    expect(email).not.toContain(KEPT);
    expect(email).not.toContain("8192");

    const customer = buildAgentInstructions(
      {
        identity_md: "We paint houses.",
        memory_md: "",
        soul_md: "",
        website_md: "",
        profile_md: ""
      },
      "",
      [row]
    );
    expect(customer).not.toContain("OPEN KNOWLEDGE CONFLICTS");
    expect(customer).not.toContain(KEPT);
    expect(customer).not.toContain(OTHER);
  });

  it("still shows the full values when the hold-off flag is on", async () => {
    process.env.KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED = "1";
    const row = phoneRow();
    const block = await buildBusinessContextBlock(
      BIZ,
      {
        fetchConfig: vi.fn(async () => ({
          identity_md: `Call ${KEPT} today.`,
          memory_md: `Old line ${OTHER}.`
        })) as never,
        fetchConflicts: vi.fn(async () => [row]) as never
      },
      { includeOwnerConflictBrief: true } // pragma: allowlist secret
    );
    expect(block).toContain("Do not quote the business's phone number");
    expect(block).toContain("OPEN KNOWLEDGE CONFLICTS");
    expect(block).toContain(KEPT);
    expect(block).toContain("[unconfirmed]");
    const onlyBrief = await buildBusinessContextBlock(
      BIZ,
      {
        fetchConfig: vi.fn(async () => ({ identity_md: "", memory_md: "" })) as never,
        fetchConflicts: vi.fn(async () => [row]) as never
      },
      { includeOwnerConflictBrief: true } // pragma: allowlist secret
    );
    expect(onlyBrief).toContain("id conflict-phone");
  });

  it("leaves the brief out when the conflicts read fails", async () => {
    delete process.env.KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED;
    const block = await buildBusinessContextBlock(
      BIZ,
      {
        fetchConfig: vi.fn(async () => ({ identity_md: "We paint houses.", memory_md: "" })) as never,
        fetchConflicts: vi.fn(async () => {
          throw new Error("conflicts down");
        }) as never
      },
      { includeOwnerConflictBrief: true } // pragma: allowlist secret
    );
    expect(block).toContain("We paint houses.");
    expect(block).not.toContain("OPEN KNOWLEDGE CONFLICTS");
  });

  it("is wired into dashboard chat and owner SMS, and not the email coworker", () => {
    const dashboard = readFileSync("src/app/api/dashboard/chat/route.ts", "utf8");
    const owner = readFileSync("src/lib/owner-surfaces/context.ts", "utf8");
    const email = readFileSync("src/lib/email-coworker/turn.ts", "utf8");
    expect(dashboard).toContain("includeOwnerConflictBrief: true"); // pragma: allowlist secret
    expect(owner).toContain("includeOwnerConflictBrief: true"); // pragma: allowlist secret
    expect(email).not.toContain("includeOwnerConflictBrief");
  });
});

describe("canonicalizePhoneConfirmation", () => {
  const row = phoneRow();

  it("maps a last-four reply and a masked digest onto the one matching side", () => {
    expect(canonicalizePhoneConfirmation(row, "8192")).toEqual({ ok: true, value: KEPT }); // pragma: allowlist secret
    expect(canonicalizePhoneConfirmation(row, "***-***-8192")).toEqual({ ok: true, value: KEPT }); // pragma: allowlist secret
    expect(canonicalizePhoneConfirmation(row, "0100")).toEqual({ ok: true, value: OTHER }); // pragma: allowlist secret
    expect(canonicalizePhoneConfirmation(row, "+14805558192")).toEqual({ ok: true, value: KEPT }); // pragma: allowlist secret
  });

  it("keeps a full number that matches neither side, and a non-phone conflict", () => {
    expect(canonicalizePhoneConfirmation(row, "+15205550199")).toEqual({
      ok: true, // pragma: allowlist secret
      value: "+15205550199"
    });
    expect(canonicalizePhoneConfirmation(row, "+12345678")).toEqual({ ok: true, value: "+12345678" }); // pragma: allowlist secret
    expect(canonicalizePhoneConfirmation(phoneRow({ kind: "price" }), "8192")).toEqual({
      ok: true, // pragma: allowlist secret
      value: "8192"
    });
  });

  it("uses the normalized spelling when it is the only full form", () => {
    const normalized = phoneRow({
      values: [
        {
          displayValue: "8192",
          displayValues: [],
          normalized: "4805558192",
          locations: [
            {
              source: "identity",
              location: "identity.md",
              excerpt: "8192",
              ref: { kind: "identity" }
            }
          ]
        },
        phoneRow().values[1]
      ]
    });
    expect(canonicalizePhoneConfirmation(normalized, "8192")).toEqual({
      ok: true, // pragma: allowlist secret
      value: "4805558192"
    });
    const ignored = phoneRow({
      values: [
        {
          displayValue: KEPT,
          displayValues: [KEPT],
          normalized: "",
          locations: phoneRow().values[0].locations
        },
        {
          displayValue: OTHER,
          displayValues: [OTHER],
          normalized: 6025550100,
          locations: phoneRow().values[1].locations
        }
      ]
    });
    expect(canonicalizePhoneConfirmation(ignored, "8192")).toEqual({ ok: true, value: KEPT }); // pragma: allowlist secret
  });

  it("refuses a fragment that matches both sides, neither side, or no phone at all", () => {
    const ambiguous = phoneRow({
      values: [
        phoneRow().values[0],
        {
          ...phoneRow().values[1],
          displayValue: "(602) 555-8192",
          displayValues: ["(602) 555-8192"],
          normalized: "6025558192"
        }
      ]
    });
    for (const value of ["8192", "***-***-8192", "1", "12", "123", "keep the 8192 number", "yes", "****"]) {
      const refused = canonicalizePhoneConfirmation(ambiguous, value);
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.message).toContain("full number");
    }
    const neither = canonicalizePhoneConfirmation(row, "0000");
    expect(neither.ok).toBe(false);
    const notAPhone = canonicalizePhoneConfirmation(row, "123456789012");
    expect(notAPhone.ok).toBe(false);
    for (const both of [
      "(480) 555-8192 or (602) 555-0100",
      "4805558192 6025550100",
      "8192 602-555-0100",
      "0100 (480) 555-8192",
      "(480) 555-8192 0100",
      "1 (480) 555-8192 0100",
      "012 480 555 8192",
      "4805558192 0100",
      "not 8192, keep 6025550100",
      "1234567890123456"
    ]) {
      const refused = canonicalizePhoneConfirmation(row, both);
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.message).toContain("full number");
    }
    expect(canonicalizePhoneConfirmation(row, "(480) 555-8192")).toEqual({
      ok: true, // pragma: allowlist secret
      value: KEPT
    });
    expect(canonicalizePhoneConfirmation(row, "+1 (480) 555-8192")).toEqual({
      ok: true, // pragma: allowlist secret
      value: KEPT
    });
    const abroad = "+7 495 555 1234";
    const abroadRow = phoneRow({
      values: [
        {
          displayValue: abroad,
          displayValues: [abroad],
          normalized: "74955551234",
          locations: phoneRow().values[0].locations
        },
        phoneRow().values[1]
      ]
    });
    expect(canonicalizePhoneConfirmation(abroadRow, abroad)).toEqual({
      ok: true, // pragma: allowlist secret
      value: abroad
    });
    expect(canonicalizePhoneConfirmation(row, "99 480-555-8192").ok).toBe(false);
    expect(canonicalizePhoneConfirmation(row, "44 480-555-8192").ok).toBe(false);
    expect(canonicalizePhoneConfirmation(row, "+44 480-555-8192").ok).toBe(false);
    expect(canonicalizePhoneConfirmation(row, "+99 480-555-8192").ok).toBe(false);
    expect(canonicalizePhoneConfirmation(row, "480555819299").ok).toBe(false);
    expect(canonicalizePhoneConfirmation(abroadRow, "4955551234").ok).toBe(false);
    expect(canonicalizePhoneConfirmation(row, "555-8192")).toEqual({
      ok: true, // pragma: allowlist secret
      value: KEPT
    });
    const twins = phoneRow({
      values: [
        phoneRow().values[0],
        {
          ...phoneRow().values[0],
          displayValue: "480-555-8192",
          displayValues: ["480-555-8192"]
        }
      ]
    });
    expect(canonicalizePhoneConfirmation(twins, "4805558192")).toEqual({ ok: true, value: KEPT }); // pragma: allowlist secret
    expect(canonicalizePhoneConfirmation(twins, "+14805558192")).toEqual({ ok: true, value: KEPT }); // pragma: allowlist secret
    expect(canonicalizePhoneConfirmation(twins, "8192")).toEqual({ ok: true, value: KEPT }); // pragma: allowlist secret
    const noSides = canonicalizePhoneConfirmation(phoneRow({ values: [] }), "8192");
    expect(noSides).toEqual({ ok: true, value: "8192" }); // pragma: allowlist secret
  });
});

describe("resolveConflict phone fragments", () => {
  function depsFor(row: KnowledgeConflictRow, phone: string) {
    let stored = phone;
    const updateBusinessPhone = vi.fn(async (_id: string, next: string) => {
      stored = next;
    });
    const updateKnowledge = vi.fn();
    const claimResolution = vi.fn(async () => true); // pragma: allowlist secret
    const markResolved = vi.fn(async () => row);
    return {
      stored: () => stored,
      deps: {
        getConflict: vi.fn(async () => row),
        claimResolution,
        releaseResolution: vi.fn(async () => undefined),
        readBusinessPhone: vi.fn(async () => stored),
        updateBusinessPhone,
        updateKnowledge,
        markResolved,
        scheduleVault: vi.fn(async () => undefined)
      }
    };
  }

  it("writes the full stored number for 8192 and for the masked digest", async () => {
    for (const reply of ["8192", "***-***-8192"]) {
      const row = phoneRow({
        values: [
          {
            ...phoneRow().values[0],
            locations: [
              {
                source: "identity",
                location: "businesses.phone",
                excerpt: KEPT,
                subject: "self",
                ref: { kind: "business_phone" }
              }
            ]
          },
          {
            ...phoneRow().values[1],
            locations: [
              {
                source: "sms_outbound",
                location: "sent SMS",
                excerpt: `Call us at ${OTHER}.`,
                subject: "self",
                ref: { kind: "outbound", table: "sms_outbound_log", rowId: "sms-1" }
              }
            ]
          }
        ]
      });
      const harness = depsFor(row, OTHER);
      const result = await resolveConflict(BIZ, row.id, reply, "owner@example.com", harness.deps);
      expect(result.ok).toBe(true); // pragma: allowlist secret
      expect(result.confirmedValue).toBe(KEPT);
      expect(harness.stored()).toBe("+14805558192");
      expect(harness.deps.updateKnowledge).not.toHaveBeenCalled();
      expect(result.confirmedValue).not.toBe(reply);
    }
  });

  it("refuses an ambiguous or non-phone reply without writing", async () => {
    const ambiguous = phoneRow({
      values: [
        phoneRow().values[0],
        {
          ...phoneRow().values[1],
          displayValue: "(602) 555-8192",
          displayValues: ["(602) 555-8192"],
          normalized: "6025558192"
        }
      ]
    });
    for (const reply of ["8192", "the first one", "1"]) {
      const harness = depsFor(ambiguous, OTHER);
      const result = await resolveConflict(BIZ, ambiguous.id, reply, "owner@example.com", harness.deps);
      expect(result.ok).toBe(false);
      expect(result.message).toContain("full number");
      expect(harness.deps.claimResolution).not.toHaveBeenCalled();
      expect(harness.deps.updateBusinessPhone).not.toHaveBeenCalled();
      expect(harness.deps.updateKnowledge).not.toHaveBeenCalled();
      expect(harness.stored()).toBe(OTHER);
    }
  });

  it("does not overwrite the business line with a prefixed or shortened number", async () => {
    const kept = depsFor(phoneRow(), OTHER);
    const prefixed = await resolveConflict(
      BIZ,
      "conflict-phone",
      "+44 480-555-8192",
      "owner@example.com",
      kept.deps
    );
    expect(prefixed.ok).toBe(false);
    expect(kept.deps.updateBusinessPhone).not.toHaveBeenCalled();
    expect(kept.stored()).toBe(OTHER);

    const abroad = "+7 495 555 1234";
    const abroadRow = phoneRow({
      values: [
        {
          displayValue: abroad,
          displayValues: [abroad],
          normalized: "74955551234",
          locations: [
            {
              source: "identity",
              location: "businesses.phone",
              excerpt: abroad,
              subject: "self",
              ref: { kind: "business_phone" }
            }
          ]
        },
        phoneRow().values[1]
      ]
    });
    const tail = depsFor(abroadRow, OTHER);
    const shortened = await resolveConflict(
      BIZ,
      abroadRow.id,
      "4955551234",
      "owner@example.com",
      tail.deps
    );
    expect(shortened.ok).toBe(false);
    expect(tail.deps.updateBusinessPhone).not.toHaveBeenCalled();
    expect(tail.stored()).toBe(OTHER);
  });

  it("fails the business line when the stored number cannot be dialed", async () => {
    const intl = "85291230607";
    const row = phoneRow({
      values: [
        {
          displayValue: intl,
          displayValues: [intl],
          normalized: intl,
          locations: [
            {
              source: "identity",
              location: "businesses.phone",
              excerpt: intl,
              subject: "self",
              ref: { kind: "business_phone" }
            }
          ]
        },
        phoneRow().values[1]
      ]
    });
    const harness = depsFor(row, OTHER);
    const result = await resolveConflict(BIZ, row.id, intl, "owner@example.com", harness.deps);
    expect(result.ok).toBe(false);
    expect(result.edits.find((edit) => edit.ref.kind === "business_phone")?.status).toBe("failed");
    expect(harness.deps.updateBusinessPhone).not.toHaveBeenCalled();
    expect(harness.stored()).toBe(OTHER);
  });
});

describe("inbound digit wiring", () => {
  const webhook = readFileSync("supabase/functions/telnyx-sms-inbound/index.ts", "utf8");

  it("asks whether a knowledge-conflict text owns the digit before the lead-offer handler", () => {
    const preempt = webhook.indexOf("ownerKnowledgeConflictPreemptsDigit(");
    const digitIf = webhook.indexOf(
      "if (/^[1-9]$/.test(offerReplyBody) && !knowledgeConflictOwnsDigit)"
    );
    const claim = webhook.indexOf("const bareClaim = offerReplyBody === \"1\"", digitIf);
    expect(preempt).toBeGreaterThan(-1);
    expect(digitIf).toBeGreaterThan(preempt);
    expect(claim).toBeGreaterThan(digitIf);
  });

  it("recognizes the owner through ownerAlertNumbers, which includes the env fallback", () => {
    const gate = webhook.indexOf("The OWNER's own numbers get the same gate");
    expect(webhook.indexOf("ownerAlertNumbers(supabase, businessId)", gate)).toBeGreaterThan(gate);
    expect(webhook).toContain("TELNYX_OWNER_PHONE");
  });
});
