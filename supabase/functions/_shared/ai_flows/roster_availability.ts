/**
 * Who may be rung, texted a pre-transfer heads-up, or texted a call summary.
 *
 * The team text-offer step already drops people who are not on the active,
 * available roster (`filterRosterByAvailability`: time off, weekly schedule,
 * and the per-mode opt-out). Live transfer and the texts around it reuse
 * that check instead of a second time-off query.
 *
 * Mode is `named_routing`. A live-transfer ladder is an explicit pin list
 * (the same idea as a step that names one teammate), so someone who opted
 * out of the rotation or of a whole-team broadcast still rings when the
 * flow lists them. Time off and a weekly schedule still drop them.
 *
 * Preferred windows only reorder the text-offer roster. They must not
 * reshuffle an authored or rotated ladder, so this module uses the filter
 * as a membership set and keeps the caller's order.
 *
 * Ring list and heads-up texts never put someone back, including the
 * account owner. Summary texts do: if the owner is the only recipient, or
 * every other recipient is unavailable, the owner still gets the alert.
 *
 * Flow-sent team texts and owner notifications use `flowAlertRecipients`.
 * That is the summary rule, plus the fallback the call-summary path already
 * uses: when nobody in the original list can receive the text and an owner
 * number exists, the owner gets it and is not filtered again. A teammate
 * who is the only recipient and is on time off does not silence the alert.
 */
import {
  attachMemberClocks,
  filterRosterByAvailability,
  localClock,
  memberOffIds,
  type AvailabilityInput,
  type LocalClock
} from "./engine.ts";
import type { HandoffAiTakeover, HandoffContext } from "../voice_handoff.ts";

export type RosterPhoneRow = AvailabilityInput & {
  name?: string | null;
  phone_e164?: string | null;
  /** The member's own IANA zone (ai_flow_team_members.timezone). */
  timezone?: string | null;
};

export type RosterAvailability = {
  roster: RosterPhoneRow[];
  offIds: ReadonlySet<string>;
  clock: LocalClock;
  ownerE164: string | null;
};

/**
 * Structural client: the edge functions pass a real Supabase client. The
 * query builder is `any` on purpose: the Deno client types do not model
 * this thenable as Promise<RowResult>, and the test fake only implements
 * `eq`, `maybeSingle`, and `then`.
 */
export type AvailabilityDb = {
  from(table: string): {
    select(columns?: string): any;
  };
};

type RowResult = { data: unknown; error: { message: string } | null };

const ROSTER_COLUMNS =
  "id, name, phone_e164, weekly_schedule, preferred_windows, timezone, " +
  "routing_enabled, named_routing_enabled, named_broadcast_enabled, team_broadcast_enabled, tags";

/** Coerce a phone or id without a branch the coverage set cannot hit. */
function text(value: unknown): string {
  return [value].join("").trim();
}

function asList(data: unknown): unknown[] {
  return Array.isArray(data) ? data : [];
}

function availableIds(
  roster: readonly RosterPhoneRow[],
  offIds: ReadonlySet<string>,
  clock: LocalClock
): Set<string> {
  return new Set(
    filterRosterByAvailability([...roster], offIds, clock, "named_routing").map(
      (member) => member.id
    )
  );
}

/**
 * Keep ladder order. A member id that is not on the active roster is
 * dropped (the employee was removed). A phone with no roster match is kept
 * (an external number, or a saved contact: that id lives on contacts, not
 * on the roster, so the caller must omit memberId and let the phone path
 * decide). A preferred window does not move anyone ahead of the person the
 * flow listed first.
 */
export function availableHandoffTargets<T extends { memberId?: string; e164: string }>(
  targets: readonly T[],
  roster: readonly RosterPhoneRow[],
  offIds: ReadonlySet<string>,
  clock: LocalClock
): T[] {
  const ids = availableIds(roster, offIds, clock);
  return targets.filter((target) => {
    const e164 = text(target.e164);
    if (!e164) return false;
    if (target.memberId) return ids.has(target.memberId);
    const matches = roster.filter((member) => text(member.phone_e164) === e164);
    if (matches.length === 0) return true;
    return matches.some((member) => ids.has(member.id));
  });
}

/** One number, for a blind transfer or an armed expected-call window. */
export function handoffTargetAvailable(e164: string, availability: RosterAvailability): boolean {
  return (
    availableHandoffTargets(
      [{ e164 }],
      availability.roster,
      availability.offIds,
      availability.clock
    ).length > 0
  );
}

/**
 * Summary recipients after the same availability rules. `ownerKeptDespiteTimeOff`
 * is true only when the owner was in the original list, nobody else could
 * receive the text, and the owner is themselves unavailable. An available
 * owner is not that exception. A non-owner who is the only recipient and is
 * unavailable is dropped; the caller decides whether to fall back to the
 * owner alert number.
 */
export function availableSummaryRecipients(args: {
  roster: readonly RosterPhoneRow[];
  offIds: ReadonlySet<string>;
  clock: LocalClock;
  ownerE164: string | null;
  recipients: readonly string[];
}): { recipients: string[]; ownerKeptDespiteTimeOff: boolean } {
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of args.recipients) {
    const e164 = text(raw);
    if (!e164 || seen.has(e164)) continue;
    seen.add(e164);
    cleaned.push(e164);
  }
  const kept = availableHandoffTargets(
    cleaned.map((e164) => ({ e164 })),
    args.roster,
    args.offIds,
    args.clock
  ).map((target) => target.e164);
  const owner = text(args.ownerE164);
  if (kept.length > 0) return { recipients: kept, ownerKeptDespiteTimeOff: false };
  if (owner && cleaned.includes(owner)) {
    return { recipients: [owner], ownerKeptDespiteTimeOff: true };
  }
  return { recipients: [], ownerKeptDespiteTimeOff: false };
}

