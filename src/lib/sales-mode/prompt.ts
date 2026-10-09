/**
 * The block appended to a coworker prompt when sales mode is on.
 *
 * Rules and live facts stay whole and come first. A playbook up to the
 * storage cap rides after them in full, on a call and in a text. Anything
 * longer is shortened, with a note. Off means null, so a tenant who never
 * enables this gets a byte-identical prompt.
 */
import { findAgentToolDefinition } from "@/lib/agent-tools/registry";
import { SALES_MODE_BRAND } from "@/lib/sales-mode/brand";
import { SALES_PLAYBOOK_MAX_CHARS } from "@/lib/sales-mode/playbook";
import { approvedHqPricingBlock } from "@/lib/sales-mode/pricing";
import type { SalesModeFacts, SalesModeSurface, SalesModeToolOverride } from "@/lib/sales-mode/types";

/**
 * Room for the rules, the surface note, the tool note, and the live facts
 * (the full HQ pricing block included) on top of a saved playbook. Both
 * channels use it: the playbook is the same document on a call and in a text.
 */
const SALES_MODE_FACTS_ALLOWANCE_CHARS = 16_000;
const SALES_MODE_VOICE_MAX_CHARS = SALES_PLAYBOOK_MAX_CHARS + SALES_MODE_FACTS_ALLOWANCE_CHARS;
const SALES_MODE_SMS_MAX_CHARS = SALES_PLAYBOOK_MAX_CHARS + SALES_MODE_FACTS_ALLOWANCE_CHARS;

const TRUNCATION_NOTE =
  "\n\n[... playbook shortened for prompt size. The rules and live facts above still apply. ...]";

function isSalesToolEnabled(
  overrides: readonly SalesModeToolOverride[],
  agentKey: "voice" | "sms",
  toolKey: string
): boolean {
  const found = findAgentToolDefinition(agentKey, toolKey);
  if (!found) return false;
  const row = overrides.find((item) => item.agent_key === agentKey && item.tool_key === toolKey);
  return row ? row.enabled : found.tool.defaultEnabled;
}

/** Both calendar tools must be on. One without the other cannot book. */
export function calendarBookingEnabled(
  overrides: readonly SalesModeToolOverride[],
  agentKey: "voice" | "sms"
): boolean {
  return (
    isSalesToolEnabled(overrides, agentKey, "calendar_find_slots") &&
    isSalesToolEnabled(overrides, agentKey, "calendar_book_appointment")
  );
}

function surfaceNote(surface: SalesModeSurface): string {
  if (surface === "voice_inbound") {
    return (
      "This is an inbound call. They called you. Do not open as if you dialed them, and do not ask 'is this [name]?' as a cold opener. " +
      "Greet them, let them say why they called, then follow the framework."
    );
  }
  if (surface === "voice_outbound") {
    return (
      "This is an outbound call you placed. The playbook's outbound opening applies. " +
      "If a flow script is also in this prompt, follow that script for what to collect and who to hand them to. " +
      "Use sales mode only where it does not contradict that script or the live facts."
    );
  }
  return (
    "This is a text conversation. Keep messages short. Do not use spoken stage directions. " +
    "Your reply is the text. There is no warm transfer over text."
  );
}

function toolNote(surface: SalesModeSurface, facts: SalesModeFacts): string {
  if (surface === "sms") {
    const pay = facts.isHq
      ? " send_signup_payment_link is only for someone who already finished the signup questionnaire and is asking how to pay. Otherwise put the signup page URL in your reply."
      : "";
    const calendar =
      facts.smsBooks && facts.bookingUrl
        ? "send the public booking link from live facts and let them pick their own time. Do not book a slot yourself over text. "
        : "calendar_find_slots and calendar_book_appointment only if live facts say booking is on for text. ";
    return (
      "Tools on text: " +
      calendar +
      "notify_team is how you brief the team and how you record an opt-out. Put the internal summary in the message." +
      pay
    );
  }
  return (
    "Tools on this call: text a link with send_follow_up_sms (omit toE164 to text the caller). " +
    "Book with calendar_find_slots, then calendar_book_appointment, only if live facts say booking is on for phone. " +
    "Brief the team with notify_team, and put the internal summary in the message. " +
    "Save their name, email, and reason with capture_caller_details when they give them. " +
    "transfer_to_owner only if live facts say a warm transfer is available. If it is not, do not call it and do not pretend you transferred."
  );
}

