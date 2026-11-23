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
  type SlotReplayEvent
} from "@/lib/calendar-tools/booking-slot-choice";

const CHANNEL = "sms";
const MAX_EVENTS = 40;
const MAX_TEXTS = 20;

export type SmsToolResult = { ok: boolean; detail?: string; data?: unknown; message?: string };

type ProcessingCustomer = { customerE164: string; startedAt?: string | null };

/** A processing job older than this is a leaked claim, not the turn in flight. */
const BOOKING_SLOT_FRESH_MS = 5 * 60 * 1000;

/**
 * Clock-skew tolerance for the freshness check below. processing_started_at
 * is stamped by the database (or, in tests, by the query mock) while now is
 * captured by the app server, so a job that started a moment ago can read
 * a few milliseconds in the future when the two clocks disagree or the
 * stamp races the capture. That is skew, not a job that has not started
 * yet: without the tolerance the texter is silently filtered out and a
 * failed book's alternatives are stamped but never saved (the
 * api-rowboat-tool-call-route.test.ts:806 flake). Small next to the
 * 5-minute freshness window, and well under the 60-second future stamp
 * the tests still treat as not started.
 */
const BOOKING_SLOT_CLOCK_SKEW_MS = 5 * 1000;

const BOOKING_SLOT_CHOICE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type CustomerText = { at: string; text: string };

export type SmsSlotStore = {
  listProcessingCustomers(businessId: string): Promise<ProcessingCustomer[] | null>;
  listRecentCustomerTexts(businessId: string, customerE164: string): Promise<CustomerText[] | null>;
  loadOfferEvents(
    businessId: string,
    customerE164: string,
    channel?: string
  ): Promise<SlotReplayEvent[] | null>;
  saveOfferEvents(
    businessId: string,
    customerE164: string,
    events: SlotReplayEvent[],
    channel?: string
  ): Promise<boolean>;
};

type JobTextRow = {
  created_at?: string | null;
  payload?: unknown;
  burst_text?: string | null;
  last_error?: string | null;
};

