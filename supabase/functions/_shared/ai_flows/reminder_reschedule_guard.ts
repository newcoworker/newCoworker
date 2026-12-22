/**
 * Shared reminder reschedule guard (NCPO-132).
 *
 * Problem shape (KYP, Dec 22 2026): the owner texted the invitee a
 * per-booking Calendly reschedule link asking to move the call, and the
 * calendar event_start reminder still sent for the original time. The
 * invitee then rebooked a new event, whose own reminder must still send.
 *
 * The guard decides, once per recipient, whether an appointment reminder
 * for THIS booking is superseded by an earlier reschedule or cancel
 * signal tied to THIS booking. It is pure: callers (the ai-flow-worker
 * event_start gate and the booking-page reminder sweep) inject the
 * lookups, and a lookup failure is the caller's fail-open path (send the
 * reminder, log a warning). A hit SKIPS the customer send, it never
 * holds or parks anything.
 *
 * Signals, all inside the window (after the booking was made, before the
 * reminder decision):
 *   A. A per-booking reschedule/cancel/manage link for this booking
 *      (extracted from the trigger windowText, or the booking-page
 *      manage token) appears in an outbound SMS or email to the invitee,
 *      including through a resolved sms_links short link. Generic
 *      user/event-type booking links never count, they are not tied to
 *      this booking. The booking system's own confirmation/reminder
 *      mail (source booking_reminder) and owner notifications never
 *      count either: the confirmation always carries the manage link,
 *      so counting it would hold every reminder. Every other source
 *      counts, including an ai_flow send that carried the link.
 *   B. The booking ledger row is cancelled (cancelled_at set), or a
 *      calendar event_canceled run exists for this event. No calendar
 *      provider API calls.
 *   C. A human-source outbound message (owner surfaces only, never
 *      ai_flow / agent_offer / booking_reminder / notification) says
 *      the business itself is moving or cancelling, with no conditional
 *      framing. Conditional confirmations ("need to reschedule? use
 *      this link") never count. Signal C needs a real booking anchor;
 *      without one it is skipped entirely.
 *
 * Anchor: when the booking was made, the earliest event_created run for
 * this event or the booking ledger row's created_at. With no anchor,
 * signal A falls back to starts_at minus 30 days (the link id still
 * ties it to this booking) and signal C is skipped.
 *
 * Superseded: a human confirmation of this appointment after the match
 * means send normally, except a cancelled booking (signal B): a later
 * "see you" or "looking forward" never revives a booking whose
 * cancelled_at is still set. A later booking for the same attendee also
 * supersedes a phrase-only (signal C) match, which may have been about
 * a prior appointment, and a later booking for the same start slot. A
 * later rebooking does NOT supersede a link-tied match for this
 * booking: that rebooking is the reschedule happening, and the original
 * reminder is exactly the stale send this guard exists to stop. The new
 * booking's own reminder is evaluated against its own links and anchor,
 * so it still sends.
 *
 * Known tradeoff: if the customer replies to keep the original time
 * after the link was sent, the reminder is still held. The owner is
 * notified once so they can follow up.
 */
import { normalizeE164 } from "../normalize_e164.ts";

/** Skip reason recorded on reminder steps held for a reschedule request. */
export const REMINDER_RESCHEDULE_SKIP = "reminder_superseded_by_reschedule_request";
/** Skip reason recorded on reminder steps held for a cancellation. */
export const REMINDER_CANCELLED_SKIP = "reminder_superseded_by_cancelled";
/** system_logs event written once per held recipient. */
export const REMINDER_HELD_LOG_EVENT = "ai_flow_reminder_held_reschedule_requested";
/** Marker var prefix: one decision per recipient (`<prefix>:<recipient>`). */
export const REMINDER_GUARD_MARKER_VAR = "__reminder_reschedule_guard";
/** Signal A lookback when no booking anchor is known. */
export const REMINDER_GUARD_FALLBACK_WINDOW_MS = 30 * 24 * 60 * 60_000;

export type ReminderGuardKind = "reschedule" | "cancelled";
export type ReminderGuardSignal =
  | "per_booking_link"
  | "cancelled_booking"
  | "human_move_request";

export type ReminderGuardDecision =
  | { action: "send" }
  | {
      action: "skip";
      skipReason: typeof REMINDER_RESCHEDULE_SKIP | typeof REMINDER_CANCELLED_SKIP;
      signal: ReminderGuardSignal;
      kind: ReminderGuardKind;
      /** The outbound message id, booking row id, or run id that matched. */
      matchedId: string;
      matchedAt: string;
    };

export type ReminderGuardMessage = {
  id: string;
  channel: "sms" | "email";
  source: string;
  body: string;
  createdAt: string;
  toPhone?: string | null;
  toEmail?: string | null;
  /** Original URLs behind sms_links short links in the body. */
  resolvedUrls?: string[];
};

