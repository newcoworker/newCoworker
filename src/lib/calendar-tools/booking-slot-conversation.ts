/**
 * Offer log shared by website chat and Messenger.
 *
 * SMS already stores this on booking_slot_choice. These two channels used to
 * keep the menu in memory for the current turn only, so a "yes" on the next
 * turn had nothing to confirm. The row is keyed by the chat session id or
 * the Messenger conversation id and survives the turn.
 */

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  offerEventFromMenu,
  offeredMenuFromTool,
  type OfferedSlot,
  type SlotReplayEvent
} from "@/lib/calendar-tools/booking-slot-choice";
import { smsSlotStoreFromClient, type SmsSlotStore } from "@/lib/calendar-tools/booking-slot-sms";

const MAX_EVENTS = 40;

function trim(events: SlotReplayEvent[]): SlotReplayEvent[] {
  return events.length > MAX_EVENTS ? events.slice(events.length - MAX_EVENTS) : events;
}

function lastText(events: SlotReplayEvent[], kind: "caller" | "assistant"): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.kind === kind) return event.text;
  }
  return null;
}

export function appendSpokenTurn(
  events: SlotReplayEvent[],
  kind: "caller" | "assistant",
  text: string,
  now: Date
): SlotReplayEvent[] {
  const trimmed = text.trim();
  if (!trimmed || lastText(events, kind) === trimmed) return events;
  return trim([
    ...events,
    { kind, order: now.getTime(), at: now.toISOString(), text: trimmed }
  ]);
}

function priorSlots(events: SlotReplayEvent[]): OfferedSlot[] {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.kind === "offer") return event.slots;
  }
  return [];
}

/** Replace the menu when find-slots or a failed book returns a new set. */
export function appendToolOffer(
  events: SlotReplayEvent[],
  toolName: string,
  result: unknown,
  now: Date
): SlotReplayEvent[] {
  const menu = offeredMenuFromTool(toolName, result);
  if (!menu || menu.length === 0) return events;
  const rawZone = (result as { data?: { timezone?: unknown } }).data?.timezone;
  const timezone = typeof rawZone === "string" ? rawZone.trim() : "";
  return trim([
    ...events,
    offerEventFromMenu(menu, priorSlots(events), now, timezone || undefined)
  ]);
}

export type ConversationTurn = { role: string; content: string; created_at: string };

/**
 * Messenger already stores every message. Offers are the only thing that
 * history does not have, so a book merges the saved menu with the thread.
 */
export function eventsWithHistory(
  stored: SlotReplayEvent[],
  history: ConversationTurn[]
): SlotReplayEvent[] {
  const spoken: SlotReplayEvent[] = [];
  for (const row of history) {
    if (row.role !== "user" && row.role !== "assistant") continue;
    const order = Date.parse(row.created_at);
    if (!Number.isFinite(order) || !row.content.trim()) continue;
    spoken.push({
      kind: row.role === "user" ? "caller" : "assistant",
      order,
      at: row.created_at,
      text: row.content
    });
  }
  const offers = stored.filter((event) => event.kind === "offer");
  const rank = (event: SlotReplayEvent) => event.order * 2 + (event.kind === "offer" ? 0 : 1);
  return [...offers, ...spoken].sort((a, b) => rank(a) - rank(b));
}

export async function loadChannelSlotEvents(
  businessId: string,
  channel: string,
  contactKey: string,
  store?: SmsSlotStore
): Promise<SlotReplayEvent[]> {
  const db = store ?? smsSlotStoreFromClient(await createSupabaseServiceClient());
  const loaded = await db.loadOfferEvents(businessId, contactKey, channel);
  return loaded ?? [];
}

export async function saveChannelSlotEvents(
  businessId: string,
  channel: string,
  contactKey: string,
  events: SlotReplayEvent[],
  store?: SmsSlotStore
): Promise<boolean> {
  const db = store ?? smsSlotStoreFromClient(await createSupabaseServiceClient());
  return db.saveOfferEvents(businessId, contactKey, events, channel);
}
