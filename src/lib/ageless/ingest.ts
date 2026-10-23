/**
 * File one Ageless lead as a contact and start the normal follow-up.
 *
 * The contact is written even when no AiFlow matches, so a selfie lead is
 * not dropped while the follow-up flow is off or pinned to another source.
 * `processWebhookFlowEvent` then runs every enabled webhook flow whose
 * conditions match source `ageless_ai` (or that have no source pin).
 * Tag and contact-created events use the same hook as the CSV importer,
 * so a flow that watches the Ageless AI tag runs too.
 *
 * lead_source, display name, and email fill only when the contact does
 * not already have them. The tag is added and never removes other tags.
 */
import { createHash } from "node:crypto";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { upsertContactIdentity } from "@/lib/contacts/identity";
import { normalizeContactTags } from "@/lib/customer-memory/types";
import { emailContactKey } from "../../../supabase/functions/_shared/contact_key";
import { processWebhookFlowEvent } from "@/lib/ai-flows/webhook-events";
import { fireContactEvent } from "@/lib/ai-flows/contact-event-hooks";
import { AGELESS_AI_SOURCE, AGELESS_LEAD_LABEL } from "@/lib/ageless/catalog";
import type { AgelessLead } from "@/lib/ageless/parse";

export type AgelessIngestResult =
  | { ok: false; reason: "missing_phone_and_email" }
  | {
      ok: true;
      contactId: string | null;
      contactKey: string;
      created: boolean;
      flowEnqueued: number;
      tierBlocked: boolean;
      flowError: string | null;
    };

export function agelessContactKey(lead: AgelessLead): string | null {
  if (lead.phoneE164) return lead.phoneE164;
  return emailContactKey(lead.email);
}

export function agelessFlowEventId(lead: AgelessLead): string {
  if (lead.externalId) return `ageless:${lead.kind}:${lead.externalId}`.slice(0, 180);
  const raw = [lead.kind, lead.phoneE164 ?? "", lead.email ?? "", lead.createdAt ?? ""].join("|");
  return `ageless:${createHash("sha256").update(raw).digest("hex").slice(0, 32)}`;
}

export function agelessFlowData(lead: AgelessLead): Record<string, string> {
  const out: Record<string, string> = { event_kind: lead.kind };
  const entries: Array<[string, string | null]> = [
    ["full_name", lead.name],
    ["phone_number", lead.phoneE164],
    ["email", lead.email],
    ["contact_id", lead.externalId],
    ["assessment_id", lead.assessmentId],
    ["concerns", lead.concerns],
    ["goal", lead.goal],
    ["treatments", lead.treatments],
    ["score", lead.score],
    ["image_url", lead.imageUrl],
    ["created_at", lead.createdAt]
  ];
  for (const [key, value] of entries) {
    if (value) out[key] = value.slice(0, 500);
  }
  return out;
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export async function ingestAgelessLead(
  businessId: string,
  lead: AgelessLead
): Promise<AgelessIngestResult> {
  const contactKey = agelessContactKey(lead);
  if (!contactKey) return { ok: false, reason: "missing_phone_and_email" };

  const db = await createSupabaseServiceClient();
  const nowIso = new Date().toISOString();
  const eventId = agelessFlowEventId(lead);
  const note = lead.concerns ?? lead.goal ?? undefined;
  const result = await upsertContactIdentity(db, businessId, {
    key: contactKey,
    email: lead.email,
    patch: { updated_at: nowIso },
    insert: {
      type: "customer",
      display_name: lead.name,
      ...(lead.name ? { name_source: "manual" } : {}),
      email: lead.email,
      lead_source: AGELESS_LEAD_LABEL,
      tags: [AGELESS_LEAD_LABEL]
    },
    readColumns: ["tags", "lead_source", "display_name", "email"]
  });

  const beforeTags = Array.isArray(result.before?.tags) ? (result.before.tags as string[]) : [];
  const merged = normalizeContactTags([...beforeTags, AGELESS_LEAD_LABEL]);
  const beforeLower = new Set(beforeTags.map((tag) => tag.toLowerCase()));
  const addedTags = merged.filter((tag) => !beforeLower.has(tag.toLowerCase()));
  const fillSource = textOrNull(result.before?.lead_source) === null;
  const fillName = textOrNull(result.before?.display_name) === null && Boolean(lead.name);
  const fillEmail = textOrNull(result.before?.email) === null && Boolean(lead.email);

  if (result.via !== "insert" && result.contactId) {
    const patch: Record<string, unknown> = {};
    if (addedTags.length > 0) patch.tags = merged;
    if (fillSource) patch.lead_source = AGELESS_LEAD_LABEL;
    if (fillName) {
      patch.display_name = lead.name;
      patch.name_source = "manual";
    }
    if (fillEmail) patch.email = lead.email;
    if (Object.keys(patch).length > 0) {
      patch.updated_at = nowIso;
      const { error } = await db.from("contacts").update(patch).eq("id", result.contactId);
      if (error) throw new Error(`ageless contact update: ${error.message}`);
    }
  }

  const contactPayload = {
    e164: contactKey,
    ...(lead.name ? { name: lead.name } : {}),
    ...(lead.email ? { email: lead.email } : {}),
    tags: result.via === "insert" ? [AGELESS_LEAD_LABEL] : merged,
    source: AGELESS_LEAD_LABEL
  };
  if (result.kind === "created") {
    await fireContactEvent(businessId, {
      kind: "contact_created",
      contact: contactPayload,
      ...(note ? { note } : {}),
      dedupeKey: `ce:created:${contactKey}:ageless:${eventId}`
    });
  }
  if (result.via !== "insert") {
    for (const tag of addedTags) {
      await fireContactEvent(businessId, {
        kind: "tag_changed",
        contact: contactPayload,
        tag,
        change: "added",
        ...(note ? { note } : {}),
        dedupeKey: `ce:tag:${contactKey}:${tag.toLowerCase()}:added:ageless:${eventId}`
      });
    }
  }

  let flowEnqueued = 0;
  let tierBlocked = false;
  let flowError: string | null = null;
  try {
    const flow = await processWebhookFlowEvent(businessId, {
      source: AGELESS_AI_SOURCE,
      data: agelessFlowData(lead),
      eventId
    });
    flowEnqueued = flow.enqueued;
    tierBlocked = flow.tierBlocked === true;
  } catch (err) {
    flowError = err instanceof Error ? err.message : String(err);
  }

  return {
    ok: true,
    contactId: result.contactId,
    contactKey,
    created: result.kind === "created",
    flowEnqueued,
    tierBlocked,
    flowError
  };
}