export type ReminderGuardLaterBooking = {
  id: string;
  eventId: string | null;
  createdAt: string;
  startAt?: string | null;
};

export type ReminderGuardInput = {
  /** Calendar trigger text; carries the per-booking links when present. */
  windowText: string;
  /** Booking-page manage token, when the caller knows it directly. */
  manageToken?: string | null;
  eventId?: string | null;
  startsAt: string;
  nowIso: string;
  /** When the booking was made, or null when unknown. */
  anchorIso: string | null;
  inviteePhone?: string | null;
  inviteeEmail?: string | null;
  /** Signal B: ledger cancelled_at or the event_canceled run's time. */
  cancelledAt?: string | null;
  cancelledId?: string | null;
  messages: ReminderGuardMessage[];
  laterBookings: ReminderGuardLaterBooking[];
};

/**
 * Human SMS sources for signal C: owner surfaces only. mcp_chatgpt is
 * the same owner-initiated MCP send as mcp, through ChatGPT.
 */
export const REMINDER_GUARD_HUMAN_SMS_SOURCES: ReadonlySet<string> = new Set([
  "mcp",
  "mcp_chatgpt",
  "owner_manual",
  "dashboard_chat",
  "owner_scheduled"
]);

/** Human email sources for signal C: owner surfaces only. */
export const REMINDER_GUARD_HUMAN_EMAIL_SOURCES: ReadonlySet<string> = new Set([
  "owner_mailbox",
  "tenant_mailbox_outbound",
  "dashboard_chat"
]);

/**
 * Sources whose per-booking link never counts for signal A: the booking
 * system's own confirmation/reminder mail always carries the manage
 * link, and owner notifications are addressed to the owner, not the
 * invitee.
 */
const LINK_EXCLUDED_SOURCES: ReadonlySet<string> = new Set([
  "booking_reminder",
  "notification",
  "owner_notify",
  "owner_alert"
]);

export type PerBookingLink = {
  url: string;
  /** The per-booking id/token segment; a body containing it matches. */
  id: string;
  kind: ReminderGuardKind;
};

const URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;

/** Ordinary words that are never a per-booking id on their own. */
const GENERIC_LINK_SEGMENTS: ReadonlySet<string> = new Set([
  "appointment",
  "appointments",
  "booking",
  "calendar",
  "cancel",
  "cancellation",
  "cancellations",
  "change",
  "confirm",
  "confirmation",
  "manage",
  "manage_booking_page",
  "reschedule",
  "rescheduling",
  "reschedulings"
]);

/**
 * Whether a URL segment looks like a per-booking id (a UUID, a numeric
 * id, mixed alphanumeric, or a long mixed-case / underscored token)
 * rather than an ordinary word. Only id-shaped segments may match a
 * message by bare substring; a generic segment such as "reschedule"
 * appears in ordinary prose, so a link carrying one matches by its
 * exact URL only.
 */
function isIdShapedSegment(segment: string): boolean {
  if (segment.length < 6) return false;
  if (GENERIC_LINK_SEGMENTS.has(segment.toLowerCase())) return false;
  if (/^\d+$/.test(segment)) return true;
  if (/\d/.test(segment) && /[a-z]/i.test(segment)) return true;
  return (
    segment.length >= 16 &&
    ((/[a-z]/.test(segment) && /[A-Z]/.test(segment)) || segment.includes("_"))
  );
}

/** The substring-match id for a link segment, or the exact URL. */
function linkIdForSegment(url: string, segment: string): string {
  return isIdShapedSegment(segment) ? segment : url;
}
const TRAILING_PUNCT_RE = /[.,;:!?]+$/;

function trimUrl(raw: string): string {
  return raw.replace(TRAILING_PUNCT_RE, "");
}

/**
 * Classify one URL as a per-booking reschedule/cancel/manage link.
 * `labelledKind` is set when the trigger text labelled the line
 * ("reschedule link: ..." / "cancel link: ..."), which ties even an
 * unrecognized provider URL to this booking. Generic booking links
 * (calendly.com/<user>/<event-type>, a bare booking page) return null.
 */
