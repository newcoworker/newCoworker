process.env.KNOWLEDGE_CONTRADICTION_ALERTS_ENABLED = "true"; // pragma: allowlist secret
process.env.KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED = "true"; // pragma: allowlist secret
/**
 * BDD: the KYP pricing story, end to end.
 *
 *   Given the AI says $100/week in identity and memory, but $200/week in
 *   a flow step and $800/month in a sent email,
 *   When the daily scan runs,
 *   Then the owner is asked once, the AI holds off quoting the price,
 *   and confirming $200/week rewrites every live location while the sent
 *   email stays as history. Undo puts it all back.
 *
 * The store is an in-memory stand-in for the knowledge_conflicts table
 * (the PostgREST chains are pinned in knowledge-contradiction-store.test.ts);
 * the docs and the flow are real strings rewritten through the real
 * splice and flow-update paths, via the same injected fakes the resolve
 * tests use.
 */

import { describe, expect, it, vi } from "vitest";
import type { AiFlowRow } from "@/lib/ai-flows/db";
import type { DetectedConflict } from "@/lib/knowledge-contradictions/detect";
import {
  replaceIdentitySection,
  sectionBody,
  splitIdentitySections
} from "@/lib/knowledge-tools/identity-sections";
import { formatHoldOffNote } from "@/lib/knowledge-contradictions/holdoff";
import { scanAllBusinesses } from "@/lib/knowledge-contradictions/scan";
import type { PolicyExtractResult } from "@/lib/knowledge-contradictions/policy";
import {
  resolveConflict,
  revertConflictResolution
} from "@/lib/knowledge-contradictions/resolve";
import type {
  ConflictResolution,
  KnowledgeConflictRow
} from "@/lib/knowledge-contradictions/store";

const BIZ = "biz-kyp";
const FLOW_ID = "b8cf86d6-0000-4000-8000-000000000000";

