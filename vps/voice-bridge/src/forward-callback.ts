/**
 * Inbound AI-first warm forward (voice_ai_intake.reachTeammate): when the
 * teammate does not pick up, the AI books a phone call back with them on
 * the business's primary calendar. These pure helpers shape that booking
 * and read its outcome; the bridge wires them around the existing
 * calendar_book_appointment proxy. Dependency-free so tests import them
 * without the bridge's runtime.
 */

/** Calendar subject for the call back, e.g. "Phone call back with Gabrielle Mota". */
export function forwardCallbackTitle(agentName: string | undefined): string {
  const agent = agentName?.trim();
  return agent ? `Phone call back with ${agent}` : "Phone call back";
}

/**
 * Rewrite the model's booking args for a forward call back:
 *   - the summary always leads with the call-back title (and the caller's
 *     name), so the calendar shows who calls whom at a glance;
 *   - the attendee phone falls back to the number captured on the call,
 *     never to the caller id (the referral partner's line);
 *   - the attendee name falls back to the captured name.
 * Every other arg (slot id, start/end, email, notes) passes through.
 */
export function shapeForwardCallbackBooking(
  args: Record<string, unknown>,
  ctx: { agentName?: string; capturedPhone?: string; capturedName?: string }
): Record<string, unknown> {
  const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
  const name = str(args.attendeeName) || str(ctx.capturedName);
  const phone = str(args.attendeePhone) || str(ctx.capturedPhone);
  const title = forwardCallbackTitle(ctx.agentName);
  const summary = (name ? `${title}: ${name}` : title).slice(0, 200);
  const priorSummary = str(args.summary);
  const notesParts = [
    phone ? `Call ${name || "the caller"} at ${phone}.` : "",
    priorSummary && priorSummary !== summary ? priorSummary : "",
    str(args.notes)
  ].filter(Boolean);
  const out: Record<string, unknown> = { ...args, summary };
  if (name) out.attendeeName = name;
  if (phone) out.attendeePhone = phone;
  else delete out.attendeePhone;
  if (notesParts.length > 0) out.notes = notesParts.join("\n").slice(0, 2000);
  return out;
}

/**
 * The booked start as the tool formatted it (startLocal), or null when the
 * result is not a real booking: a failure, or a booking LINK (Calendly or a
 * saved booking page) that the caller still has to complete.
 */
export function forwardCallbackBookedStart(result: {
  ok: boolean;
  detail?: string;
  data?: unknown;
}): string | null {
  if (!result.ok) return null;
  if (result.detail === "booking_link_created") return null;
  const d = (result.data ?? {}) as Record<string, unknown>;
  const startLocal = typeof d.startLocal === "string" ? d.startLocal.trim() : "";
  return startLocal || null;
}