function classifyPerBookingLink(
  rawUrl: string,
  labelledKind: ReminderGuardKind | null
): PerBookingLink | null {
  const url = trimUrl(rawUrl);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
  const lower = segments.map((s) => s.toLowerCase());
  const host = parsed.hostname.toLowerCase();
  const kindFor = (segment: string): ReminderGuardKind =>
    segment.startsWith("cancel") ? "cancelled" : "reschedule";
  // Calendly per-invitee links: /reschedulings/<id>, /cancellations/<id>.
  if (
    (host === "calendly.com" || host.endsWith(".calendly.com")) &&
    (lower[0] === "reschedulings" || lower[0] === "cancellations") &&
    segments[1] !== undefined &&
    segments[1].length >= 6
  ) {
    return { url, id: linkIdForSegment(url, segments[1]), kind: kindFor(lower[0]) };
  }
  // Booking-page manage link: /book/manage/<token>.
  const manageAt = lower.indexOf("manage");
  if (
    manageAt > 0 &&
    lower[manageAt - 1] === "book" &&
    segments[manageAt + 1] !== undefined &&
    segments[manageAt + 1].length >= 6
  ) {
    return { url, id: linkIdForSegment(url, segments[manageAt + 1]), kind: "reschedule" };
  }
  // Other providers: a reschedule/cancel/manage segment followed by a
  // per-booking id segment.
  for (let i = 0; i < lower.length; i += 1) {
    const segment = lower[i];
    if (
      (segment === "reschedule" ||
        segment === "rescheduling" ||
        segment === "cancel" ||
        segment === "cancellation" ||
        segment === "manage") &&
      segments[i + 1] !== undefined &&
      segments[i + 1].length >= 6
    ) {
      return { url, id: linkIdForSegment(url, segments[i + 1]), kind: kindFor(segment) };
    }
  }
  if (labelledKind !== null) {
    const last = segments[segments.length - 1];
    return {
      url,
      id: last !== undefined ? linkIdForSegment(url, last) : url,
      kind: labelledKind
    };
  }
  return null;
}

/**
 * Every per-booking link tied to this booking: labelled and unlabelled
 * links in the trigger windowText, plus the booking-page manage token
 * when the caller knows it. Deduped by kind and id.
 */
