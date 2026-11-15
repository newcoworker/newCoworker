/**
 * SMS booking guard.
 *
 * Find-slots and book are separate webhook calls, so the offered slots
 * are stored on booking_slot_choice and the texter's own messages are
 * read back from sms_inbound_jobs. The book call replays that log. A
 * start that is not the confirmed slot never reaches the provider.
 *
 * Dashboard bookings skip this (the owner is the one choosing). A thread
 * with no stored offers still books: that is a conversation from before
 * this guard, or a turn whose find-slots result was not saved. Once any
 * offer is on file, the guard is closed.
 *
 * A store error fails open, the same way the attendee duplicate lookup
 * does. A failed read must not turn every text booking off.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { logger } from "@/lib/logger";
import {
  attachOfferedSlotIds,
  decideBookedSlot,
  stampOfferedSlots,
  type OfferedSlot,
  type SlotBookDecision,
  type SlotReplayEvent
} from "@/lib/calendar-tools/booking-slot-choice";

const CHANNEL = "sms";
const MAX_EVENTS = 40;
const MAX_TEXTS = 20;

export type SmsToolResult = { ok: boolean; detail?: string; data?: unknown; message?: string };

export type ProcessingCustomer = { customerE164: string };

export type CustomerText = { at: string; text: string };

export type SmsSlotStore = {
  listProcessingCustomers(businessId: string): Promise<ProcessingCustomer[] | null>;
  listRecentCustomerTexts(businessId: string, customerE164: string): Promise<CustomerText[] | null>;
  loadOfferEvents(businessId: string, customerE164: string): Promise<SlotReplayEvent[] | null>;
  saveOfferEvents(businessId: string, customerE164: string, events: SlotReplayEvent[]): Promise<boolean>;
};

export type SmsBookingGuard =
  | { enforce: false }
  | { enforce: true; decision: SlotBookDecision };

type JobTextRow = {
  created_at?: string | null;
  payload?: unknown;
  burst_text?: string | null;
  last_error?: string | null;
};

/** Text the worker would answer, skipping bursts already folded into an anchor. */
export function smsJobCustomerText(row: JobTextRow): string | null {
  const error = row.last_error ?? "";
  if (error.startsWith("coalesced_into:")) return null;
  const burst = (row.burst_text ?? "").trim();
  if (burst) return burst;
  const payload = row.payload;
  if (!payload || typeof payload !== "object") return null;
  const envelope = payload as { data?: { payload?: unknown } };
  const inner = envelope.data?.payload;
  if (!inner || typeof inner !== "object") return null;
  const body = inner as { text?: unknown; body?: unknown };
  if (typeof body.text === "string" && body.text.trim()) return body.text.trim();
  if (typeof body.body === "string" && body.body.trim()) return body.body.trim();
  if (body.body && typeof body.body === "object" && !Array.isArray(body.body)) {
    const nested = body.body as { text?: unknown; suggestion_response?: unknown };
    if (typeof nested.text === "string" && nested.text.trim()) return nested.text.trim();
    const suggestion = nested.suggestion_response;
    if (suggestion && typeof suggestion === "object") {
      const label = (suggestion as { text?: unknown }).text;
      if (typeof label === "string" && label.trim()) return label.trim();
    }
  }
  return null;
}

function phonesMatch(left: string, right: string): boolean {
  const a = left.replace(/\D/g, "");
  const b = right.replace(/\D/g, "");
  if (a.length < 10 || b.length < 10) return false;
  return a === b || a.endsWith(b) || b.endsWith(a);
}

function pickCustomer(customers: ProcessingCustomer[], attendeePhone?: string | null): string | null {
  const unique = [...new Set(customers.map((row) => row.customerE164).filter((value) => value.trim()))];
  if (unique.length === 1) return unique[0];
  if (!attendeePhone || unique.length === 0) return null;
  const matched = unique.filter((phone) => phonesMatch(phone, attendeePhone));
  return matched.length === 1 ? matched[0] : null;
}