function bookingInstruction(
  surface: SalesModeSurface,
  books: boolean,
  bookingUrl: string | null
): string {
  if (!books) {
    return "Do not offer a time, a calendar link, or a booked appointment. Qualify them and hand off with notify_team.";
  }
  // Over text the lead picks the slot. A call still offers real openings.
  if (surface === "sms" && bookingUrl) {
    return "Send the public booking link and let them pick their own time. Do not offer a time or book a slot yourself over text.";
  }
  return "You may offer a time and book it with the calendar tools. A time is not booked until the book tool succeeds.";
}

function liveFacts(surface: SalesModeSurface, facts: SalesModeFacts): string {
  const books = surface === "sms" ? facts.smsBooks : facts.voiceBooks;
  const channel = surface === "sms" ? "text" : "phone";
  const lines = [
    "LIVE FACTS (these override the playbook when they disagree):",
    `Calendar booking on this ${channel} channel: ${books ? "ON" : "OFF"}.`,
    bookingInstruction(surface, books, facts.bookingUrl),
    facts.bookingUrl && books
      ? `Public booking link: ${facts.bookingUrl}`
      : "Do not invent a booking link.",
    surface === "sms"
      ? "Warm transfer is not available over text. If they want a person, notify_team and offer the real next step."
      : facts.warmTransfer
        ? "Warm transfer: AVAILABLE. If they ask for a person now, use transfer_to_owner. If nobody answers, say the team is tied up and offer the real next step, then notify_team."
        : "Warm transfer: NOT AVAILABLE. Do not pretend to transfer. Say the team is not on the line, offer the real next step, and notify_team."
  ];
  if (facts.isHq) {
    lines.push(approvedHqPricingBlock(surface === "sms" ? "full" : "compact"));
  } else {
    lines.push(
      "Pricing: do not quote a price, a discount, or a {brand} plan. A price is allowed only when it is already written in this business's knowledge. If it is not, say you do not want to give the wrong number and offer to have the team follow up.",
      "Do not text a {brand} signup link."
    );
    const site = facts.websiteUrl?.trim();
    if (site) lines.push(`Website you may text: ${site}`);
  }
  return lines.join("\n").replaceAll("{brand}", SALES_MODE_BRAND);
}

function rules(): string {
  return [
    "SALES MODE IS ON.",
    "This is a decision framework, not a script to read aloud.",
    "It overrides the usual instruction not to say you are AI. You are this business's AI coworker, and saying so is honest. Never claim to be a human. Never say you are a receptionist robot or a language model.",
    "Never invent functionality, integrations, pricing, discounts, customer results, or urgency. Never pressure. Never keep selling after an opt-out.",
    "Ask one question at a time. Do not offer both a signup and a demo in the opening.",
    surfaceAgnosticOptOut()
  ].join(" ");
}

function surfaceAgnosticOptOut(): string {
  return (
    "Opt-out: if they say stop, take me off your list, do not contact me, or remove me, stop immediately. " +
    "Say you will mark it. Do not ask why, pitch, offer a next step, or send a link. " +
    "notify_team so the team records it. There is no separate voice do-not-call tool. On text, STOP is already honored by the platform."
  );
}

/**
 * Prompt block, or null when sales mode is off.
 * Rules and live facts stay whole. A playbook at the storage cap is kept
 * whole. A longer one is shortened into the leftover room.
 */
export function composeSalesModePrompt(input: {
  enabled: boolean;
  playbook: string;
  facts: SalesModeFacts;
  surface: SalesModeSurface;
}): string | null {
  if (!input.enabled) return null;
  const cap = input.surface === "sms" ? SALES_MODE_SMS_MAX_CHARS : SALES_MODE_VOICE_MAX_CHARS;
  const head = [
    rules(),
    surfaceNote(input.surface),
    toolNote(input.surface, input.facts),
    liveFacts(input.surface, input.facts)
  ].join("\n\n");
  const playbook = input.playbook.trim();
  if (!playbook) return head;
  // Never spend the playbook's own cap on the rules and facts. Shrink it
  // only when those facts themselves crowd the ceiling.
  const room = Math.min(
    SALES_PLAYBOOK_MAX_CHARS,
    cap - head.length - TRUNCATION_NOTE.length - 2
  );
  if (room < 200 || playbook.length <= room) {
    const body = room < 200 ? "" : playbook;
    return body ? `${head}\n\nPLAYBOOK:\n${body}` : head;
  }
  return `${head}\n\nPLAYBOOK:\n${playbook.slice(0, room).trimEnd()}${TRUNCATION_NOTE}`;
}