/**
 * Who should receive a flow-sent team text or owner notification.
 *
 * Same membership rules as a call summary (`named_routing`: time off and a
 * weekly schedule drop people, a rotation or team-broadcast opt-out does
 * not, preferred windows do not reorder). The owner stays when they are the
 * only person left. When the list comes back empty and an owner number
 * exists, that number is the recipient and is not checked again.
 */
export function flowAlertRecipients(args: {
  roster: readonly RosterPhoneRow[];
  offIds: ReadonlySet<string>;
  clock: LocalClock;
  ownerE164: string | null;
  recipients: readonly string[];
}): { recipients: string[]; ownerKeptDespiteTimeOff: boolean; fellBackToOwner: boolean } {
  const summary = availableSummaryRecipients(args);
  if (summary.recipients.length > 0) {
    return {
      recipients: summary.recipients,
      ownerKeptDespiteTimeOff: summary.ownerKeptDespiteTimeOff,
      fellBackToOwner: false
    };
  }
  const owner = text(args.ownerE164);
  if (owner) {
    return { recipients: [owner], ownerKeptDespiteTimeOff: false, fellBackToOwner: true };
  }
  return { recipients: [], ownerKeptDespiteTimeOff: false, fellBackToOwner: false };
}

/**
 * Apply the ring and summary rules to a stored handoff chain. AI-first
 * fields (persona, answer_first, the rest of the takeover) stay. An empty
 * ring list is allowed: the AI can still answer, and a later fallback must
 * not invent a person to ring.
 */
export function filterHandoffContext(
  ctx: HandoffContext,
  availability: RosterAvailability
): HandoffContext {
  const steps = ctx.steps.filter(
    (step) =>
      availableHandoffTargets(
        [{ e164: step.to_e164 }],
        availability.roster,
        availability.offIds,
        availability.clock
      ).length > 0
  );
  if (!ctx.ai_takeover) return { ...ctx, steps };
  const ai = ctx.ai_takeover;
  // The AI-first warm-forward ladder skips the same teammates the ring
  // chain does (inactive, time off, outside their own hours).
  let reach = ctx.reach_targets;
  if (reach) {
    const targets = reach.targets.filter(
      (t) =>
        availableHandoffTargets(
          [{ e164: t.e164 }],
          availability.roster,
          availability.offIds,
          availability.clock
        ).length > 0
    );
    reach = targets.length > 0 ? { ...reach, targets } : undefined;
  }
  const summary = availableSummaryRecipients({
    roster: availability.roster,
    offIds: availability.offIds,
    clock: availability.clock,
    ownerE164: availability.ownerE164,
    recipients: [ai.notify_e164, text(ai.also_notify_e164)]
  });
  let recipients = summary.recipients;
  if (recipients.length === 0 && availability.ownerE164) {
    recipients = [availability.ownerE164];
  }
  const next: HandoffAiTakeover = { ...ai, notify_e164: recipients[0] ?? "" };
  if (recipients[1]) next.also_notify_e164 = recipients[1];
  else delete next.also_notify_e164;
  const out: HandoffContext = { ...ctx, steps, ai_takeover: next };
  if (reach) out.reach_targets = reach;
  else delete out.reach_targets;
  return out;
}

async function must(query: PromiseLike<RowResult>): Promise<unknown> {
  const result = await query;
  if (result.error) throw new Error(result.error.message);
  return result.data;
}

/**
 * Active roster (each row carrying its own local clock), time off covering
 * each member's own local today, and the owner alert number. Throws on any
 * lookup error so a flow run retries instead of ringing someone whose time
 * off we failed to read. Callers on a live inbound leg catch that and leave
 * the existing targets in place.
 */
export async function loadRosterAvailability(
  db: AvailabilityDb,
  businessId: string,
  now: Date
): Promise<RosterAvailability> {
  const bizData = await must(
    db.from("businesses").select("timezone").eq("id", businessId).maybeSingle()
  );
  const rosterData = await must(
    db
      .from("ai_flow_team_members")
      .select(ROSTER_COLUMNS)
      .eq("business_id", businessId)
      .eq("active", true)
  );
  const offData = await must(
    db
      .from("employee_time_off")
      .select("member_id, starts_on, ends_on")
      .eq("business_id", businessId)
  );
  const ownerData = await must(
    db
      .from("business_telnyx_settings")
      .select("forward_to_e164")
      .eq("business_id", businessId)
      .maybeSingle()
  );

  const businessTimezone = (bizData as { timezone?: string | null }).timezone ?? null;
  const clock = localClock(now, businessTimezone);
  const roster: RosterPhoneRow[] = [];
  for (const row of asList(rosterData)) {
    if (!row) continue;
    const id = text((row as { id?: unknown }).id);
    if (!id) continue;
    roster.push({ ...(row as RosterPhoneRow), id });
  }
  // Each member's schedule, preferred windows, and time-off dates are
  // evaluated in their own zone (team member, then business). The roster
  // rows carry their clock, so every consumer below (handoff targets,
  // summary recipients, flow alerts, handoff context) uses it without
  // changing its call shape; `clock` stays the business clock for callers
  // that still pass a single clock.
  const clockedRoster = attachMemberClocks(roster, now, businessTimezone);
  const offIds = memberOffIds(
    asList(offData) as { member_id?: unknown; starts_on?: unknown; ends_on?: unknown }[],
    clockedRoster,
    clock
  );
  const ownerE164 =
    text((ownerData as { forward_to_e164?: string | null } | null)?.forward_to_e164) || null;
  return { roster: clockedRoster, offIds, clock, ownerE164 };
}
