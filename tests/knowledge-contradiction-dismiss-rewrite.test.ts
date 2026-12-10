/**
 * Dismiss ("both are right") and the replacement-clause rewrite.
 *
 * A sentence that names both phones, one of them inside "(replacing
 * ...)" / "(formerly ...)" / "(was ...)" / "(previously ...)" / "replacing
 * ...", must become one clean sentence for whichever value the owner
 * picks. Dismiss records the choice and rewrites nothing.
 */
import { describe, expect, it, vi } from "vitest";
import type { AiFlowRow } from "@/lib/ai-flows/db";
import {
  replaceIdentitySection,
  sectionBody,
  splitIdentitySections
} from "@/lib/knowledge-tools/identity-sections";
import { extractFacts } from "@/lib/knowledge-contradictions/extract";
import {
  dismissConflict,
  resolveConflict,
  revertConflictResolution
} from "@/lib/knowledge-contradictions/resolve";
import type {
  ConflictResolution,
  KnowledgeConflictRow
} from "@/lib/knowledge-contradictions/store";
import type { MemoryFactRow } from "@/lib/memory/graph-db";

const BIZ = "biz-dismiss";
const ACTOR = "owner-1";
const FLOW_ID = "b8cf86d6-0000-4000-8000-000000000000";
const JAMES = "James's contact number is +852 9123 0607 (replacing +1 (480) 555-8192)";

function phonesIn(text: string) {
  return extractFacts({
    source: "memory",
    location: "memory.md",
    text,
    ref: { kind: "memory" }
  }).filter((fact) => fact.kind === "phone");
}

function row(partial: Partial<KnowledgeConflictRow>): KnowledgeConflictRow {
  return {
    id: "conflict-1",
    business_id: BIZ,
    fact_key: "phone",
    fact_label: "phone number",
    kind: "phone",
    values: [],
    status: "open",
    detected_at: "2026-11-20T15:00:00Z",
    resolved_at: null,
    resolved_by: null,
    resolution: null,
    alerted_at: null,
    created_at: "2026-11-20T15:00:00Z",
    updated_at: "2026-11-20T15:00:00Z",
    ...partial
  };
}

function memoryPhoneConflict(sentence: string): KnowledgeConflictRow {
  const phones = phonesIn(sentence);
  return row({
    values: phones.map((fact) => ({
      displayValue: fact.displayValue,
      displayValues: [fact.displayValue],
      normalized: fact.normalized,
      locations: [
        {
          source: "memory" as const,
          location: "memory.md",
          excerpt: fact.excerpt,
          ref: { kind: "memory" as const }
        }
      ]
    }))
  });
}