/** Text the worker would answer, skipping bursts already folded into an anchor. */
function smsJobCustomerText(row: JobTextRow): string | null {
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

function freshProcessingCustomers(
  customers: ProcessingCustomer[],
  now: Date
): ProcessingCustomer[] {
  return customers.filter((row) => {
    const started = Date.parse(row.startedAt ?? "");
    return (
      Number.isFinite(started) &&
      now.getTime() - started >= -BOOKING_SLOT_CLOCK_SKEW_MS &&
      now.getTime() - started <= BOOKING_SLOT_FRESH_MS
    );
  });
}

/**
 * Which texter this tool call belongs to. `attendeePhone` null (find-slots
 * does not carry a phone) uses the single fresh processing job. A stale
 * job is ignored, so a leaked claim cannot attach the wrong offer log and
 * refuse a booking that was actually confirmed.
 */
function pickCustomer(
  customers: ProcessingCustomer[],
  attendeePhone: string | null | undefined,
  now: Date
): string | null {
  const fresh = freshProcessingCustomers(customers, now);
  const unique = [...new Set(fresh.map((row) => row.customerE164).filter((value) => value.trim()))];
  if (!attendeePhone) return unique.length === 1 ? unique[0] : null;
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
      text?: unknown;
      slots?: unknown;
    };
    if (typeof row.order !== "number" || typeof row.at !== "string") continue;
    if ((row.kind === "caller" || row.kind === "assistant") && typeof row.text === "string" && row.text.trim()) {
      events.push({ kind: row.kind, order: row.order, at: row.at, text: row.text });
      continue;
    }
    if (row.kind !== "offer" || !Array.isArray(row.slots)) continue;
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
  const alternatives = result.ok !== true && result.detail === "slot_unavailable";
  if (!result.ok && !alternatives) return [];
  if (!result.data || typeof result.data !== "object") return [];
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

/** Offer log plus the texter's words, or null when there is nothing to check. */
export async function smsSlotEventsForBooking(
  store: SmsSlotStore,
  args: {
    businessId: string;
    attendeePhone?: string | null;
    now?: Date;
  }
): Promise<SlotReplayEvent[] | null> {
  const now = args.now ?? new Date();
  try {
    const customers = await store.listProcessingCustomers(args.businessId);
    if (!customers) return null;
    const customer = pickCustomer(customers, args.attendeePhone, now);
    if (!customer) return null;
    const [offers, texts] = await Promise.all([
      store.loadOfferEvents(args.businessId, customer),
      store.listRecentCustomerTexts(args.businessId, customer)
    ]);
    if (!offers || !texts) return null;
    if (!offers.some((event) => event.kind === "offer" && event.slots.length > 0)) return null;
    return [...offers, ...callerEvents(texts)];
  } catch (err) {
    logger.warn("booking-slot-sms: guard failed open", {
      businessId: args.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}

/**
 * Remember the slots a find-slots or failed-book result just offered, so a
 * later book replays them. `attendeePhone` (the failed-book path, where the
 * book args carry the texter's phone) picks the texter when more than one
 * conversation is processing at once; without it, two fresh jobs mean no
 * single texter and the offer is stamped but not saved.
 */
export async function rememberSmsOfferedSlots<T extends SmsToolResult>(
  store: SmsSlotStore,
  businessId: string,
  result: T,
  now: Date = new Date(),
  attendeePhone?: string | null
): Promise<T> {
  const rawSlots = slotsFromResult(result);
  if (rawSlots.length === 0) return result;
  try {
    const customers = await store.listProcessingCustomers(businessId);
    const customer = customers ? pickCustomer(customers, attendeePhone ?? null, now) : null;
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

function supabaseSmsSlotStore(client: SlotDb): SmsSlotStore {
  return {
    async listProcessingCustomers(businessId) {
      const { data, error } = await client
        .from("sms_inbound_jobs")
        .select("customer_e164, staff_kind, processing_started_at")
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
        const startedAt = (row as { processing_started_at?: unknown }).processing_started_at;
        if (typeof phone === "string" && phone.trim()) {
          customers.push({
            customerE164: phone,
            startedAt: typeof startedAt === "string" ? startedAt : null
          });
        }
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
    async loadOfferEvents(businessId, customerE164, channel = CHANNEL) {
      const { data, error } = await client
        .from("booking_slot_choice")
        .select("events, updated_at")
        .eq("business_id", businessId)
        .eq("channel", channel)
        .eq("contact_key", customerE164)
        .maybeSingle();
      if (error) return null;
      if (!data || typeof data !== "object") return [];
      const updatedAt = (data as { updated_at?: unknown }).updated_at;
      const updatedMs = typeof updatedAt === "string" ? Date.parse(updatedAt) : Number.NaN;
      if (Number.isFinite(updatedMs) && Date.now() - updatedMs > BOOKING_SLOT_CHOICE_TTL_MS) return [];
      return parseOfferEvents((data as { events?: unknown }).events);
    },
    async saveOfferEvents(businessId, customerE164, events, channel = CHANNEL) {
      const { error } = await client.from("booking_slot_choice").upsert(
        {
          business_id: businessId,
          channel,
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

type PruneClient = {
  from: (table: string) => {
    delete: () => {
      lt: (
        column: string,
        value: string
      ) => {
        // PromiseLike, not Promise: the real service client's chain is a
        // thenable filter builder, not a full Promise, and this function
        // only awaits the result.
        select: (columns: string) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
      };
    };
  };
};

/** Drop offer logs that have not been touched in 7 days. The daily retention sweep calls this. */
export async function pruneBookingSlotChoice(client: PruneClient, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - BOOKING_SLOT_CHOICE_TTL_MS).toISOString();
  const { data, error } = await client
    .from("booking_slot_choice")
    .delete()
    .lt("updated_at", cutoff)
    .select("business_id");
  if (error) throw new Error(`pruneBookingSlotChoice: ${error.message}`);
  return Array.isArray(data) ? data.length : 0;
}