function parseOfferEvents(raw: unknown): SlotReplayEvent[] {
  if (!Array.isArray(raw)) return [];
  const events: SlotReplayEvent[] = [];
  for (const event of raw) {
    if (!event || typeof event !== "object") continue;
    const row = event as {
      kind?: unknown;
      order?: unknown;
      at?: unknown;
      timezone?: unknown;
      slots?: unknown;
    };
    if (row.kind !== "offer") continue;
    if (typeof row.order !== "number" || typeof row.at !== "string" || !Array.isArray(row.slots)) continue;
    const slots: OfferedSlot[] = [];
    for (const slot of row.slots) {
      if (!slot || typeof slot !== "object") continue;
      const item = slot as { id?: unknown; startIso?: unknown; endIso?: unknown };
      if (typeof item.id !== "string" || typeof item.startIso !== "string" || typeof item.endIso !== "string") {
        continue;
      }
      slots.push({ id: item.id, startIso: item.startIso, endIso: item.endIso });
    }
    events.push({
      kind: "offer",
      order: row.order,
      at: row.at,
      ...(typeof row.timezone === "string" ? { timezone: row.timezone } : {}),
      slots
    });
  }
  return events;
}

function slotsFromResult(result: SmsToolResult): Array<{ startIso: string; endIso: string }> {
  if (!result.ok || !result.data || typeof result.data !== "object") return [];
  const slots = (result.data as { slots?: unknown }).slots;
  if (!Array.isArray(slots)) return [];
  const out: Array<{ startIso: string; endIso: string }> = [];
  for (const slot of slots) {
    if (!slot || typeof slot !== "object") continue;
    const row = slot as { startIso?: unknown; endIso?: unknown };
    if (typeof row.startIso === "string" && typeof row.endIso === "string") {
      out.push({ startIso: row.startIso, endIso: row.endIso });
    }
  }
  return out;
}

function timezoneFromResult(result: SmsToolResult): string | undefined {
  const timezone = (result.data as { timezone?: unknown }).timezone;
  return typeof timezone === "string" && timezone.trim() ? timezone : undefined;
}

function callerEvents(texts: CustomerText[]): SlotReplayEvent[] {
  const events: SlotReplayEvent[] = [];
  for (const text of texts) {
    const atMs = Date.parse(text.at);
    if (!text.text.trim() || !Number.isFinite(atMs)) continue;
    events.push({ kind: "caller", order: atMs, at: text.at, text: text.text });
  }
  return events;
}

