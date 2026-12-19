/**
 * Late-join meeting gate for SMS replies.
 *
 * A lead asking to jump into a meeting now, or a reply inviting them to do
 * so with a meeting link, is a calendar claim even though it names no clock
 * time. The SMS availability guard uses this detector, then checks the real
 * calendar before the invitation can leave. Voice does not import this
 * module.
 */
export function inboundAsksLateJoin(text: string): boolean {
  const body = text.replace(/\s+/g, " ").trim().toLowerCase();
  if (!body) return false;
  return (
    /\btoo late to (?:jump|hop|join|get) (?:on|in)\b/.test(body) ||
    /\bcan i still (?:join|jump on|hop on)\b/.test(body) ||
    /\brunning late\b[^.!?]{0,60}\bcan i (?:join|jump on|hop on)(?: now)?\b/.test(body) ||
    /\bsorry i'?m late\b[^.!?]{0,60}\bis the (?:call|meeting) still on\b/.test(body) ||
    /\bcan we (?:hop|jump|get) on now\b/.test(body) ||
    /\bis it too late\b[^.!?]{0,40}\b(?:join|jump|hop)\b/.test(body)
  );
}

export function replyInvitesImmediateJoin(text: string): boolean {
  const body = text.replace(/\s+/g, " ").trim().toLowerCase();
  if (!body) return false;
  const invites =
    /\b(?:jump on in|hop on now|join now|go ahead and join|jump in now|hop in now)\b/.test(body);
  if (!invites) return false;
  return /https?:\/\/\S+/i.test(text) || /\b(?:zoom|meet|teams|meeting link|call link)\b/.test(body);
}

/**
 * Whether the reply, in answer to a late-join ask, actually says yes to
 * joining. A bare affirmation word is not enough: "No worries, let's
 * reschedule" and "Sure, what time tomorrow?" decline or clarify, and
 * rewriting those as a reschedule offer (plus a team alert) is its own
 * harm. The affirmation must be the substance of the reply: a short
 * affirmation, or a longer one that still points at the join, with no
 * decline, reschedule, or clarifying markers anywhere in it.
 */
export function replyAffirmsLateJoin(text: string): boolean {
  if (replyInvitesImmediateJoin(text)) return true;
  const body = text.replace(/\s+/g, " ").trim().toLowerCase();
  if (!body) return false;
  const declines =
    /\b(?:reschedule|another time|different time|new time|find a time|can't|cannot|can not|won't|not able|unable|instead|tomorrow|next week|what time|which|did you mean|when works|works for you|already ended|already finished|wrapped up|just ended|no longer|not anymore|missed it|book another|book a new)\b/.test(
      body
    );
  if (declines) return false;
  // A plain invitation to come in now is its own affirmation, with or
  // without a yes word: "Come on in, everyone is still waiting for you".
  // This is checked before the callback wording below: a reply that both
  // invites the lead in and mentions calling later still sends them into
  // the meeting running now, so the calendar check must not be skipped.
  const invitesIn = /\b(?:come on in|come in)\b/.test(body);
  if (invitesIn) return true;
  // A callback or follow-up-later offer is not a late-join approval, even
  // though it contains "call" or "meeting": "Yes, I will call you in a
  // few minutes about the paperwork" promises a later outbound call, it
  // does not invite the lead into the meeting that is running now.
  const callbackOffer =
    /\b(?:call|ring|phone) you (?:back|later|shortly|soon)\b/.test(body) ||
    /\b(?:i'?ll|i will|let me|we'?ll|we will) (?:call|ring|phone)\b/.test(body) ||
    /\b(?:call|ring|phone|talk|speak|chat)\b[^.!?]{0,40}\b(?:in a few minutes|in a bit|later)\b/.test(
      body
    ) ||
    /\b(?:get back to you|follow up later|talk later|chat later)\b/.test(body);
  if (callbackOffer) return false;
  // Meeting-status wording affirms only on its own: "still waiting for
  // you" invites the lead in, but "still on hold, call you back" merely
  // reports status and promises a later call, so it is checked after
  // the callback wording above. "still going" only counts for the
  // meeting itself, not the ongoing-future "still going to ..." ("we
  // are still going to review the contract" invites nobody anywhere).
  const stillRunning =
    /\b(?:still waiting|waiting for you|still on|still going(?!\s+to\b)|still here)\b/.test(body);
  if (stillRunning) return true;
  if (!/\b(?:no worries|yes|yep|sure|absolutely|of course)\b/.test(body)) return false;
  if (body.split(" ").length <= 8) return true;
  return /\b(?:join|jump|hop|link|zoom|meet|teams|call|meeting)\b/.test(body);
}

export function lateJoinNeedsCalendarCheck(args: {
  customerText: string;
  reply: string;
}): boolean {
  return inboundAsksLateJoin(args.customerText) || replyInvitesImmediateJoin(args.reply);
}

export type LateJoinCalendarEvidence = {
  readable: boolean;
  contactMeetingActive: boolean;
  nextEventStartsAt?: string | null;
  bookingLink?: string | null;
};

export const LATE_JOIN_NEXT_EVENT_WINDOW_MS = 15 * 60 * 1000;

export function lateJoinDecision(args: {
  evidence: LateJoinCalendarEvidence;
  now: Date;
}): { allowed: boolean; reason: string } {
  if (!args.evidence.readable) {
    return { allowed: false, reason: "late_join_calendar_unreadable" };
  }
  if (!args.evidence.contactMeetingActive) {
    return { allowed: false, reason: "late_join_meeting_not_active" };
  }
  const nextMs = args.evidence.nextEventStartsAt
    ? Date.parse(args.evidence.nextEventStartsAt)
    : NaN;
  if (
    Number.isFinite(nextMs) &&
    nextMs > args.now.getTime() &&
    nextMs <= args.now.getTime() + LATE_JOIN_NEXT_EVENT_WINDOW_MS
  ) {
    return { allowed: false, reason: "late_join_next_event_soon" };
  }
  return { allowed: true, reason: "late_join_meeting_active" };
}

export function lateJoinRewriteReply(bookingLink?: string | null): string {
  const link = bookingLink?.trim();
  if (link && /^https:\/\/\S+$/i.test(link)) {
    return (
      "I do not want to pull you into the wrong call. " +
      `Please grab a new time here and we will get you rescheduled: ${link}`
    );
  }
  return (
    "I do not want to pull you into the wrong call. " +
    "I have flagged this for the team so we can reschedule you properly."
  );
}
