import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  formatCallbackContext,
  loadVoiceCallbackContext,
  selectRecentOutboundAttempts
} from "../vps/voice-bridge/src/callback-context";

/**
 * Dec 18 audit, item 3: inbound callback context (recent outbound
 * attempts + assigned agent). Synthetic fixtures only.
 */
const NOW = Date.parse("2026-12-18T18:00:00.000Z");

describe("selectRecentOutboundAttempts", () => {
  it("keeps outbound attempts within 24h, excludes older and inbound", () => {
    const attempts = selectRecentOutboundAttempts(
      [
        {
          started_at: "2026-12-18T17:30:00.000Z",
          created_at: null,
          direction: "outbound",
          status: "completed",
          summary: "No answer, rang out."
        },
        {
          started_at: "2026-12-17T10:00:00.000Z",
          created_at: null,
          direction: "outbound",
          status: "completed",
          summary: null
        },
        {
          started_at: "2026-12-18T17:45:00.000Z",
          created_at: null,
          direction: "inbound",
          status: "completed",
          summary: null
        },
        {
          started_at: "2026-12-18T09:00:00.000Z",
          created_at: null,
          direction: "outbound",
          status: "completed",
          summary: "Reached voicemail."
        }
      ],
      NOW
    );
    expect(attempts).toEqual([
      { at: "2026-12-18T17:30:00.000Z", outcome: "no answer" },
      { at: "2026-12-18T09:00:00.000Z", outcome: "voicemail" }
    ]);
  });
});

describe("formatCallbackContext", () => {
  it("renders attempts, assigned agent, and the who-called rule", () => {
    const block = formatCallbackContext({
      attempts: [{ at: "2026-12-18T17:30:00.000Z", outcome: "no answer" }],
      assignedAgent: "Agent One",
      timeZone: "America/Phoenix"
    });
    expect(block).toContain("Recent outbound calls to this caller (last 24h):");
    expect(block).toContain("outbound call, no answer");
    expect(block).toContain("Assigned agent: Agent One.");
    expect(block).toContain("offer to connect them with Agent One");
    expect(block).toContain("Never say you cannot see who called.");
  });

  it("missing owner yields no assigned-agent line", () => {
    const block = formatCallbackContext({
      attempts: [{ at: "2026-12-18T17:30:00.000Z", outcome: "answered" }],
      assignedAgent: null
    });
    expect(block).not.toContain("Assigned agent");
    expect(block).toContain("our office called them");
  });

  it("assigned agent without attempts does not claim our office called", () => {
    const block = formatCallbackContext({ attempts: [], assignedAgent: "Agent One" });
    expect(block).toContain("Assigned agent: Agent One.");
    expect(block).toContain("offer to connect them with Agent One");
    expect(block).not.toContain("our office called");
    expect(block).not.toContain("who called");
    expect(block).not.toContain("Never say you cannot see");
  });

  it("nothing to say renders null, and output is capped", () => {
    expect(formatCallbackContext({ attempts: [], assignedAgent: null })).toBeNull();
    const block = formatCallbackContext({
      attempts: Array.from({ length: 5 }, (_, i) => ({
        at: `2026-12-18T1${i}:00:00.000Z`,
        outcome: "no answer"
      })),
      assignedAgent: "Agent ".repeat(200)
    });
    expect(block!.length).toBeLessThanOrEqual(900);
  });
});

/** Minimal chainable fake for the loader's three reads. */
function fakeSupabase(tables: Record<string, { data: unknown; error: unknown }>) {
  return {
    from(table: string) {
      const result = tables[table] ?? { data: null, error: null };
      const chain: Record<string, unknown> = {};
      for (const method of ["select", "eq", "or", "in", "is", "gte", "order", "limit"]) {
        chain[method] = () => chain;
      }
      chain.maybeSingle = async () => result;
      chain.then = (resolve: (v: unknown) => void) => resolve(result);
      return chain;
    }
  };
}

describe("loadVoiceCallbackContext", () => {
  it("resolves owner_employee_id to the roster name", async () => {
    const supabase = fakeSupabase({
      contacts: {
        data: {
          customer_e164: "+15555550100",
          alias_e164s: ["+15555550101"],
          owner_employee_id: "emp-1"
        },
        error: null
      },
      ai_flow_team_members: { data: { name: "Agent One" }, error: null },
      businesses: { data: { data_residency_mode: "central" }, error: null },
      voice_call_transcripts: {
        data: [
          {
            started_at: new Date(NOW - 30 * 60_000).toISOString(),
            created_at: null,
            direction: "outbound",
            status: "completed",
            summary: "No answer."
          }
        ],
        error: null
      }
    });
    const block = await loadVoiceCallbackContext(
      supabase,
      "biz-1",
      "+15555550100",
      { nowMs: NOW, timeZone: "America/Phoenix" }
    );
    expect(block).toContain("Assigned agent: Agent One.");
    expect(block).toContain("no answer");
  });

  it("failed attempts lookup with an assigned agent does not claim a call", async () => {
    const supabase = fakeSupabase({
      contacts: {
        data: {
          customer_e164: "+15555550100",
          alias_e164s: [],
          owner_employee_id: "emp-1"
        },
        error: null
      },
      ai_flow_team_members: { data: { name: "Agent One" }, error: null },
      businesses: { data: { data_residency_mode: "central" }, error: null },
      voice_call_transcripts: { data: null, error: { message: "boom" } }
    });
    const block = await loadVoiceCallbackContext(
      supabase,
      "biz-1",
      "+15555550100",
      { nowMs: NOW, timeZone: "America/Phoenix" }
    );
    expect(block).toContain("Assigned agent: Agent One.");
    expect(block).not.toContain("our office called");
    expect(block).not.toContain("Recent outbound calls");
  });

  it("lookup failure returns null without throwing", async () => {
    const supabase = {
      from() {
        throw new Error("boom");
      }
    };
    await expect(
      loadVoiceCallbackContext(supabase, "biz-1", "+15555550100", { nowMs: NOW })
    ).resolves.toBeNull();
  });

  it("index wiring is inbound-only and non-staff", () => {
    const index = readFileSync(
      join(process.cwd(), "vps/voice-bridge/src/index.ts"),
      "utf8"
    );
    expect(index).toContain("loadVoiceCallbackContext(");
    expect(index).toContain('callDirection === "inbound"');
    // Attempt times render in the caller/business zone, not the
    // bridge runtime zone.
    expect(index).toContain("timeZone: contactTimezone ?? businessTimezone");
  });
});