function harness(options: {
  conflict: KnowledgeConflictRow;
  identity?: string;
  memory?: string;
  flowBody?: string;
  facts?: Array<Record<string, unknown>>;
}) {
  const state = {
    identityDoc: options.identity ?? "",
    memoryDoc: options.memory ?? "",
    flowBody: options.flowBody ?? "",
    facts: options.facts ?? []
  };
  const readKnowledge = vi.fn(async () => ({
    sections: splitIdentitySections(state.identityDoc).map((section) => ({
      ...section,
      content: sectionBody(section)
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
      ok: true as const, // pragma: allowlist secret
      sections: splitIdentitySections(state.identityDoc).map((section) => ({
        ...section,
        content: sectionBody(section)
      })),
      total_chars: state.identityDoc.length
    };
  });
  const readConfig = vi.fn(async () => ({
    business_id: BIZ,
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
  const fetchFlow = vi.fn(async () => {
    return {
      id: FLOW_ID,
      business_id: BIZ,
      name: "Phones",
      enabled: true, // pragma: allowlist secret
      definition: {
        version: 1,
        trigger: { type: "manual" },
        steps: [{ id: "send_sms", type: "send_sms", body: state.flowBody }]
      },
      created_by: null,
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-11-01T00:00:00Z"
    } as unknown as AiFlowRow;
  });
  const persistFlow = vi.fn(async (input: Record<string, unknown>) => {
    const definition = input.definition as { steps?: Array<{ body?: string }> };
    state.flowBody = definition.steps?.[0]?.body ?? state.flowBody;
    return { id: FLOW_ID } as unknown as AiFlowRow;
  });
  const listFacts = vi.fn(async () => state.facts as unknown as MemoryFactRow[]);
  const replaceFact = vi.fn(async (_biz: string, args: Record<string, unknown>) => {
    const current = state.facts[0];
    if (current) {
      state.facts[0] = {
        ...current,
        object_value: args.objectValue,
        source_text: args.sourceText
      };
    }
    return { factId: "fact-2", retired: 1, inserted: true }; // pragma: allowlist secret
  });
  const markResolved = vi.fn(async (_id: string, _resolution: ConflictResolution) => options.conflict);
  const markDismissed = vi.fn(async (_id: string, _resolution: ConflictResolution) => options.conflict);
  const reopen = vi.fn(async () => options.conflict);
  const deps = {
    getConflict: vi.fn(async () => options.conflict),
    readKnowledge,
    updateKnowledge,
    readConfig,
    patchConfig,
    fetchFlow,
    persistFlow,
    listFacts,
    replaceFact,
    markResolved,
    markDismissed,
    reopen,
    claimResolution: vi.fn(async () => true), // pragma: allowlist secret
    releaseResolution: vi.fn(async () => undefined),
    scheduleVault: vi.fn()
  };
  return { state, deps };
}

describe("replacement clause rewrite", () => {
  it("reads the Hong Kong number and the US number out of the James sentence", () => {
    const phones = phonesIn(JAMES);
    expect(phones.map((fact) => fact.displayValue)).toEqual([
      "+852 9123 0607",
      "(480) 555-8192"
    ]);
    expect(phones[1]?.stale).toBe(true); // pragma: allowlist secret
  });

  it("strips two replacement clauses in one sentence", async () => {
    const sentence =
      "Keep +852 9123 0607 (replacing (480) 555-8192) (formerly (602) 555-0100).";
    const conflict = memoryPhoneConflict(sentence);
    const box = harness({ conflict, memory: sentence });
    const result = await resolveConflict(BIZ, "conflict-1", "+852 9123 0607", ACTOR, box.deps);
    expect(result.ok).toBe(true); // pragma: allowlist secret
    expect(box.state.memoryDoc).toBe("Keep +852 9123 0607.");
  });

  it("strips the replacing clause when the owner keeps the Hong Kong number", async () => {
    const conflict = memoryPhoneConflict(JAMES);
    const box = harness({ conflict, memory: JAMES });
    const result = await resolveConflict(BIZ, "conflict-1", "+852 9123 0607", ACTOR, box.deps);
    expect(result.ok).toBe(true); // pragma: allowlist secret
    expect(box.state.memoryDoc).toBe("James's contact number is +852 9123 0607");
    expect(box.state.memoryDoc).not.toContain("replacing");
    expect(box.state.memoryDoc).not.toContain("8192");
  });

  it("strips the replacing clause when the owner picks the US number", async () => {
    const conflict = memoryPhoneConflict(JAMES);
    const box = harness({ conflict, memory: JAMES });
    const result = await resolveConflict(BIZ, "conflict-1", "(480) 555-8192", ACTOR, box.deps);
    expect(result.ok).toBe(true); // pragma: allowlist secret
    expect(box.state.memoryDoc).toBe("James's contact number is (480) 555-8192");
    expect(box.state.memoryDoc).not.toContain("replacing");
    expect(box.state.memoryDoc).not.toContain("852");
  });

  it("restores the original sentence on undo", async () => {
    const conflict = memoryPhoneConflict(JAMES);
    const box = harness({ conflict, memory: JAMES });
    const result = await resolveConflict(BIZ, "conflict-1", "+852 9123 0607", ACTOR, box.deps);
    expect(result.ok).toBe(true); // pragma: allowlist secret
    const resolution = box.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, {
      ...box.deps,
      getConflict: vi.fn(async () => ({
        ...conflict,
        status: "resolved" as const,
        resolution
      } as KnowledgeConflictRow))
    });
    expect(undone.ok).toBe(true); // pragma: allowlist secret
    expect(box.state.memoryDoc).toBe(JAMES);
  });

  it.each([
    ["formerly", "James's contact number is +852 9123 0607 (formerly +1 (480) 555-8192)"],
    ["was", "James's contact number is +852 9123 0607 (was +1 (480) 555-8192)"],
    ["previously", "James's contact number is +852 9123 0607 (previously +1 (480) 555-8192)"],
    ["bare replacing", "James's contact number is +852 9123 0607 replacing +1 (480) 555-8192"]
  ])("strips a %s clause for either chosen number", async (_label, sentence) => {
    const hk = memoryPhoneConflict(sentence);
    const kept = harness({ conflict: hk, memory: sentence });
    const keepHk = await resolveConflict(BIZ, "conflict-1", "+852 9123 0607", ACTOR, kept.deps);
    expect(keepHk.ok).toBe(true); // pragma: allowlist secret
    expect(kept.state.memoryDoc).toBe("James's contact number is +852 9123 0607");

    const us = memoryPhoneConflict(sentence);
    const picked = harness({ conflict: us, memory: sentence });
    const pickUs = await resolveConflict(BIZ, "conflict-1", "(480) 555-8192", ACTOR, picked.deps);
    expect(pickUs.ok).toBe(true); // pragma: allowlist secret
    expect(picked.state.memoryDoc).toBe("James's contact number is (480) 555-8192");
  });

  it("leaves an ordinary parenthetical alone", async () => {
    const sentence = "Call us at (480) 555-0199 (replacing the filter).";
    const conflict = row({
      values: [
        {
          displayValue: "(480) 555-0199",
          displayValues: ["(480) 555-0199"],
          normalized: "4805550199",
          locations: [
            {
              source: "memory",
              location: "memory.md",
              excerpt: "(480) 555-0199",
              ref: { kind: "memory" }
            }
          ]
        },
        {
          displayValue: "602-555-0100",
          displayValues: ["602-555-0100"],
          normalized: "6025550100",
          locations: [
            {
              source: "identity",
              location: "identity.md",
              excerpt: "602-555-0100",
              ref: { kind: "identity" }
            }
          ]
        }
      ]
    });
    const box = harness({
      conflict,
      memory: sentence,
      identity: "Call 602-555-0100."
    });
    const result = await resolveConflict(BIZ, "conflict-1", "602-555-0100", ACTOR, box.deps);
    expect(result.ok).toBe(true); // pragma: allowlist secret
    expect(box.state.memoryDoc).toBe("Call us at 602-555-0100 (replacing the filter).");
  });

  it("keeps the confirmed number when formerly runs on past the old value", async () => {
    const sentence = "Formerly we used 602-555-0100, now call (480) 555-0199.";
    const conflict = memoryPhoneConflict(sentence);
    const box = harness({ conflict, memory: sentence });
    const result = await resolveConflict(BIZ, "conflict-1", "(480) 555-0199", ACTOR, box.deps);
    expect(result.ok).toBe(true); // pragma: allowlist secret
    expect(box.state.memoryDoc).toBe(
      "Formerly we used (480) 555-0199, now call (480) 555-0199."
    );
  });

  it("does not delete the previous sentence when the number is in the next one", async () => {
    const sentence = "Previously we offered free estimates. Call (480) 555-0199 for a quote.";
    const phone = phonesIn(sentence)[0];
    const display = phone?.displayValue ?? "";
    const conflict = row({
      values: [
        {
          displayValue: display,
          displayValues: [display],
          normalized: phone?.normalized ?? "",
          locations: [
            {
              source: "memory",
              location: "memory.md",
              excerpt: phone?.excerpt ?? display,
              ref: { kind: "memory" }
            }
          ]
        }
      ]
    });
    const box = harness({ conflict, memory: sentence });
    const result = await resolveConflict(BIZ, "conflict-1", display, ACTOR, box.deps);
    expect(result.ok).toBe(true); // pragma: allowlist secret
    expect(box.state.memoryDoc).toBe(sentence);
  });

  it("strips a bare replacing with clause that sits against the old number", async () => {
    const sentence = "James's contact number is +852 9123 0607 replacing with (480) 555-8192";
    const conflict = memoryPhoneConflict(sentence);
    const box = harness({ conflict, memory: sentence });
    const result = await resolveConflict(BIZ, "conflict-1", "+852 9123 0607", ACTOR, box.deps);
    expect(result.ok).toBe(true); // pragma: allowlist secret
    expect(box.state.memoryDoc).toBe("James's contact number is +852 9123 0607");
  });

  it("does not delete the confirmed number when replacing names no earlier value", async () => {
    const sentence = "We are replacing the old line; call (480) 555-0199.";
    const phone = phonesIn(sentence)[0];
    const display = phone?.displayValue ?? "";
    const conflict = row({
      values: [
        {
          displayValue: display,
          displayValues: [display],
          normalized: phone?.normalized ?? "",
          locations: [
            {
              source: "memory",
              location: "memory.md",
              excerpt: phone?.excerpt ?? display,
              ref: { kind: "memory" }
            }
          ]
        }
      ]
    });
    const box = harness({ conflict, memory: sentence });
    const result = await resolveConflict(BIZ, "conflict-1", display, ACTOR, box.deps);
    expect(result.ok).toBe(true); // pragma: allowlist secret
    expect(box.state.memoryDoc).toBe(sentence);
  });

  it("does not delete the only copy of a number written inside (was ...)", async () => {
    const sentence = "(was (480) 555-0199).";
    const phone = phonesIn(sentence)[0];
    const display = phone?.displayValue ?? "";
    const conflict = row({
      values: [
        {
          displayValue: display,
          displayValues: [display],
          normalized: phone?.normalized ?? "",
          locations: [
            {
              source: "memory",
              location: "memory.md",
              excerpt: phone?.excerpt ?? display,
              ref: { kind: "memory" }
            }
          ]
        }
      ]
    });
    const box = harness({ conflict, memory: sentence });
    const result = await resolveConflict(BIZ, "conflict-1", display, ACTOR, box.deps);
    expect(result.ok).toBe(true); // pragma: allowlist secret
    expect(box.state.memoryDoc).toBe(sentence);
  });

  it("leaves an hours clause alone when the owner confirms a phone", async () => {
    const sentence = [
      "Open 9am-5pm (replacing 8am-4pm).",
      "James's contact number is +852 9123 0607 (replacing +1 (480) 555-8192)."
    ].join("\n");
    const conflict = memoryPhoneConflict(sentence);
    const box = harness({ conflict, memory: sentence });
    const result = await resolveConflict(BIZ, "conflict-1", "+852 9123 0607", ACTOR, box.deps);
    expect(result.ok).toBe(true); // pragma: allowlist secret
    expect(box.state.memoryDoc).toContain("Open 9am-5pm (replacing 8am-4pm).");
    expect(box.state.memoryDoc).toContain("James's contact number is +852 9123 0607");
    expect(box.state.memoryDoc).not.toContain("8192");
  });

  it("does not drop the sentence after an overlapping replacement clause", async () => {
    const sentence = "Call +852 9123 0607 replacing (was (480) 555-8192). The lobby stays open 9am-5pm.";
    const conflict = memoryPhoneConflict(sentence);
    const box = harness({ conflict, memory: sentence });
    const result = await resolveConflict(BIZ, "conflict-1", "+852 9123 0607", ACTOR, box.deps);
    expect(result.ok).toBe(true); // pragma: allowlist secret
    expect(box.state.memoryDoc).toContain("+852 9123 0607");
    expect(box.state.memoryDoc).toContain("9am-5pm");
    expect(box.state.memoryDoc).not.toContain("8192");
  });

  it("does not leave leftover cents when a bare clause names a decimal price", async () => {
    const sentence = "Weekly fee is $200/week replacing $100.50/week.";
    const prices = extractFacts({
      source: "memory",
      location: "memory.md",
      text: sentence,
      ref: { kind: "memory" }
    }).filter((fact) => fact.kind === "price");
    const kept = prices.find((fact) => fact.displayValue.includes("200"));
    const old = prices.find((fact) => fact.displayValue.includes("100"));
    expect(old?.displayValue).toContain("100.50");
    const conflict = row({
      values: prices.map((fact) => ({
        displayValue: fact.displayValue,
        displayValues: [fact.displayValue],
        normalized: fact.normalized,
        locations: [
          {
            source: "memory" as const,
            location: "memory.md",
            excerpt: fact.excerpt,
            ref: { kind: "memory" as const }
          }
        ]
      }))
    });
    const box = harness({ conflict, memory: sentence });
    const result = await resolveConflict(BIZ, "conflict-1", kept?.displayValue ?? "", ACTOR, box.deps);
    expect(result.ok).toBe(true); // pragma: allowlist secret
    expect(box.state.memoryDoc).toBe("Weekly fee is $200/week.");
    expect(box.state.memoryDoc).not.toContain("100.50");
    expect(box.state.memoryDoc).not.toContain(".50");
  });

  it("does not leave a dotted phone fragment after a bare replacing clause", async () => {
    const sentence = "The line is 602-555-0100 replacing 480.555.0199.";
    const phones = phonesIn(sentence);
    const kept = phones.find((fact) => String(fact.normalized).endsWith("0100"));
    const old = phones.find((fact) => String(fact.normalized).endsWith("0199"));
    expect(old?.displayValue).toContain("480.555.0199");
    const conflict = row({
      values: phones.map((fact) => ({
        displayValue: fact.displayValue,
        displayValues: [fact.displayValue],
        normalized: fact.normalized,
        locations: [
          {
            source: "memory" as const,
            location: "memory.md",
            excerpt: fact.excerpt,
            ref: { kind: "memory" as const }
          }
        ]
      }))
    });
    const box = harness({ conflict, memory: sentence });
    const result = await resolveConflict(BIZ, "conflict-1", kept?.displayValue ?? "", ACTOR, box.deps);
    expect(result.ok).toBe(true); // pragma: allowlist secret
    expect(box.state.memoryDoc).toBe("The line is 602-555-0100.");
    expect(box.state.memoryDoc).not.toContain("0199");
    expect(box.state.memoryDoc).not.toContain(".555");
  });

  it("does not throw when a replacing parenthesis never closes", async () => {
    const sentence = "Call (480) 555-0199 (replacing +852";
    const conflict = row({
      values: [
        {
          displayValue: "(480) 555-0199",
          displayValues: ["(480) 555-0199"],
          normalized: "4805550199",
          locations: [
            {
              source: "memory",
              location: "memory.md",
              excerpt: "(480) 555-0199",
              ref: { kind: "memory" }
            }
          ]
        },
        {
          displayValue: "602-555-0100",
          displayValues: ["602-555-0100"],
          normalized: "6025550100",
          locations: [
            {
              source: "identity",
              location: "identity.md",
              excerpt: "602-555-0100",
              ref: { kind: "identity" }
            }
          ]
        }
      ]
    });
    const box = harness({ conflict, memory: sentence, identity: "Call 602-555-0100." });
    const result = await resolveConflict(BIZ, "conflict-1", "602-555-0100", ACTOR, box.deps);
    expect(result.ok).toBe(true); // pragma: allowlist secret
    expect(box.state.memoryDoc).toContain("602-555-0100");
    expect(box.state.memoryDoc).toContain("(replacing +852");
  });

  it("strips a leading replacing clause in identity and in a flow step", async () => {
    const sentence = "(replacing (480) 555-8192) James's contact number is +852 9123 0607";
    const hk = phonesIn(sentence).find((fact) => fact.displayValue === "+852 9123 0607");
    const us = phonesIn(sentence).find((fact) => String(fact.normalized).endsWith("8192"));
    expect(hk).toBeDefined();
    expect(us).toBeDefined();
    const identityConflict = row({
      values: [
        {
          displayValue: hk?.displayValue ?? "",
          displayValues: [hk?.displayValue ?? ""],
          normalized: hk?.normalized ?? "",
          locations: [
            {
              source: "identity",
              location: "identity.md",
              excerpt: hk?.excerpt ?? "",
              ref: { kind: "identity" }
            }
          ]
        },
        {
          displayValue: us?.displayValue ?? "",
          displayValues: [us?.displayValue ?? ""],
          normalized: us?.normalized ?? "",
          locations: [
            {
              source: "memory",
              location: "memory.md",
              excerpt: us?.excerpt ?? "",
              ref: { kind: "memory" }
            }
          ]
        }
      ]
    });
    const identityBox = harness({
      conflict: identityConflict,
      identity: sentence,
      memory: us?.displayValue ?? ""
    });
    const identityResult = await resolveConflict(
      BIZ,
      "conflict-1",
      "+852 9123 0607",
      ACTOR,
      identityBox.deps
    );
    expect(identityResult.ok).toBe(true); // pragma: allowlist secret
    expect(identityBox.state.identityDoc).toBe("James's contact number is +852 9123 0607");
    expect(identityBox.state.identityDoc.startsWith(" ")).toBe(false);

    const flowConflict = row({
      values: [
        {
          displayValue: hk?.displayValue ?? "",
          displayValues: [hk?.displayValue ?? ""],
          normalized: hk?.normalized ?? "",
          locations: [
            {
              source: "flow",
              location: "flow step",
              excerpt: hk?.excerpt ?? "",
              ref: {
                kind: "flow",
                flowId: FLOW_ID,
                flowName: "Phones",
                stepId: "send_sms",
                field: "body"
              }
            }
          ]
        },
        {
          displayValue: us?.displayValue ?? "",
          displayValues: [us?.displayValue ?? ""],
          normalized: us?.normalized ?? "",
          locations: [
            {
              source: "identity",
              location: "identity.md",
              excerpt: us?.excerpt ?? "",
              ref: { kind: "identity" }
            }
          ]
        }
      ]
    });
    const flowBox = harness({
      conflict: flowConflict,
      identity: us?.displayValue ?? "",
      flowBody: sentence
    });
    const flowResult = await resolveConflict(BIZ, "conflict-1", "+852 9123 0607", ACTOR, flowBox.deps);
    expect(flowResult.ok).toBe(true); // pragma: allowlist secret
    expect(flowBox.state.flowBody).toBe("James's contact number is +852 9123 0607");
  });

  it("cleans a memory fact that states both numbers, for either choice, and undo restores it", async () => {
    const us = phonesIn(JAMES).find((fact) => String(fact.normalized).endsWith("8192"));
    const hk = phonesIn(JAMES).find((fact) => fact.displayValue === "+852 9123 0607");
    const facts = [
      {
        id: "fact-1",
        business_id: BIZ,
        subject_entity_id: "entity-1",
        predicate: "phone",
        object_value: JAMES,
        object_entity_id: null,
        source_text: JAMES
      }
    ];
    const conflict = row({
      values: [
        {
          displayValue: us?.displayValue ?? "",
          displayValues: [us?.displayValue ?? ""],
          normalized: us?.normalized ?? "",
          locations: [
            {
              source: "memory_fact",
              location: "memory fact phone",
              excerpt: us?.excerpt ?? "",
              ref: {
                kind: "memory_fact",
                factId: "fact-1",
                predicate: "phone",
                subjectEntityId: "entity-1"
              }
            }
          ]
        },
        {
          displayValue: hk?.displayValue ?? "",
          displayValues: [hk?.displayValue ?? ""],
          normalized: hk?.normalized ?? "",
          locations: [
            {
              source: "identity",
              location: "identity.md",
              excerpt: hk?.excerpt ?? "",
              ref: { kind: "identity" }
            }
          ]
        }
      ]
    });
    const keepHk = harness({
      conflict,
      identity: "+852 9123 0607",
      facts: facts.map((fact) => ({ ...fact }))
    });
    const hkResult = await resolveConflict(BIZ, "conflict-1", "+852 9123 0607", ACTOR, keepHk.deps);
    expect(hkResult.ok).toBe(true); // pragma: allowlist secret
    expect(keepHk.state.facts[0]?.object_value).toBe("James's contact number is +852 9123 0607");
    expect(keepHk.state.facts[0]?.source_text).toBe("James's contact number is +852 9123 0607");
    expect(String(keepHk.state.facts[0]?.object_value)).not.toContain("replacing");

    const pickUs = harness({
      conflict,
      identity: "+852 9123 0607",
      facts: facts.map((fact) => ({ ...fact }))
    });
    const usResult = await resolveConflict(BIZ, "conflict-1", "(480) 555-8192", ACTOR, pickUs.deps);
    expect(usResult.ok).toBe(true); // pragma: allowlist secret
    expect(pickUs.state.facts[0]?.object_value).toBe("James's contact number is (480) 555-8192");
    expect(pickUs.state.facts[0]?.source_text).toBe("James's contact number is (480) 555-8192");
    expect(pickUs.state.identityDoc).toContain("(480) 555-8192");
    expect(pickUs.state.identityDoc).not.toContain("852");

    const resolution = pickUs.deps.markResolved.mock.calls[0]?.[1] as ConflictResolution;
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, {
      ...pickUs.deps,
      getConflict: vi.fn(async () => ({
        ...conflict,
        status: "resolved" as const,
        resolution
      } as KnowledgeConflictRow))
    });
    expect(undone.ok).toBe(true); // pragma: allowlist secret
    expect(pickUs.state.facts[0]?.object_value).toBe(JAMES);
    expect(pickUs.state.facts[0]?.source_text).toBe(JAMES);
  });

  it("does not guess which number to keep when two other numbers remain", async () => {
    const sentence = "Call +852 9123 0607 or (602) 555-0100 (replacing (480) 555-8192)";
    const conflict = row({
      values: [
        {
          displayValue: "(480) 555-8192",
          displayValues: ["(480) 555-8192"],
          normalized: "4805558192",
          locations: [
            {
              source: "memory",
              location: "memory.md",
              excerpt: "(480) 555-8192",
              ref: { kind: "memory" }
            }
          ]
        },
        {
          displayValue: "(480) 555-8192",
          displayValues: ["(480) 555-8192"],
          normalized: "4805558192",
          locations: [
            {
              source: "identity",
              location: "identity.md",
              excerpt: "(480) 555-8192",
              ref: { kind: "identity" }
            }
          ]
        }
      ]
    });
    const box = harness({
      conflict,
      memory: sentence,
      identity: "Listed as (480) 555-8192."
    });
    const result = await resolveConflict(BIZ, "conflict-1", "(480) 555-8192", ACTOR, box.deps);
    expect(result.ok).toBe(true); // pragma: allowlist secret
    // Two other numbers remain, so the clause that holds the chosen
    // number stays. Dropping it would erase that number.
    expect(box.state.memoryDoc).toBe(sentence);
  });

  it("replaces the only remaining number when the chosen value lived in the clause", async () => {
    const sentence = "replacing (480) 555-8192. Use +852 9123 0607";
    const conflict = row({
      values: [
        {
          displayValue: "(480) 555-8192",
          displayValues: ["(480) 555-8192"],
          normalized: "4805558192",
          locations: [
            {
              source: "memory",
              location: "memory.md",
              excerpt: "(480) 555-8192",
              ref: { kind: "memory" }
            }
          ]
        },
        {
          displayValue: "(480) 555-8192",
          displayValues: ["(480) 555-8192"],
          normalized: "4805558192",
          locations: [
            {
              source: "identity",
              location: "identity.md",
              excerpt: "(480) 555-8192",
              ref: { kind: "identity" }
            }
          ]
        }
      ]
    });
    const box = harness({
      conflict,
      memory: sentence,
      identity: "Listed as (480) 555-8192."
    });
    const result = await resolveConflict(BIZ, "conflict-1", "(480) 555-8192", ACTOR, box.deps);
    expect(result.ok).toBe(true); // pragma: allowlist secret
    expect(box.state.memoryDoc).toContain("(480) 555-8192");
    expect(box.state.memoryDoc).not.toContain("852");
    expect(box.state.memoryDoc).not.toContain("replacing");
  });
});

describe("dismiss conflict", () => {
  function openConflict(): KnowledgeConflictRow {
    return memoryPhoneConflict(JAMES);
  }

  it("records a dismissal and does not rewrite memory, flows, or settings", async () => {
    const box = harness({ conflict: openConflict(), memory: JAMES, identity: "Business phone: (480) 555-8192." });
    const result = await dismissConflict(BIZ, "conflict-1", ACTOR, box.deps);
    expect(result.ok).toBe(true); // pragma: allowlist secret
    expect(result.message).toBe("Dismissed. Both values stay as written, and nothing was changed.");
    expect(box.state.memoryDoc).toBe(JAMES);
    expect(box.state.identityDoc).toBe("Business phone: (480) 555-8192.");
    expect(box.deps.updateKnowledge).not.toHaveBeenCalled();
    expect(box.deps.patchConfig).not.toHaveBeenCalled();
    expect(box.deps.persistFlow).not.toHaveBeenCalled();
    expect(box.deps.replaceFact).not.toHaveBeenCalled();
    expect(box.deps.scheduleVault).toHaveBeenCalledWith(BIZ);
    const resolution = box.deps.markDismissed.mock.calls[0]?.[1] as ConflictResolution;
    expect(resolution.dismissed).toBe(true); // pragma: allowlist secret
    expect(resolution.edits).toEqual([]);
    expect(resolution.confirmedBy).toBe(ACTOR);
  });

  it("undoes a dismissal by reopening it, without writing any text back", async () => {
    const conflict = openConflict();
    const box = harness({ conflict, memory: JAMES });
    const undone = await revertConflictResolution(BIZ, "conflict-1", ACTOR, {
      ...box.deps,
      getConflict: vi.fn(async () => ({
        ...conflict,
        status: "dismissed" as const,
        resolution: {
          confirmedValue: "",
          confirmedBy: ACTOR,
          edits: [],
          resolvedAt: "2026-11-20T16:00:00Z",
          dismissed: true // pragma: allowlist secret
        }
      } as KnowledgeConflictRow))
    });
    expect(undone.ok).toBe(true); // pragma: allowlist secret
    expect(undone.message).toBe("Undone. Nothing was rewritten. The conflict is open again.");
    expect(box.deps.reopen).toHaveBeenCalledWith("conflict-1");
    expect(box.deps.patchConfig).not.toHaveBeenCalled();
    expect(box.state.memoryDoc).toBe(JAMES);
    expect(box.deps.scheduleVault).toHaveBeenCalledWith(BIZ);
  });

  it("refuses to confirm a conflict that was already dismissed", async () => {
    const box = harness({
      conflict: { ...openConflict(), status: "dismissed" }
    });
    const result = await resolveConflict(BIZ, "conflict-1", "+852 9123 0607", ACTOR, box.deps);
    expect(result.ok).toBe(false);
    expect(result.message).toBe("That conflict was already dismissed.");
    expect(box.deps.markResolved).not.toHaveBeenCalled();
  });

  it("refuses when the conflict is missing, already dismissed, or already resolved", async () => {
    const missing = harness({ conflict: openConflict() });
    missing.deps.getConflict.mockResolvedValue(null as never);
    const gone = await dismissConflict(BIZ, "conflict-1", ACTOR, missing.deps);
    expect(gone.message).toBe("That conflict no longer exists.");

    const dismissed = harness({ conflict: { ...openConflict(), status: "dismissed" } });
    const again = await dismissConflict(BIZ, "conflict-1", ACTOR, dismissed.deps);
    expect(again.message).toBe("That conflict was already dismissed.");

    const resolved = harness({ conflict: { ...openConflict(), status: "resolved" } });
    const settled = await dismissConflict(BIZ, "conflict-1", ACTOR, resolved.deps);
    expect(settled.message).toBe("That conflict was already resolved.");
  });

  it("tells a lost claim apart from a row that was dismissed or resolved meanwhile", async () => {
    const dismissed = harness({ conflict: openConflict() });
    dismissed.deps.claimResolution.mockResolvedValue(false);
    dismissed.deps.getConflict
      .mockResolvedValueOnce(openConflict())
      .mockResolvedValueOnce({ ...openConflict(), status: "dismissed" });
    expect((await dismissConflict(BIZ, "conflict-1", ACTOR, dismissed.deps)).message).toBe(
      "That conflict was already dismissed."
    );

    const resolved = harness({ conflict: openConflict() });
    resolved.deps.claimResolution.mockResolvedValue(false);
    resolved.deps.getConflict
      .mockResolvedValueOnce(openConflict())
      .mockResolvedValueOnce({ ...openConflict(), status: "resolved" });
    expect((await dismissConflict(BIZ, "conflict-1", ACTOR, resolved.deps)).message).toBe(
      "That conflict was already resolved."
    );

    const busy = harness({ conflict: openConflict() });
    busy.deps.claimResolution.mockResolvedValue(false);
    expect((await dismissConflict(BIZ, "conflict-1", ACTOR, busy.deps)).message).toBe(
      "That conflict is already being resolved."
    );
  });

  it("releases the claim when the dismissal cannot be recorded", async () => {
    const asError = harness({ conflict: openConflict() });
    asError.deps.markDismissed.mockRejectedValue(new Error("db down"));
    const failed = await dismissConflict(BIZ, "conflict-1", ACTOR, asError.deps);
    expect(failed.ok).toBe(false);
    expect(failed.message).toContain("db down");
    expect(asError.deps.releaseResolution).toHaveBeenCalledWith("conflict-1", ACTOR);

    const asString = harness({ conflict: openConflict() });
    asString.deps.markDismissed.mockRejectedValue("db down");
    const stringFailed = await dismissConflict(BIZ, "conflict-1", ACTOR, asString.deps);
    expect(stringFailed.message).toContain("db down");
    expect(asString.deps.releaseResolution).toHaveBeenCalledTimes(1);
  });

  it("still reports the dismissal failure when releasing the claim throws", async () => {
    const asError = harness({ conflict: openConflict() });
    asError.deps.markDismissed.mockRejectedValue(new Error("db down"));
    asError.deps.releaseResolution.mockRejectedValue(new Error("release write failed"));
    const failed = await dismissConflict(BIZ, "conflict-1", ACTOR, asError.deps);
    expect(failed.ok).toBe(false);
    expect(failed.message).toContain("db down");

    const asString = harness({ conflict: openConflict() });
    asString.deps.markDismissed.mockRejectedValue(new Error("db down"));
    asString.deps.releaseResolution.mockRejectedValue("release write failed");
    const stringFailed = await dismissConflict(BIZ, "conflict-1", ACTOR, asString.deps);
    expect(stringFailed.ok).toBe(false);
    expect(stringFailed.message).toContain("db down");
  });

  it("reports a reopen failure for a dismissal, including a non-error throw", async () => {
    const conflict = openConflict();
    const asError = harness({ conflict });
    asError.deps.reopen.mockRejectedValue(new Error("reopen down"));
    const failed = await revertConflictResolution(BIZ, "conflict-1", ACTOR, {
      ...asError.deps,
      getConflict: vi.fn(async () => ({
        ...conflict,
        status: "dismissed" as const,
        resolution: {
          confirmedValue: "",
          confirmedBy: ACTOR,
          edits: [],
          resolvedAt: "2026-11-20T16:00:00Z",
          dismissed: true // pragma: allowlist secret
        }
      } as KnowledgeConflictRow))
    });
    expect(failed.ok).toBe(false);
    expect(failed.message).toContain("reopen down");

    const asString = harness({ conflict });
    asString.deps.reopen.mockRejectedValue("reopen down");
    const stringFailed = await revertConflictResolution(BIZ, "conflict-1", ACTOR, {
      ...asString.deps,
      getConflict: vi.fn(async () => ({
        ...conflict,
        status: "dismissed" as const,
        resolution: {
          confirmedValue: "",
          confirmedBy: ACTOR,
          edits: [],
          resolvedAt: "2026-11-20T16:00:00Z",
          dismissed: true // pragma: allowlist secret
        }
      } as KnowledgeConflictRow))
    });
    expect(stringFailed.ok).toBe(false);
    expect(stringFailed.message).toContain("reopen down");
  });

  it("refuses to undo a dismissal that has no resolution record", async () => {
    const conflict = { ...openConflict(), status: "dismissed" as const, resolution: null };
    const box = harness({ conflict });
    const result = await revertConflictResolution(BIZ, "conflict-1", ACTOR, box.deps);
    expect(result.ok).toBe(false);
    expect(result.message).toBe("That conflict has no resolution to undo.");
  });
});