export function extractPerBookingLinks(
  windowText: string,
  manageToken?: string | null
): PerBookingLink[] {
  const out: PerBookingLink[] = [];
  const seen = new Set<string>();
  const add = (link: PerBookingLink | null): void => {
    if (link === null) return;
    const key = `${link.kind}:${link.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(link);
  };
  for (const line of windowText.split("\n")) {
    const label = /^\s*(reschedule|cancel)\s+link\s*:/i.exec(line);
    const labelledKind: ReminderGuardKind | null =
      label === null ? null : label[1].toLowerCase() === "cancel" ? "cancelled" : "reschedule";
    for (const match of line.matchAll(URL_RE)) {
      add(classifyPerBookingLink(match[0], labelledKind));
    }
  }
  const token = (manageToken ?? "").trim();
  if (token.length >= 6) {
    add({ url: `/book/manage/${token}`, id: token, kind: "reschedule" });
  }
  return out;
}

/**
 * The per-booking link a message carries, by exact URL or by the
 * per-booking id alone (a bare-domain paste, a different host, or a
 * resolved short link all still tie to this booking). Null when the
 * message carries no link for this booking.
 */
export function messagePerBookingLink(
  message: Pick<ReminderGuardMessage, "body" | "resolvedUrls">,
  links: PerBookingLink[]
): PerBookingLink | null {
  const haystacks = [message.body, ...(message.resolvedUrls ?? [])];
  for (const link of links) {
    if (haystacks.some((h) => h.includes(link.url) || h.includes(link.id))) {
      return link;
    }
  }
  return null;
}

/** Short-link codes (`/s/<code>`) embedded in a message body. */
export function smsShortLinkCodes(body: string): string[] {
  const codes: string[] = [];
  for (const match of body.matchAll(/\/s\/([a-z2-7]{8})\b/g)) {
    if (!codes.includes(match[1])) codes.push(match[1]);
  }
  return codes;
}

/**
 * Hypothetical move framing in one clause: "if you need to reschedule",
 * "in case you want to cancel", "should you need a new time". A genuine
 * late-notice statement that merely contains "if" ("if it is okay, we
 * need to move our call") is not hypothetical: the comma ends the
 * clause, and the move statement stands on its own.
 */
const HYPOTHETICAL_MOVE_RE =
  /\b(if|in case|whenever|anytime)\s+(you|we|i)?\s*(need|want|wish|would like|like|prefer|have) to (move|reschedule|cancel|postpone|change|shift)\b|\bshould you (need|want|wish|have) to (move|reschedule|cancel|postpone|change|shift)\b|\bif\b[^,;:]*\byou (need|want|wish|would like|like|prefer|have) to (move|reschedule|cancel|postpone|change|shift)\b|\b(if|in case)\s+(you\s+)?(need|want) (a )?(new|different) (time|day)\b|\bif\b[^,;:]*\b(rescheduling|cancelling|canceling|moving) (is|would be) (easier|better|needed|necessary)\b|\bif\b[^.!?]*\b(we|i) can (move|reschedule|cancel|postpone|change|shift)\b|\bif\b[^.!?]*\b(doesn't work|does not work|isn't good|is not good|inconvenient|better for you|easier for you)\b[^.!?]*\bplease (move|reschedule|cancel|postpone)\b|\bplease (move|reschedule|cancel|postpone)\b[^.!?]*\bif\b[^.!?]*\b(doesn't work|does not work|need|want|prefer|better|easier)\b|\bif\b[^.!?]*\b(feel free to|you can|just) (move|reschedule|cancel|postpone)\b/;
const CANCEL_VERB_RE = /\b(cancel|cancelling|canceling|cancelled|canceled)\b/;
const RESCHEDULE_VERB_RE =
  /\b(move|moving|moved|reschedule|rescheduling|rescheduled|postpone|postponing|postponed|push back|shift|shifting|shifted)\b/;

/**
 * Conditional framing in one sentence: a hypothetical offer to move or
 * cancel ("if you need to reschedule", "need to reschedule?", "reply to
 * cancel"), never a statement that the business is moving it.
 */
function isConditionalSentence(sentence: string): boolean {
  if (HYPOTHETICAL_MOVE_RE.test(sentence)) return true;
  if (/\b(want|wish|like|prefer) to (move|reschedule|cancel|postpone|change)\b/.test(sentence)) {
    return true;
  }
  if (/^\s*(need|want) to (move|reschedule|cancel|postpone|change)\b[^.!]*\?$/.test(sentence)) {
    return true;
  }
  if (/\breply\b[^.!?]*\bto (reschedule|cancel)\b/.test(sentence)) return true;
  if (/\bto (reschedule|cancel|move|change)\b[^.!?]*\b(click|tap|use|visit|follow)\b/.test(sentence)) {
    return true;
  }
  return false;
}

const NEGATION_RE =
  /\b(no need|not|never|don't|do not|won't|will not|isn't|aren't|unable)\b/;
// Strong move verbs only: a generic "change" (of venue, of plans)
  // elsewhere in the sentence must not defeat a negated reschedule.
const MOVE_WORD_RE =
  /\b(move|moving|moved|reschedule|rescheduling|rescheduled|cancel|cancelling|canceling|cancelled|canceled|postpone|postponing|postponed|shift|shifting|shifted)\b/g;

/**
 * Negated move in one sentence ("no need to cancel, see you Tuesday").
 * Every strong move word must carry a negation earlier in its own
 * clause (clauses split at comma/semicolon/colon/and/but), however
 * far back in that clause ("we are not at this time going to
 * reschedule"). A negation never hides a real move in a later clause
 * ("I am not able to keep our time and need to reschedule" counts),
 * and a generic "change" elsewhere never defeats the negation.
 */
function isNegatedMoveSentence(sentence: string): boolean {
  const verbs = [...sentence.matchAll(MOVE_WORD_RE)];
  if (verbs.length === 0) return false;
  return verbs.every((verb) => {
    const before = sentence.slice(0, verb.index);
    const clauseStart = Math.max(
      before.lastIndexOf(","),
      before.lastIndexOf(";"),
      before.lastIndexOf(":"),
      before.lastIndexOf(" and "),
      before.lastIndexOf(" but ")
    );
    const words = before
      .slice(clauseStart + 1)
      .trim()
      .split(/\s+/)
      .filter((word) => word.length > 0);
    return NEGATION_RE.test(words.join(" "));
  });
}

const HUMAN_MOVE_PATTERNS: RegExp[] = [
  // "we need to move", "I have to cancel", "we are rescheduling"
  /\b(we|i|our team|the team)\b[^,;:]*\b(move|moving|reschedule|rescheduling|cancel|cancelling|canceling|postpone|postponing|push back|shift|shifting)\b/,
  // "we moved your call", "I cancelled our meeting"
  /\b(we|i) (moved|rescheduled|cancelled|canceled|postponed|shifted)\b/,
  // "your appointment has been cancelled", "our call needs to move"
  /\b(your|our|the) (appointment|call|meeting|booking|session|visit|consultation)\b[^,;:]*\b(moved|rescheduled|cancelled|canceled|postponed|needs to move|has to move|must move|will move|is cancelled|is canceled)\b/,
  // "please reschedule", "please pick a new time"
  /\bplease (reschedule|cancel|move|postpone|pick a new|choose a new|book a new|select a new)\b/,
  // "can we move our call", "could you reschedule"
  /\b(can|could|would) (we|you) (please )?(move|reschedule|cancel|postpone|push|shift)\b/,
  // "let's move it to Friday"
  /\blet's (move|reschedule|cancel|postpone|push|shift)\b/,
  // "you need to reschedule", "we have to cancel"
  /\b(you|we|i) (need|have|has|had) to (move|reschedule|cancel|postpone|push back|shift)\b/,
  // Subjectless owner text: "need to move our call to Friday"
  /^\s*(need|have) to (move|reschedule|cancel|postpone|push back|shift)\b/,
  // "moving your appointment to Thursday"
  /\b(moving|rescheduling|cancelling|canceling|postponing) (your|our|the) (appointment|call|meeting|booking|session|visit)\b/
];

/**
 * Signal C phrase check: the business itself moves or cancels, in a
 * non-conditional, non-negated sentence. Returns the kind, or null.
 * Sentence-level, so a confirmation carrying a conditional reschedule
 * offer in one sentence and a real move statement in another still
 * counts for the real statement.
 */
export function humanMoveRequestKind(body: string): ReminderGuardKind | null {
  const normalized = body.toLowerCase().replace(/[\u2018\u2019]/g, "'");
  for (const raw of normalized.split(/(?<=[.!?])\s+|\n+/)) {
    const sentence = raw.trim();
    if (sentence.length === 0) continue;
    if (isConditionalSentence(sentence)) continue;
    if (isNegatedMoveSentence(sentence)) continue;
    if (!HUMAN_MOVE_PATTERNS.some((pattern) => pattern.test(sentence))) continue;
    return CANCEL_VERB_RE.test(sentence) && !RESCHEDULE_VERB_RE.test(sentence)
      ? "cancelled"
      : "reschedule";
  }
  return null;
}

const CONFIRMATION_RE =
  /\b(confirmed|confirming|still on|see you|locked in|all set|you're booked|you are booked|appointment is set|call is set|meeting is set|looking forward to (seeing|meeting|talking|our|it))\b/;

/**
 * A human confirmation of the appointment ("confirmed for Tuesday",
 * "see you then"), with no move or cancel statement in the same
 * message. Conditional offers are not confirmations of a move, and a
 * message that itself asks to move never supersedes.
 */
export function isHumanConfirmation(body: string): boolean {
  if (humanMoveRequestKind(body) !== null) return false;
  const normalized = body.toLowerCase().replace(/[\u2018\u2019]/g, "'");
  return CONFIRMATION_RE.test(normalized);
}

/** Whether a message source is a human owner surface for its channel. */
export function isHumanGuardSource(channel: "sms" | "email", source: string): boolean {
  return channel === "sms"
    ? REMINDER_GUARD_HUMAN_SMS_SOURCES.has(source)
    : REMINDER_GUARD_HUMAN_EMAIL_SOURCES.has(source);
}

export type InviteeContactPair = {
  phone: string | null;
  email: string | null;
};

export type InviteeIdentity = {
  phones: string[];
  emails: string[];
  organizerEmail: string | null;
  /**
   * Phone/email pairs known to belong to one person: the Calendly
   * invitee lines pair together, attendee lines carry email only.
   * Multi-guest runs use the pairs so one guest's email is never
   * attached to another guest's phone.
   */
  pairs: InviteeContactPair[];
};

function normalizeEmail(raw: string | null | undefined): string | null {
  const email = (raw ?? "").trim().toLowerCase();
  return email.includes("@") ? email : null;
}

/**
 * Invitee identity carried by the calendar trigger text: Calendly
 * invitee lines, attendee lines, and the organizer (never the
 * invitee). Phones are normalized to E.164, emails lowercased.
 */
export function inviteeIdentityFromWindowText(windowText: string): InviteeIdentity {
  const phones: string[] = [];
  const emails: string[] = [];
  const attendeeEmails: string[] = [];
  let inviteePhone: string | null = null;
  let inviteeEmail: string | null = null;
  let organizerEmail: string | null = null;
  const addEmail = (raw: string): void => {
    const email = raw.trim().toLowerCase();
    if (email.includes("@") && !emails.includes(email)) emails.push(email);
  };
  for (const line of windowText.split("\n")) {
    const trimmed = line.trim();
    const lower = trimmed.toLowerCase();
    if (lower.startsWith("invitee email:")) {
      const email = normalizeEmail(trimmed.slice("invitee email:".length));
      if (email !== null && inviteeEmail === null) inviteeEmail = email;
      addEmail(trimmed.slice("invitee email:".length));
    } else if (lower.startsWith("invitee phone:")) {
      const phone = normalizeE164(trimmed.slice("invitee phone:".length).trim());
      if (phone !== null && inviteePhone === null) inviteePhone = phone;
      if (phone !== null && !phones.includes(phone)) phones.push(phone);
    } else if (lower.startsWith("attendee:")) {
      const match = /[^\s<>,;]+@[^\s<>,;]+/.exec(trimmed);
      if (match !== null) {
        addEmail(match[0]);
        const email = match[0].toLowerCase();
        if (!attendeeEmails.includes(email)) attendeeEmails.push(email);
      }
    } else if (lower.startsWith("organizer:")) {
      const match = /[^\s<>,;]+@[^\s<>,;]+/.exec(trimmed);
      organizerEmail = match === null ? null : match[0].toLowerCase();
    }
  }
  const pairs: InviteeContactPair[] = [];
  if (inviteePhone !== null || inviteeEmail !== null) {
    pairs.push({ phone: inviteePhone, email: inviteeEmail });
  }
  for (const email of attendeeEmails) {
    if (email !== inviteeEmail) pairs.push({ phone: null, email });
  }
  return {
    phones,
    emails: emails.filter((email) => email !== organizerEmail),
    organizerEmail,
    pairs
  };
}

/**
 * The invitee contact for one recipient: the recipient's own channel
 * plus the other channel only when it is paired with the recipient
 * (a known phone/email pair for the same person), or when there is a
 * single known phone and a single known email and the recipient is
 * that phone/email. In a multi-guest run an SMS recipient never
 * inherits the first collected email, and an email recipient never
 * inherits the first collected phone; unpaired, the other channel
 * stays unset so lookups never run against another guest.
 */
export function resolveInviteeContact(args: {
  recipientPhone?: string | null;
  recipientEmail?: string | null;
  pairs: InviteeContactPair[];
  knownPhones: string[];
  knownEmails: string[];
}): { phone: string | null; email: string | null } {
  let phone = normalizeE164(args.recipientPhone ?? undefined);
  let email = normalizeEmail(args.recipientEmail);
  const knownPhones = args.knownPhones
    .map((raw) => normalizeE164(raw))
    .filter((value): value is string => value !== null);
  const knownEmails = args.knownEmails
    .map((raw) => normalizeEmail(raw))
    .filter((value): value is string => value !== null);
  const pairs = args.pairs.map((pair) => ({
    phone: normalizeE164(pair.phone ?? undefined),
    email: normalizeEmail(pair.email)
  }));
  if (phone !== null && email === null) {
    const pair = pairs.find(
      (candidate) =>
        candidate.phone === phone &&
        candidate.email !== null &&
        (knownEmails.length === 0 || knownEmails.includes(candidate.email))
    );
    if (pair !== undefined) {
      email = pair.email;
    } else if (
      knownEmails.length === 1 &&
      (knownPhones.length === 0 || (knownPhones.length === 1 && knownPhones[0] === phone))
    ) {
      email = knownEmails[0];
    }
  }
  if (email !== null && phone === null) {
    const pair = pairs.find(
      (candidate) =>
        candidate.email === email &&
        candidate.phone !== null &&
        (knownPhones.length === 0 || knownPhones.includes(candidate.phone))
    );
    if (pair !== undefined) {
      phone = pair.phone;
    } else if (
      knownPhones.length === 1 &&
      (knownEmails.length === 0 || (knownEmails.length === 1 && knownEmails[0] === email))
    ) {
      phone = knownPhones[0];
    }
  }
  return { phone, email };
}

/**
 * Whether a calendar_booking_dedupe row belongs to this recipient, by
 * the identity the row carries: attendee_key (phone:<e164> or
 * email:<address>) or attendee_email. A multi-guest event has one row
 * per guest, so another guest's cancelled_at must never hold this
 * recipient's reminder.
 */
export function bookingRowMatchesRecipient(
  row: { attendeeKey?: string | null; attendeeEmail?: string | null },
  phone?: string | null,
  email?: string | null
): boolean {
  const recipientPhone = normalizeE164(phone ?? undefined);
  const recipientEmail = normalizeEmail(email);
  const key = (row.attendeeKey ?? "").trim();
  if (
    recipientPhone !== null &&
    key.startsWith("phone:") &&
    normalizeE164(key.slice("phone:".length)) === recipientPhone
  ) {
    return true;
  }
  if (recipientEmail !== null) {
    if (key.toLowerCase() === `email:${recipientEmail}`) return true;
    if (normalizeEmail(row.attendeeEmail) === recipientEmail) return true;
  }
  return false;
}

/**
 * Whether a run dedupe key is the calendar poller's event_start key
 * for this event: `cal:<eventId>:<startIso>`, optionally with the
 * per-guest suffix `:guest:<email>`. The event_created key
 * (`cal:<eventId>`), the event_end key (`:end:` segment), and the
 * event_canceled key (`:cancelled` suffix) never match, so those runs
 * are unchanged by the guard. Without a known event id and start, the
 * shape alone decides: a `cal:` key whose remainder parses as a start
 * time and carries no end/cancelled marker.
 */
export function isEventStartDedupeKey(
  dedupeKey: string,
  eventId?: string | null,
  startsAt?: string | null
): boolean {
  const id = (eventId ?? "").trim();
  const start = (startsAt ?? "").trim();
  if (id.length > 0 && start.length > 0) {
    const base = `cal:${id}:${start}`;
    return dedupeKey === base || dedupeKey.startsWith(`${base}:guest:`);
  }
  if (!dedupeKey.startsWith("cal:")) return false;
  const rest = dedupeKey.slice("cal:".length);
  if (rest.includes(":end:") || rest.includes(":cancelled")) return false;
  const guestAt = rest.indexOf(":guest:");
  const core = guestAt >= 0 ? rest.slice(0, guestAt) : rest;
  const firstColon = core.indexOf(":");
  if (firstColon <= 0) return false;
  return Number.isFinite(Date.parse(core.slice(firstColon + 1)));
}

/** Per-recipient decision marker var name. */
export function reminderGuardMarkerVar(recipientKey: string): string {
  return `${REMINDER_GUARD_MARKER_VAR}:${recipientKey}`;
}

/**
 * Owner notice wording for a held reminder, shared by both callers so
 * the owner reads the same explanation either way.
 */
export function reminderHeldOwnerMessage(args: {
  who: string;
  kind: ReminderGuardKind;
  startsAtLabel?: string | null;
}): string {
  const when =
    args.startsAtLabel !== null && args.startsAtLabel !== undefined && args.startsAtLabel.length > 0
      ? ` (${args.startsAtLabel})`
      : "";
  const why =
    args.kind === "cancelled"
      ? "the booking was cancelled"
      : "a reschedule was already requested for this booking";
  return (
    `Reminder held for ${args.who}${when}: ${why}, so the appointment ` +
    "reminder was not sent. Follow up with them if the original time " +
    "still stands."
  );
}

type Candidate = {
  signal: ReminderGuardSignal;
  kind: ReminderGuardKind;
  matchedId: string;
  matchedAtMs: number;
  matchedAt: string;
};

function recipientMatches(
  message: ReminderGuardMessage,
  inviteePhone: string | null,
  inviteeEmail: string | null
): boolean {
  if (inviteePhone === null && inviteeEmail === null) return true;
  const toPhone = normalizeE164(message.toPhone ?? undefined);
  const toEmail = (message.toEmail ?? "").trim().toLowerCase();
  if (toPhone === null && toEmail.length === 0) return true;
  if (inviteePhone !== null && toPhone === inviteePhone) return true;
  return inviteeEmail !== null && toEmail === inviteeEmail;
}

/**
 * The pure decision. Messages and later bookings may arrive in any
 * order and may include rows outside the window; everything is
 * filtered here so callers can pass bounded lookups verbatim.
 */
export function decideReminderRescheduleGuard(
  input: ReminderGuardInput
): ReminderGuardDecision {
  const startsMs = Date.parse(input.startsAt);
  const nowMs = Date.parse(input.nowIso);
  if (!Number.isFinite(startsMs) || !Number.isFinite(nowMs)) return { action: "send" };
  const anchorMs =
    input.anchorIso === null ? NaN : Date.parse(input.anchorIso);
  const hasAnchor = Number.isFinite(anchorMs);
  const windowStartMs = hasAnchor ? anchorMs : startsMs - REMINDER_GUARD_FALLBACK_WINDOW_MS;
  const inviteePhone = normalizeE164(input.inviteePhone ?? undefined);
  const inviteeEmailRaw = (input.inviteeEmail ?? "").trim().toLowerCase();
  const inviteeEmail = inviteeEmailRaw.includes("@") ? inviteeEmailRaw : null;
  const links = extractPerBookingLinks(input.windowText, input.manageToken);

  const candidates: Candidate[] = [];
  const cancelledMs =
    input.cancelledAt === null || input.cancelledAt === undefined
      ? NaN
      : Date.parse(input.cancelledAt);
  if (Number.isFinite(cancelledMs) && cancelledMs <= nowMs) {
    candidates.push({
      signal: "cancelled_booking",
      kind: "cancelled",
      matchedId: input.cancelledId ?? "",
      matchedAtMs: cancelledMs,
      matchedAt: input.cancelledAt as string
    });
  }

  const inWindow = input.messages
    .map((message) => ({ message, atMs: Date.parse(message.createdAt) }))
    .filter(
      (entry) =>
        Number.isFinite(entry.atMs) &&
        entry.atMs >= windowStartMs &&
        entry.atMs <= nowMs &&
        recipientMatches(entry.message, inviteePhone, inviteeEmail)
    )
    .sort((a, b) => a.atMs - b.atMs);

  for (const { message, atMs } of inWindow) {
    if (!LINK_EXCLUDED_SOURCES.has(message.source)) {
      const link = messagePerBookingLink(message, links);
      if (link !== null) {
        candidates.push({
          signal: "per_booking_link",
          kind: link.kind,
          matchedId: message.id,
          matchedAtMs: atMs,
          matchedAt: message.createdAt
        });
        continue;
      }
    }
    if (hasAnchor && isHumanGuardSource(message.channel, message.source)) {
      const kind = humanMoveRequestKind(message.body);
      if (kind !== null) {
        candidates.push({
          signal: "human_move_request",
          kind,
          matchedId: message.id,
          matchedAtMs: atMs,
          matchedAt: message.createdAt
        });
      }
    }
  }

  if (candidates.length === 0) return { action: "send" };
  // The latest signal is the match: a confirmation between two signals
  // supersedes only the earlier one.
  const priority: Record<ReminderGuardSignal, number> = {
    cancelled_booking: 3,
    per_booking_link: 2,
    human_move_request: 1
  };
  const match = candidates.reduce((latest, candidate) =>
    candidate.matchedAtMs > latest.matchedAtMs ||
    (candidate.matchedAtMs === latest.matchedAtMs &&
      priority[candidate.signal] > priority[latest.signal])
      ? candidate
      : latest
  );

  const confirmedAfter = inWindow.some(
    ({ message, atMs }) =>
      atMs > match.matchedAtMs &&
      isHumanGuardSource(message.channel, message.source) &&
      isHumanConfirmation(message.body)
  );
  // A cancelled booking stays held: a later human "see you" or
  // "looking forward" does not revive a booking whose cancelled_at is
  // still set. Confirmations supersede link and phrase matches only.
  const hasCancelledBooking = candidates.some(
    (candidate) => candidate.signal === "cancelled_booking"
  );
  if (confirmedAfter && !hasCancelledBooking) return { action: "send" };

  const laterBookingSupersedes = input.laterBookings.some((booking) => {
    const createdMs = Date.parse(booking.createdAt);
    if (!Number.isFinite(createdMs) || createdMs <= match.matchedAtMs || createdMs > nowMs) {
      return false;
    }
    if (booking.eventId !== null && booking.eventId === (input.eventId ?? null)) return false;
    if (match.signal === "human_move_request") return true;
    const laterStartMs =
      booking.startAt === null || booking.startAt === undefined
        ? NaN
        : Date.parse(booking.startAt);
    return Number.isFinite(laterStartMs) && laterStartMs === startsMs;
  });
  if (laterBookingSupersedes) return { action: "send" };

  return {
    action: "skip",
    skipReason: match.kind === "cancelled" ? REMINDER_CANCELLED_SKIP : REMINDER_RESCHEDULE_SKIP,
    signal: match.signal,
    kind: match.kind,
    matchedId: match.matchedId,
    matchedAt: match.matchedAt
  };
}

export type ReminderGuardAnchor = {
  anchorIso: string | null;
  cancelledAt?: string | null;
  cancelledId?: string | null;
  manageToken?: string | null;
};

export type ReminderGuardLookups = {
  loadAnchor: () => Promise<ReminderGuardAnchor>;
  loadMessages: (windowStartIso: string) => Promise<ReminderGuardMessage[]>;
  loadLaterBookings: (windowStartIso: string) => Promise<ReminderGuardLaterBooking[]>;
};

/**
 * Orchestration with injected lookups: resolve the anchor first (it
 * sets the message window), then load messages and later bookings from
 * the window start. Lookup errors propagate; the caller fails open.
 */
export async function evaluateReminderRescheduleGuard(
  base: Omit<
    ReminderGuardInput,
    "anchorIso" | "cancelledAt" | "cancelledId" | "messages" | "laterBookings" | "manageToken"
  > & { manageToken?: string | null },
  lookups: ReminderGuardLookups
): Promise<ReminderGuardDecision> {
  const anchor = await lookups.loadAnchor();
  const anchorMs = anchor.anchorIso === null ? NaN : Date.parse(anchor.anchorIso);
  const startsMs = Date.parse(base.startsAt);
  const windowStartMs = Number.isFinite(anchorMs)
    ? anchorMs
    : startsMs - REMINDER_GUARD_FALLBACK_WINDOW_MS;
  const windowStartIso = new Date(windowStartMs).toISOString();
  const [messages, laterBookings] = await Promise.all([
    lookups.loadMessages(windowStartIso),
    lookups.loadLaterBookings(windowStartIso)
  ]);
  return decideReminderRescheduleGuard({
    ...base,
    manageToken: base.manageToken ?? anchor.manageToken ?? null,
    anchorIso: anchor.anchorIso,
    cancelledAt: anchor.cancelledAt ?? null,
    cancelledId: anchor.cancelledId ?? null,
    messages,
    laterBookings
  });
}
