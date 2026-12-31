/**
 * Recent flow-run lead facts for the owner texting AI.
 *
 * The owner asks "what's the address?" and "buyer or seller?" about a
 * contact. Those answers live on ai_flow_runs, which stays central (it is
 * not one of the residency-purged tables). A failed read must not fail
 * the turn.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  readCanonicalLeadType,
  readLeadAddress,
  type LeadTypeLabel
} from "../../../supabase/functions/_shared/ai_flows/lead_alert_header";
import { liveHandoffAnsweredBy } from "../../../supabase/functions/_shared/ai_flows/call_outcome_meta";

const LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;
const RUN_LIMIT = 8;

type LeadFact = {
  name: string;
  leadType: LeadTypeLabel;
  address: string;
  phone: string;
  /** Who a live handoff connected this lead to, when proven. */
  connectedTo: string;
  /** Who claimed this lead, when a claim landed. */
  claimedBy: string;
};

type LeadFactsDb = {
  from: (table: string) => {
    select: (cols: string) => LeadFactsFilter;
  };
};

type LeadFactsFilter = {
  eq: (col: string, val: unknown) => LeadFactsFilter;
  gte: (col: string, val: string) => LeadFactsFilter;
  or: (filters: string) => LeadFactsFilter;
  order: (col: string, opts: { ascending: boolean }) => LeadFactsFilter;
  limit: (n: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function readName(vars: Record<string, unknown>): string {
  for (const key of ["lead_name", "lead_first_name"]) {
    const value = vars[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function readPhone(vars: Record<string, unknown>, trigger: Record<string, unknown>): string {
  for (const key of ["lead_phone", "phone"]) {
    const value = vars[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const from = trigger.from;
  return typeof from === "string" ? from.trim() : "";
}

function readClaimedBy(vars: Record<string, unknown>): string {
  const claimed = vars.claimed_agent;
  const name = typeof claimed === "string" ? claimed.trim() : "";
  return name && name !== "none" ? name : "";
}

function factsFromRunContext(context: unknown): LeadFact | null {
  const ctx = asRecord(context);
  const trigger = asRecord(ctx.trigger);
  if (trigger.test_mode === true) return null;
  const vars = asRecord(ctx.vars);
  const name = readName(vars);
  const leadType = readCanonicalLeadType(vars);
  const address = readLeadAddress(vars);
  const phone = readPhone(vars, trigger);
  // The "a teammate" fallback is not a name: when the answerer is unknown
  // the fact stays absent and the model must say so, never invent a person.
  const connectedTo = liveHandoffAnsweredBy(vars) ?? "";
  const claimedBy = readClaimedBy(vars);
  if (!name && !phone && leadType === "" && !address && !connectedTo && !claimedBy) {
    return null;
  }
  return { name, leadType, address, phone, connectedTo, claimedBy };
}

function formatRecentLeadFactsBlock(rows: readonly { context: unknown }[]): string | null {
  const lines: string[] = [];
  for (const row of rows) {
    const fact = factsFromRunContext(row.context);
    if (!fact) continue;
    const bits = [
      fact.name,
      fact.leadType,
      fact.address,
      fact.phone,
      fact.connectedTo ? `connected live to ${fact.connectedTo}` : "",
      fact.claimedBy ? `claimed by ${fact.claimedBy}` : ""
    ].filter(Boolean);
    lines.push(`- ${bits.join(", ")}`);
    if (lines.length >= RUN_LIMIT) break;
  }
  if (lines.length === 0) return null;
  return [
    "RECENT LEAD FACTS (from this business's flow runs). Answer buyer/seller, property address, who a lead was connected live to, and who claimed a lead from this list. Never invent a lead type, an address, or a person's name that is not listed here. If who answered a handoff is not listed, say you do not have that recorded.",
    ...lines
  ].join("\n");
}

async function resolveLeadFactsDb(db?: LeadFactsDb): Promise<LeadFactsDb> {
  if (db) return db;
  const client = await createSupabaseServiceClient();
  return client as unknown as LeadFactsDb;
}

export async function loadRecentLeadFactsBlock(
  businessId: string,
  db?: LeadFactsDb
): Promise<string | null> {
  try {
    const client = await resolveLeadFactsDb(db);
    const since = new Date(Date.now() - LOOKBACK_MS).toISOString();
    const { data, error } = await client
      .from("ai_flow_runs")
      .select("context")
      .eq("business_id", businessId)
      .gte("updated_at", since)
      .order("updated_at", { ascending: false })
      .limit(RUN_LIMIT);
    if (error || !Array.isArray(data)) return null;
    return formatRecentLeadFactsBlock(data.map((row) => ({ context: asRecord(row).context })));
  } catch {
    return null;
  }
}

const E164 = /^\+\d{8,15}$/;

export async function loadLatestContactLeadFacts(
  businessId: string,
  phone: string,
  db?: LeadFactsDb
): Promise<LeadFact | null> {
  if (!E164.test(phone)) return null;
  try {
    const client = await resolveLeadFactsDb(db);
    const since = new Date(Date.now() - LOOKBACK_MS).toISOString();
    const { data, error } = await client
      .from("ai_flow_runs")
      .select("context")
      .eq("business_id", businessId)
      .gte("updated_at", since)
      .or(`context->vars->>lead_phone.eq.${phone},context->trigger->>from.eq.${phone}`)
      .order("updated_at", { ascending: false })
      .limit(1);
    if (error || !Array.isArray(data) || data.length === 0) return null;
    return factsFromRunContext(asRecord(data[0]).context);
  } catch {
    return null;
  }
}