export async function guardCustomerSmsBooking(
  store: SmsSlotStore,
  args: {
    businessId: string;
    attendeePhone?: string | null;
    slotId?: string | null;
    startIso: string;
    now?: Date;
  }
): Promise<SmsBookingGuard> {
  try {
    const customers = await store.listProcessingCustomers(args.businessId);
    if (!customers) return { enforce: false };
    const customer = pickCustomer(customers, args.attendeePhone);
    if (!customer) return { enforce: false };
    const [offers, texts] = await Promise.all([
      store.loadOfferEvents(args.businessId, customer),
      store.listRecentCustomerTexts(args.businessId, customer)
    ]);
    if (!offers || !texts) return { enforce: false };
    if (!offers.some((event) => event.kind === "offer" && event.slots.length > 0)) {
      return { enforce: false };
    }
    const decision = decideBookedSlot(
      [...offers, ...callerEvents(texts)],
      { slotId: args.slotId, startIso: args.startIso },
      args.now
    );
    return { enforce: true, decision };
  } catch (err) {
    logger.warn("booking-slot-sms: guard failed open", {
      businessId: args.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return { enforce: false };
  }
}

export async function rememberSmsOfferedSlots<T extends SmsToolResult>(
  store: SmsSlotStore,
  businessId: string,
  result: T,
  now: Date = new Date()
): Promise<T> {
  const rawSlots = slotsFromResult(result);
  if (rawSlots.length === 0) return result;
  try {
    const customers = await store.listProcessingCustomers(businessId);
    const customer = customers ? pickCustomer(customers, null) : null;
    const priorEvents = customer ? await store.loadOfferEvents(businessId, customer) : null;
    const priorSlots = (priorEvents ?? [])
      .filter((event): event is Extract<SlotReplayEvent, { kind: "offer" }> => event.kind === "offer")
      .flatMap((event) => event.slots);
    const stamped = stampOfferedSlots(rawSlots, priorSlots);
    const attached = attachOfferedSlotIds(result, priorSlots);
    if (!customer || !priorEvents) return attached;
    const timezone = timezoneFromResult(result);
    const offerEvent: SlotReplayEvent = {
      kind: "offer",
      order: now.getTime(),
      at: now.toISOString(),
      slots: stamped,
      ...(timezone ? { timezone } : {})
    };
    const next = [...priorEvents, offerEvent].slice(-MAX_EVENTS);
    const saved = await store.saveOfferEvents(businessId, customer, next);
    if (!saved) {
      logger.warn("booking-slot-sms: offer log was not saved", { businessId });
    }
    return attached;
  } catch (err) {
    logger.warn("booking-slot-sms: remember failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return attachOfferedSlotIds(result);
  }
}

type QueryResult = { data: unknown; error: { message: string } | null };

type QueryBuilder = PromiseLike<QueryResult> & {
  select: (columns: string) => QueryBuilder;
  eq: (column: string, value: string) => QueryBuilder;
  is: (column: string, value: null) => QueryBuilder;
  in: (column: string, values: string[]) => QueryBuilder;
  order: (column: string, options: { ascending: boolean }) => QueryBuilder;
  limit: (count: number) => QueryBuilder;
  maybeSingle: () => Promise<QueryResult>;
  upsert: (row: unknown, options: { onConflict: string }) => Promise<QueryResult>;
};

type SlotDb = {
  from: (table: string) => QueryBuilder;
};

export function supabaseSmsSlotStore(client: SlotDb): SmsSlotStore {
  return {
    async listProcessingCustomers(businessId) {
      const { data, error } = await client
        .from("sms_inbound_jobs")
        .select("customer_e164, staff_kind")
        .eq("business_id", businessId)
        .eq("status", "processing")
        .is("staff_kind", null)
        .is("deleted_at", null);
      if (error) return null;
      if (!Array.isArray(data)) return [];
      const customers: ProcessingCustomer[] = [];
      for (const row of data) {
        if (!row || typeof row !== "object") continue;
        const phone = (row as { customer_e164?: unknown }).customer_e164;
        if (typeof phone === "string" && phone.trim()) customers.push({ customerE164: phone });
      }
      return customers;
    },
    async listRecentCustomerTexts(businessId, customerE164) {
      const { data, error } = await client
        .from("sms_inbound_jobs")
        .select("created_at, payload, burst_text, last_error")
        .eq("business_id", businessId)
        .eq("customer_e164", customerE164)
        .in("status", ["processing", "done"])
        .is("staff_kind", null)
        .is("deleted_at", null)
        .order("created_at", { ascending: false })
        .limit(MAX_TEXTS);
      if (error) return null;
      if (!Array.isArray(data)) return [];
      const texts: CustomerText[] = [];
      for (const row of data) {
        if (!row || typeof row !== "object") continue;
        const record = row as JobTextRow;
        const text = smsJobCustomerText(record);
        if (!text || typeof record.created_at !== "string") continue;
        texts.push({ at: record.created_at, text });
      }
      return texts.reverse();
    },
    async loadOfferEvents(businessId, customerE164) {
      const { data, error } = await client
        .from("booking_slot_choice")
        .select("events")
        .eq("business_id", businessId)
        .eq("channel", CHANNEL)
        .eq("contact_key", customerE164)
        .maybeSingle();
      if (error) return null;
      if (!data || typeof data !== "object") return [];
      return parseOfferEvents((data as { events?: unknown }).events);
    },
    async saveOfferEvents(businessId, customerE164, events) {
      const { error } = await client.from("booking_slot_choice").upsert(
        {
          business_id: businessId,
          channel: CHANNEL,
          contact_key: customerE164,
          events,
          updated_at: new Date().toISOString()
        },
        { onConflict: "business_id,channel,contact_key" }
      );
      return !error;
    }
  };
}

/** The route's client is the untyped service client. This cast is the boundary. */
export function smsSlotStoreFromClient(client: SupabaseClient): SmsSlotStore {
  return supabaseSmsSlotStore(client as unknown as SlotDb);
}