describe("KYP pricing contradiction, end to end", () => {
  it("detects once, asks once, holds off, rewrites on confirm, and undoes", async () => {
    // ── Given: the tenant's records disagree ──────────────────────────
    const tenant = {
      identityDoc: "## Pricing\nOur weekly rate is $100/week. Ad spend runs $30/day.",
      memoryDoc: "Our weekly rate is $100/week.",
      flowDef: {
        version: 1,
        trigger: { type: "manual" },
        steps: [{ id: "send_sms", type: "send_sms", body: "Our weekly rate is $200/week." }]
      } as Record<string, unknown>,
      sentEmail: "Welcome! Your membership is $800/month."
    };
    const conflicts: KnowledgeConflictRow[] = [];
    const dispatch = vi.fn().mockResolvedValue({ ok: true });
    const scheduleVault = vi.fn();

    const scanDeps = {
      fetchConfig: vi.fn(async () => ({
        business_id: BIZ,
        identity_md: tenant.identityDoc,
        soul_md: "",
        memory_md: tenant.memoryDoc,
        website_md: "",
        profile_md: "",
        updated_at: "2026-11-20T15:00:00Z"
      })),
      fetchFacts: vi.fn(async () => []),
      fetchFlows: vi.fn(
        async () =>
          ([
            {
              id: FLOW_ID,
              business_id: BIZ,
              name: "KYP Leads",
              enabled: true,
              definition: tenant.flowDef,
              created_by: null,
              created_at: "2026-11-01T00:00:00Z",
              updated_at: "2026-11-01T00:00:00Z"
              // The fake definition is a plain object, not a parsed AiFlowDefinition.
            }
          ]) as unknown as AiFlowRow[]
      ),
      fetchOutbound: vi.fn(async () => ({
        sms: [],
        email: [{ id: "email-1", subject: "Welcome", body_preview: tenant.sentEmail, created_at: "2026-11-18T00:00:00Z" }]
      })),
      findMatching: vi.fn(async (_biz: string, detected: DetectedConflict) =>
        conflicts.find((row) => {
          // Same disagreement: the fact key plus the sorted normalized
          // values of every cluster, in any order.
          if (row.status !== "open" || row.fact_key !== detected.factKey) return false;
          const stored = row.values.map((v) => String(v.normalized)).sort();
          const found = detected.values.map((v) => String(v.normalized)).sort();
          return stored.length === found.length && stored.every((v, i) => v === found[i]);
        }) ?? null
      ),
      listResolved: vi.fn(async () => conflicts.filter((c) => c.status === "resolved")),
      insert: vi.fn(async (_biz: string, detected: DetectedConflict) => {
        const row: KnowledgeConflictRow = {
          id: `conflict-${conflicts.length + 1}`,
          business_id: BIZ,
          fact_key: detected.factKey,
          fact_label: detected.factLabel,
          kind: detected.kind,
          values: detected.values,
          status: "open",
          detected_at: "2026-11-20T15:00:00Z",
          resolved_at: null,
          resolved_by: null,
          resolution: null,
          alerted_at: null,
          created_at: "2026-11-20T15:00:00Z",
          updated_at: "2026-11-20T15:00:00Z"
        };
        conflicts.push(row);
        return row;
      }),
      markAlerted: vi.fn(async (id: string) => {
        const row = conflicts.find((c) => c.id === id);
        if (row) row.alerted_at = "2026-11-20T15:00:00Z";
      }),
      // McKN: the in-memory stand-in for the store's location merge:
      // fold locations this sweep found for the same values into the
      // open row, without touching its alert stamps.
      mergeLocations: vi.fn(async (row: KnowledgeConflictRow, detected: DetectedConflict) => {
        for (const found of detected.values) {
          const stored = row.values.find((v) => String(v.normalized) === String(found.normalized));
          if (!stored) continue;
          const seen = new Set(stored.locations.map((loc) => JSON.stringify(loc)));
          for (const loc of found.locations) {
            if (!seen.has(JSON.stringify(loc))) stored.locations.push(loc);
          }
        }
        return row;
      }),
      // Round 6: the dispatch claim, modeled on the store: it wins
      // only when both stamps are still null, and a failed send
      // releases it, so the next scan retries the dispatch itself.
      claimDispatched: vi.fn(async (id: string) => {
        const row = conflicts.find((c) => c.id === id);
        if (!row || row.dispatched_at != null || row.alerted_at != null) return false;
        row.dispatched_at = "2026-11-20T15:00:00Z";
        return true;
      }),
      releaseDispatched: vi.fn(async (id: string) => {
        const row = conflicts.find((c) => c.id === id);
        if (row && row.alerted_at == null) row.dispatched_at = null;
      }),
      dispatch,
      scheduleVault,
      extractPolicies: vi.fn(async (): Promise<PolicyExtractResult> => ({ ok: true, facts: [] })),
      now: () => new Date("2026-11-20T15:00:00Z")
    };
    // scanBusiness is internal now: the sweep runs through the public
    // fleet entry, which scans this one live tenant.
    const sweep = () =>
      scanAllBusinesses({
        ...scanDeps,
        listBusinesses: vi.fn(async () => [{ id: BIZ, status: "online" } as never])
      });

    // ── When: the daily scan runs ─────────────────────────────────────
    const first = await sweep();
    expect(first.scanned).toBe(1);
    expect(first.newConflicts).toBe(1);
    expect(conflicts).toHaveLength(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(scheduleVault).toHaveBeenCalledWith(BIZ);

    // ── Then: the AI holds off quoting the price ─────────────────────
    // The daily ad spend is a different fact, so the scan still finds
    // exactly one conflict: the weekly rate.
    const openBefore = conflicts.filter((c) => c.status === "open");
    const note = formatHoldOffNote(openBefore);
    expect(note).toContain("Do not quote the business's price");
    expect(note).toContain("The values are unconfirmed, do not repeat them");
    expect(note).not.toContain("$100/week");
    expect(note).not.toContain("$200/week");
    expect(note).not.toContain("$800/month");

    // ── When: the scan runs again ────────────────────────────────────
    const second = await sweep();
    expect(second.newConflicts).toBe(0);
    expect(second.deduped).toBe(1);
    expect(dispatch).toHaveBeenCalledTimes(1);

    // ── When: the owner confirms $150/week (free text, neither found value) ─
    const readKnowledge = vi.fn(async () => ({
      sections: splitIdentitySections(tenant.identityDoc).map((s) => ({
        ...s,
        content: sectionBody(s)
      })),
      total_chars: tenant.identityDoc.length
    }));
    const updateKnowledge = vi.fn(async (_biz: string, args: Record<string, unknown>) => {
      const spliced = replaceIdentitySection(
        tenant.identityDoc,
        { index: args.sectionIndex as number },
        args.content as string
      );
      if (!spliced.ok) return spliced;
      tenant.identityDoc = spliced.next;
      return {
        // Literal true, not widened boolean: the success member of
        // KnowledgeUpdateResult discriminates on `ok: true`.
        ok: true as const,
        sections: splitIdentitySections(tenant.identityDoc).map((s) => ({
          ...s,
          content: sectionBody(s)
        })),
        total_chars: tenant.identityDoc.length
      };
    });
    const readConfig = vi.fn(async () => ({
      business_id: BIZ,
      identity_md: tenant.identityDoc,
      soul_md: "",
      memory_md: tenant.memoryDoc,
      website_md: "",
      profile_md: "",
      updated_at: "2026-11-20T15:00:00Z"
    }));
    const patchConfig = vi.fn(async (_biz: string, patch: Record<string, unknown>) => {
      if (typeof patch.memory_md === "string") tenant.memoryDoc = patch.memory_md;
    });
    const fetchFlow = vi.fn(async () => {
      return {
        id: FLOW_ID,
        business_id: BIZ,
        name: "KYP Leads",
        enabled: true,
        definition: tenant.flowDef,
        created_by: null,
        created_at: "2026-11-01T00:00:00Z",
        updated_at: "2026-11-01T00:00:00Z"
        // The fake definition is a plain object, not a parsed AiFlowDefinition.
      } as unknown as AiFlowRow;
    });
    const persistFlow = vi.fn(async (input: Record<string, unknown>) => {
      tenant.flowDef = JSON.parse(JSON.stringify(input.definition)) as Record<string, unknown>;
      return {
        id: FLOW_ID,
        business_id: BIZ,
        name: "KYP Leads",
        enabled: true,
        definition: tenant.flowDef,
        created_by: null,
        created_at: "2026-11-01T00:00:00Z",
        updated_at: "2026-11-01T00:00:00Z"
        // Same fake-definition cast as fetchFlow above.
      } as unknown as AiFlowRow;
    });
    const markResolved = vi.fn(async (id: string, resolution: ConflictResolution) => {
      const row = conflicts.find((c) => c.id === id) as KnowledgeConflictRow;
      row.status = "resolved";
      row.resolved_at = resolution.resolvedAt;
      row.resolved_by = resolution.confirmedBy;
      row.resolution = resolution;
      return row;
    });
    const reopen = vi.fn(async (id: string) => {
      const row = conflicts.find((c) => c.id === id) as KnowledgeConflictRow;
      row.status = "open";
      row.resolved_at = null;
      row.resolved_by = null;
      row.resolution = null;
      return row;
    });
    const resolveDeps = {
      getConflict: vi.fn(async (_biz: string, id: string) => conflicts.find((c) => c.id === id) ?? null),
      readKnowledge,
      updateKnowledge,
      readConfig,
      patchConfig,
      fetchFlow,
      persistFlow,
      listFacts: vi.fn(async () => []),
      replaceFact: vi.fn(async () => ({ factId: "f", retired: 0, inserted: false })),
      markResolved,
      reopen,
      claimResolution: vi.fn(async () => true),
      releaseResolution: vi.fn(async () => undefined),
      scheduleVault
    };

    const conflictId = conflicts[0]?.id as string;
    const resolved = await resolveConflict(BIZ, conflictId, "$150/week", "owner-1", resolveDeps);

    // ── Then: every live location says $150/week ─────────────────────
    // Confirming the weekly rate leaves the daily ad-spend line alone.
    expect(resolved.ok).toBe(true);
    expect(tenant.identityDoc).toContain("$150/week");
    expect(tenant.identityDoc).not.toContain("$100/week");
    expect(tenant.identityDoc).toContain("Ad spend runs $30/day.");
    expect(tenant.memoryDoc).toContain("$150/week");
    const step = (tenant.flowDef.steps as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
    expect(step.body).toBe("Our weekly rate is $150/week.");
    expect(tenant.sentEmail).toContain("$800/month");
    expect(conflicts[0]?.status).toBe("resolved");
    expect(formatHoldOffNote(conflicts.filter((c) => c.status === "open"))).toBeNull();

    // ── When: the daily scan runs again after the confirm ─────────────
    // The sent email still says $800/month, but the owner settled
    // $150/week, so the sweep must not open a new conflict or alert again.
    const third = await sweep();
    expect(third.scanned).toBe(1);
    expect(third.newConflicts).toBe(0);
    expect(third.deduped).toBe(0);
    expect(third.alertsSent).toBe(0);
    expect(dispatch).toHaveBeenCalledTimes(1);

    // ── When: the owner undoes the confirmation ──────────────────────
    const undone = await revertConflictResolution(BIZ, conflictId, "owner-1", resolveDeps);

    // ── Then: the prior values are back and the question is open again ─
    expect(undone.ok).toBe(true);
    expect(tenant.identityDoc).toContain("$100/week");
    expect(tenant.identityDoc).toContain("Ad spend runs $30/day.");
    expect(tenant.memoryDoc).toContain("$100/week");
    const stepAfterUndo = (tenant.flowDef.steps as Array<Record<string, unknown>>)[0] as Record<
      string,
      unknown
    >;
    expect(stepAfterUndo.body).toBe("Our weekly rate is $200/week.");
    expect(conflicts[0]?.status).toBe("open");
  });
});
