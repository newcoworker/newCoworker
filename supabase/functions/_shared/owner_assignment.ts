/**
 * Deterministic owner/manager lead assignment over SMS.
 *
 * "Assign this lead to David:" with a forwarded lead under it (Amy
 * Laidlaw, 2026-12-31) used to die at the staff reply gate when
 * assistant replies were off: the inbound job was stored done with
 * suppress_reply, no owner turn ran, Dave Lane got nothing, and the
 * parked run round-robined the lead to whoever claimed first. This
 * handler runs BEFORE that gate (like the digit offer replies), so an
 * assignment instruction works with replies off, and replies on gets the
 * same deterministic path instead of a model turn. Other staff texts are
 * untouched: anything that is not an assign command returns
 * { handled: false } and the caller falls through to the normal gate.
 *
 * Rules:
 *  - Only the owner or a manager may assign to someone else. A regular
 *    member assigning another teammate gets a refusal and no assignment.
 *    Assigning to yourself is a claim, not an assignment: it falls
 *    through so claim semantics stay exactly as they were.
 *  - The lead comes from the name in the command, the forwarded
 *    Name:/Phone: in the same text (phone match preferred), or recent
 *    messages when the command says "this lead" with nothing attached.
 *  - Ambiguous or missing lead/teammate: one short clarifying question,
 *    nothing assigned. Never guess.
 *  - On success the contact owner is set first (the durable fact), then
 *    claim bookkeeping runs (routed-run stamp, live offer cancel,
 *    unowned-alert retire, owner_assigned event, all in the caller's
 *    applyBookkeeping), then the assignee is texted the lead details
 *    with the screenshots the claim path attaches, and the sender gets
 *    a confirmation. A run parked before route_to_team is left alone by
 *    bookkeeping: when routing later reaches it, the owned-contact
 *    check sends it to the assignee instead of the rotation. Details
 *    come from the routed run (a live offer first), never from a newer
 *    unrouted run for the same phone. A repeat assignment to the
 *    current owner still runs the idempotent bookkeeping, so a retry
 *    after a partial success finishes the offer cancel and stamp; only
 *    the duplicate details text is skipped. When a live offer could
 *    not be cancelled, the confirmation says the offer is still live
 *    instead of claiming a clean success.
 *
 * IO is injected so the decision logic is unit tested without a
 * database; telnyx-sms-inbound wires the real queries and sends.
 */

import {
  leadNameFromContext,
  parseOwnerAssignmentCommand,
  type OwnerAssignmentCommand
} from "./owner_claim_command.ts";
import { matchByFoldedName } from "./lead_name_match.ts";
import { renderTemplate } from "./ai_flows/engine.ts";
import { normalizeE164 } from "./normalize_e164.ts";
import {
  routingOfContext,
  type OfferRouting
} from "./ai_flows/routing.ts";

export type AssignmentMember = {
  id: string;
  name: string;
  phone_e164: string;
  email: string | null;
  active: boolean;
};

export type AssignmentContact = {
  customer_e164: string;
  display_name: string | null;
  alias_e164s: string[] | null;
  owner_employee_id: string | null;
};

/** The route_to_team step of a run's flow, when the caller found one. */
export type AssignmentRouteStep = {
  offerTemplate: string;
  attachScreenshot?: boolean;
  attachScreenshots?: string[] | "all";
};

export type AssignmentRun = {
  id: string;
  status: string;
  context: Record<string, unknown> | null;
  routeStep: AssignmentRouteStep | null;
  /** Run revision captured at read time, for the bookkeeping CAS writes. */
  revision?: number;
  updatedAt?: string | null;
  flowId?: string | null;
};

/** Outcome of the claim bookkeeping that follows an assignment. */
export type AssignmentBookkeepingResult = {
  /**
   * A claim offer for this lead is still live because its cancel write
   * never landed. The confirmation must say so: another teammate may
   * still claim the lead off that offer.
   */
  liveOfferStillLive: boolean;
  /** The routed run now carries the assignee claim stamp. */
  stampedRoutedRun: boolean;
};

export type OwnerAssignmentDeps = {
  /** Every roster row for the business (active and inactive). */
  listMembers: () => Promise<AssignmentMember[]>;
  /** The sender's role: owner numbers, else roster email membership. */
  senderRole: (
    members: AssignmentMember[]
  ) => Promise<"owner" | "manager" | "staff" | null>;
  /** Alias-aware contact lookup by E.164. */
  findContactByPhone: (phone: string) => Promise<AssignmentContact | null>;
  /** Name search; capped means the row limit filled and a match may hide. */
  searchContacts: (
    name: string
  ) => Promise<{ rows: AssignmentContact[]; capped: boolean }>;
  /** Prior messages in the sender's thread, oldest first. */
  recentTexts: () => Promise<string[]>;
  /** Write contacts.owner_employee_id. Throws when the write fails. */
  setContactOwner: (
    contact: AssignmentContact,
    member: AssignmentMember
  ) => Promise<void>;
  /** The lead's routed runs, newest first. */
  leadRuns: (contact: AssignmentContact) => Promise<AssignmentRun[]>;
  /**
   * Claim bookkeeping after ownership lands: stamp the routed run like a
   * claim, cancel any pending round-robin offer for the lead, retire
   * unowned-lead alerts, fire owner_assigned. On an already-assigned
   * retry the idempotent parts still run but owner_assigned does not
   * fire again. Best-effort in the caller.
   */
  applyBookkeeping: (
    contact: AssignmentContact,
    member: AssignmentMember,
    runs: AssignmentRun[],
    alreadyAssigned: boolean
  ) => Promise<AssignmentBookkeepingResult>;
  /** Signed screenshot URLs the claim path would attach for this run. */
  screenshotUrls: (run: AssignmentRun) => Promise<string[]>;
  /** Text the assignee the lead details. True when the send landed. */
  sendDetails: (
    member: AssignmentMember,
    text: string,
    mediaUrls: string[]
  ) => Promise<boolean>;
};

export type OwnerAssignmentOutcome =
  | { handled: false }
  | {
      handled: true;
      kind: "assigned" | "already_assigned" | "clarify" | "refused";
      /** Confirmation or clarifying question to text back to the sender. */
      replyText: string;
      leadName?: string;
      assigneeName?: string;
    };

function clarify(replyText: string): OwnerAssignmentOutcome {
  return { handled: true, kind: "clarify", replyText };
}

function whichList(label: string, names: string[]): string {
  return `Which ${label}? ${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}.`;
}

function contactLabel(contact: AssignmentContact, fallback: string): string {
  return contact.display_name?.trim() || fallback;
}

/** The contact's phones (primary plus aliases) as deduped E.164. */
export function assignmentLeadPhones(contact: AssignmentContact): string[] {
  const phones = new Set<string>();
  for (const raw of [contact.customer_e164, ...(contact.alias_e164s ?? [])]) {
    const phone = normalizeE164(raw);
    if (phone) phones.add(phone);
  }
  return [...phones];
}

function contextRecord(
  context: Record<string, unknown> | null,
  key: string
): Record<string, unknown> {
  const value = context?.[key];
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * The lead phone a run belongs to, normalized to E.164. A parseable
 * vars.lead_phone is the identity, even when it names someone else:
 * ownership never binds to trigger.from, the sender of a text about
 * another lead. Only an absent or unusable lead_phone falls back to
 * trigger.from. Both sides normalize, so a formatted stored phone
 * ("(870) 555-0107") still matches the contact's E.164.
 */
export function assignmentRunLeadPhone(
  context: Record<string, unknown> | null
): string | null {
  const leadRaw = contextRecord(context, "vars").lead_phone;
  const lead = normalizeE164(typeof leadRaw === "string" ? leadRaw : undefined);
  if (lead) return lead;
  const fromRaw = contextRecord(context, "trigger").from;
  return normalizeE164(typeof fromRaw === "string" ? fromRaw : undefined);
}

export type AssignmentRunRow = {
  id: string;
  context: Record<string, unknown> | null;
  updated_at?: string | null;
};

/**
 * Merge the recent-run window with the direct live-offer scan: dedupe
 * by run id, keep only runs whose normalized lead phone is one of the
 * contact's phones, newest first. The live scan exists because a live
 * offer can fall outside the recent window; the merge is what lets
 * bookkeeping cancel it anyway.
 */
export function mergeAssignmentRunRows<T extends AssignmentRunRow>(
  recent: T[],
  live: T[],
  phones: string[]
): T[] {
  const seen = new Set<string>();
  const rows: T[] = [];
  for (const row of [...recent, ...live]) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    const leadPhone = assignmentRunLeadPhone(row.context);
    if (leadPhone && phones.includes(leadPhone)) rows.push(row);
  }
  const updatedAt = (row: T): string =>
    typeof row.updated_at === "string" ? row.updated_at : "";
  rows.sort((a, b) => updatedAt(b).localeCompare(updatedAt(a)));
  return rows;
}

function isCadenceRun(run: AssignmentRun): boolean {
  const trigger = contextRecord(run.context, "trigger");
  return (
    trigger.channel === "tag_changed" &&
    typeof trigger.tag === "string" &&
    trigger.tag.trim().toLowerCase() === "needs follow up"
  );
}

/**
 * A run with a claim offer still live with the team. Cadence follow-up
 * runs are not lead offers: their offer is never cancelled here.
 */
function isLiveClaimOffer(run: AssignmentRun): boolean {
  if (run.status !== "awaiting_agent" && run.status !== "queued") return false;
  const routing = routingOfContext(run.context);
  if (!routing || isCadenceRun(run)) return false;
  return (
    typeof routing.offer_deadline_ms === "number" ||
    (typeof routing.offered === "string" && routing.offered.length > 0) ||
    (Array.isArray(routing.offered_all) && routing.offered_all.length > 0)
  );
}

/**
 * The run the assignee details come from: the routed lead run, a live
 * offer first, then the newest routed run. A newer cadence,
 * conversation, or unrouted run for the same phone must not replace
 * the parked lead run's template, vars, or screenshots. With no routed
 * run, a run parked before route_to_team (it carries the flow's route
 * step) wins over the plain newest run. Cadence runs are excluded from
 * every tier, so a cadence run never supplies the details.
 */
export function selectAssignmentDetailsRun(
  runs: AssignmentRun[]
): AssignmentRun | null {
  const eligible = runs.filter((run) => !isCadenceRun(run));
  const routed = eligible.filter(
    (run) => routingOfContext(run.context) !== null
  );
  return (
    routed.find((run) => isLiveClaimOffer(run)) ??
    routed[0] ??
    eligible.find((run) => run.routeStep !== null) ??
    eligible[0] ??
    null
  );
}

/** One revision-CAS write against a run row. */
export type AssignmentRunWrite = {
  run: AssignmentRun;
  routing: OfferRouting;
  /** True cancels the live offer (status canceled); false only stamps. */
  cancelOffer: boolean;
};

export type AssignmentBookkeepingIo = {
  /**
   * Write the routing stamp (and cancel the offer when asked) under a
   * revision CAS. True only when the update actually matched a row;
   * an error or a lost race is false, never a silent success.
   */
  writeRun: (write: AssignmentRunWrite) => Promise<boolean>;
  /** Re-read one run after a lost CAS race; null when unreadable. */
  rereadRun: (runId: string) => Promise<AssignmentRun | null>;
};

type RunWriteOutcome = {
  stamped: boolean;
  foreignClaim: boolean;
  stillLive: boolean;
};

function claimRouting(
  routing: OfferRouting,
  member: AssignmentMember,
  nowMs: number,
  cancelOffer: boolean
): OfferRouting {
  const next: OfferRouting = { ...routing };
  next.claimed_by = member.phone_e164;
  next.claimed_name = member.name;
  next.claimed_at_ms = nowMs;
  if (cancelOffer) {
    delete next.offer_deadline_ms;
    delete next.offered;
    delete next.offered_name;
    delete next.offered_all;
    delete next.offered_names;
  }
  return next;
}

/**
 * One cancel or stamp write with its lost-race recovery: a write that
 * matched no row re-reads the run once. A fresh row that already
 * settled for the assignee (or lost its offer) counts as stamped; a
 * fresh foreign claim stops older stamps; a fresh row still needing
 * the write gets exactly one retry under its new revision. A stamp
 * retry whose fresh row is now a live offer upgrades to a cancel, so
 * the retry never stamps claimed_by onto a live offer and leaves it
 * running. A cancel that still has not landed reports the offer as
 * still live.
 */
async function writeRunWithReread(args: {
  run: AssignmentRun;
  routing: OfferRouting;
  cancelOffer: boolean;
  member: AssignmentMember;
  nowMs: number;
  io: AssignmentBookkeepingIo;
}): Promise<RunWriteOutcome> {
  const { member, nowMs, io, cancelOffer } = args;
  const write = (run: AssignmentRun, routing: OfferRouting, cancel: boolean) =>
    io.writeRun({
      run,
      routing: claimRouting(routing, member, nowMs, cancel),
      cancelOffer: cancel
    });
  if (await write(args.run, args.routing, cancelOffer)) {
    return { stamped: true, foreignClaim: false, stillLive: false };
  }
  const fresh = await io.rereadRun(args.run.id);
  if (!fresh) {
    return { stamped: false, foreignClaim: false, stillLive: cancelOffer };
  }
  const freshRouting = routingOfContext(fresh.context);
  const foreignClaim = Boolean(
    freshRouting?.claimed_by && freshRouting.claimed_by !== member.phone_e164
  );
  const freshLive = isLiveClaimOffer(fresh);
  // A stamp that lost its race to a row that is now a live offer must
  // cancel that offer on the retry, never stamp it and leave it live.
  const retryCancel = cancelOffer || freshLive;
  if (cancelOffer && !freshLive) {
    // The offer is gone. Settled for the assignee counts as stamped; a
    // foreign settlement does not, and blocks older stamps.
    return { stamped: !foreignClaim, foreignClaim, stillLive: false };
  }
  if (!retryCancel && foreignClaim) {
    return { stamped: false, foreignClaim: true, stillLive: false };
  }
  if (
    !retryCancel &&
    freshRouting?.claimed_by === member.phone_e164 &&
    typeof freshRouting.claimed_at_ms === "number"
  ) {
    return { stamped: true, foreignClaim: false, stillLive: false };
  }
  if (!freshRouting) {
    return { stamped: false, foreignClaim: false, stillLive: false };
  }
  const retried = await write(fresh, freshRouting, retryCancel);
  return {
    stamped: retried,
    foreignClaim,
    stillLive: retryCancel && !retried
  };
}

/**
 * Claim bookkeeping over the lead's runs, newest first: cancel every
 * live claim offer (stamped like a claim by the assignee; an owner
 * directive overrides a claim still pending finalization), and stamp
 * the newest routed run like a claim. A run parked before route_to_team
 * has no routing yet and is left alone: routing later sees the contact
 * owner and sends the lead to the assignee instead of the rotation.
 * Once a routed run is claimed by someone else, no older lead cycle is
 * stamped over it; the contact owner is the reassignment record. An
 * assignee claim that already carries its timestamp is left untouched,
 * so a retry is idempotent. Cadence follow-up offers are not cancelled
 * and a cadence claim never blocks the lead stamp.
 */
export async function applyAssignmentRunBookkeeping(args: {
  runs: AssignmentRun[];
  member: AssignmentMember;
  nowMs: number;
  io: AssignmentBookkeepingIo;
}): Promise<AssignmentBookkeepingResult> {
  const { runs, member, nowMs, io } = args;
  let stampedRoutedRun = false;
  let liveOfferStillLive = false;
  let foreignClaimStop = false;
  for (const run of runs) {
    const routing = routingOfContext(run.context);
    if (!routing) continue;
    if (isLiveClaimOffer(run)) {
      const outcome = await writeRunWithReread({
        run,
        routing,
        cancelOffer: true,
        member,
        nowMs,
        io
      });
      if (outcome.stamped) stampedRoutedRun = true;
      if (outcome.foreignClaim) foreignClaimStop = true;
      if (outcome.stillLive) liveOfferStillLive = true;
      continue;
    }
    if (stampedRoutedRun || foreignClaimStop) continue;
    if (routing.claimed_by && routing.claimed_by !== member.phone_e164) {
      if (!isCadenceRun(run)) foreignClaimStop = true;
      continue;
    }
    if (
      routing.claimed_by === member.phone_e164 &&
      typeof routing.claimed_at_ms === "number"
    ) {
      stampedRoutedRun = true;
      continue;
    }
    const outcome = await writeRunWithReread({
      run,
      routing,
      cancelOffer: false,
      member,
      nowMs,
      io
    });
    if (outcome.stamped) stampedRoutedRun = true;
    if (outcome.foreignClaim) foreignClaimStop = true;
    // A stamp retry that found a live offer and could not cancel it
    // reports the offer as still live, same as a failed cancel.
    if (outcome.stillLive) liveOfferStillLive = true;
  }
  return { liveOfferStillLive, stampedRoutedRun };
}

type LeadResolution =
  | { contact: AssignmentContact; label: string }
  | { clarifyText: string };

async function resolveLeadByName(
  name: string,
  deps: OwnerAssignmentDeps
): Promise<LeadResolution> {
  const found = await deps.searchContacts(name);
  if (found.capped) {
    return {
      clarifyText: `Which lead? Several contacts match ${name}. Send more of the name.`
    };
  }
  const match = matchByFoldedName(found.rows, name, (row) => row.display_name ?? "");
  if (match.kind === "none") {
    return { clarifyText: `Which lead? I couldn't find a contact named ${name}.` };
  }
  if (match.kind === "ambiguous") {
    return { clarifyText: whichList("contact", match.names) };
  }
  return { contact: match.item, label: contactLabel(match.item, name) };
}

async function resolveLead(
  command: OwnerAssignmentCommand,
  deps: OwnerAssignmentDeps
): Promise<LeadResolution> {
  // A forwarded phone is the strongest identity in the text; it beats a
  // forwarded name and any name in the command itself.
  if (command.forwardedPhone) {
    const byPhone = await deps.findContactByPhone(command.forwardedPhone);
    if (byPhone) {
      return {
        contact: byPhone,
        label: contactLabel(byPhone, command.forwardedName ?? command.forwardedPhone)
      };
    }
    if (!command.forwardedName && !command.lead) {
      return {
        clarifyText: `Which lead? I couldn't find a contact for ${command.forwardedPhone}.`
      };
    }
  }
  if (command.lead) return resolveLeadByName(command.lead, deps);
  if (command.forwardedName) return resolveLeadByName(command.forwardedName, deps);
  // "this lead" with nothing attached: the lead already in front of the
  // sender, from the messages before this one.
  const named = leadNameFromContext(await deps.recentTexts());
  if (!named) {
    return {
      clarifyText:
        'Which lead? Name them, for example: "Assign Elfy Potter to Dave."'
    };
  }
  return resolveLeadByName(named, deps);
}

const DETAIL_VAR_LINES: ReadonlyArray<readonly [string, string[]]> = [
  ["Name", ["lead_name"]],
  ["Phone", ["lead_phone"]],
  ["Email", ["lead_email", "email"]],
  ["Address", ["property_address", "address"]],
  ["Source", ["lead_source", "source"]],
  ["Notes", ["lead_notes", "notes", "message"]]
];

function varString(vars: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = vars[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/**
 * The details text for the assignee: the flow's own offer template
 * rendered with the run's vars (the same details a claim would carry),
 * or a composed name/phone/email block from the run vars and contact
 * when there is no routed run or template. A forwarded lead block rides
 * along when no template rendered, since it may hold details the vars
 * never captured.
 */
function leadDetailsText(args: {
  senderName: string | null;
  contact: AssignmentContact;
  label: string;
  member: AssignmentMember;
  run: AssignmentRun | null;
  forwardedText: string;
}): string {
  const header = `New lead assigned to you by ${args.senderName?.trim() || "the owner"}:`;
  const vars =
    args.run?.context && typeof args.run.context.vars === "object" && args.run.context.vars
      ? (args.run.context.vars as Record<string, unknown>)
      : {};
  const template = args.run?.routeStep?.offerTemplate.trim() ?? "";
  if (template) {
    const rendered = renderTemplate(
      template,
      {
        vars,
        trigger: (args.run?.context?.trigger as Record<string, unknown>) ?? {},
        agent: { name: args.member.name, phone: args.member.phone_e164 }
      },
      { collapseEmpty: true }
    ).trim();
    if (rendered) return `${header}\n${rendered}`.slice(0, 1600);
  }
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const [label, keys] of DETAIL_VAR_LINES) {
    const value = varString(vars, keys);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    lines.push(`${label}: ${value}`);
  }
  if (!seen.has(args.label)) lines.unshift(`Name: ${args.label}`);
  if (!seen.has(args.contact.customer_e164)) {
    lines.push(`Phone: ${args.contact.customer_e164}`);
  }
  let text = `${header}\n${lines.join("\n")}`;
  if (args.forwardedText) {
    text += `\n\nForwarded lead details:\n${args.forwardedText.slice(0, 800)}`;
  }
  return text.slice(0, 1600);
}

export async function handleOwnerAssignment(
  args: { text: string; senderName: string | null; senderPhone: string },
  deps: OwnerAssignmentDeps
): Promise<OwnerAssignmentOutcome> {
  const command = parseOwnerAssignmentCommand(args.text);
  // Not an assignment, or assigning to yourself (a claim): the normal
  // staff gate / claim path owns it, exactly as before.
  if (!command || command.teammate === null) return { handled: false };

  let members: AssignmentMember[];
  let assignee: AssignmentMember;
  let contact: AssignmentContact;
  let label: string;
  try {
    members = await deps.listMembers();
    const active = members.filter((member) => member.active);
    const match = matchByFoldedName(active, command.teammate, (member) => member.name);
    if (match.kind === "none") {
      return clarify(
        `Which teammate should get this lead? I couldn't find ${command.teammate} on the active roster.`
      );
    }
    if (match.kind === "ambiguous") {
      return clarify(whichList("teammate", match.names));
    }
    assignee = match.item;

    const selfMatches = active.filter(
      (member) => member.phone_e164 === args.senderPhone
    );
    const self = selfMatches.length === 1 ? selfMatches[0] : null;
    if (self && self.id === assignee.id) return { handled: false };

    const role = await deps.senderRole(members);
    if (role !== "owner" && role !== "manager") {
      return {
        handled: true,
        kind: "refused",
        replyText: `You can only claim a lead for yourself. Ask the owner or a manager to assign it to ${assignee.name}.`,
        assigneeName: assignee.name
      };
    }

    const resolved = await resolveLead(command, deps);
    if ("clarifyText" in resolved) return clarify(resolved.clarifyText);
    contact = resolved.contact;
    label = resolved.label;
  } catch (err) {
    // A read failure must not fall through to a model turn that might
    // assign through update_contact instead. Nothing was assigned yet.
    console.error("owner assignment resolve", err);
    return clarify("I couldn't assign that lead just now. Try again in a moment.");
  }

  const alreadyAssigned = contact.owner_employee_id === assignee.id;
  const previousOwner =
    !alreadyAssigned && contact.owner_employee_id
      ? members.find((member) => member.id === contact.owner_employee_id) ??
        null
      : null;

  if (!alreadyAssigned) {
    try {
      await deps.setContactOwner(contact, assignee);
    } catch (err) {
      console.error("owner assignment write", err);
      return clarify(
        "I couldn't assign that lead just now. Try again in a moment."
      );
    }
  }

  // Ownership has landed (or already had). Everything below is
  // best-effort: a failed stamp, details text, or screenshot sign must
  // not un-assign the lead or tell the sender it failed. Bookkeeping
  // runs on an already-assigned retry too, so a partial first success
  // still gets its live offer cancelled, its stamp finished, and its
  // unowned alerts retired; only the duplicate details text is skipped.
  let runs: AssignmentRun[] = [];
  let runsLookupFailed = false;
  try {
    runs = await deps.leadRuns(contact);
  } catch (err) {
    // The assignment landed, but without the run list a live claim
    // offer may be hiding unchecked. The sender note below says so
    // instead of giving a clean confirmation.
    runsLookupFailed = true;
    console.error("owner assignment runs", err);
  }
  let bookkeeping: AssignmentBookkeepingResult | null = null;
  try {
    bookkeeping = await deps.applyBookkeeping(
      contact,
      assignee,
      runs,
      alreadyAssigned
    );
  } catch (err) {
    console.error("owner assignment bookkeeping", err);
  }
  const liveOfferNote = bookkeeping?.liveOfferStillLive
    ? " The earlier claim offer for this lead is still live and could not be cancelled just now, so another teammate may still claim it. Text the assignment again in a moment to retry."
    : runsLookupFailed
      ? " The earlier claim offer for this lead could not be checked just now, so another teammate may still claim it. Text the assignment again in a moment to retry."
      : "";

  if (alreadyAssigned) {
    return {
      handled: true,
      kind: "already_assigned",
      replyText: `${label} is already assigned to ${assignee.name}.${liveOfferNote}`,
      leadName: label,
      assigneeName: assignee.name
    };
  }

  let detailsNote = "";
  if (!assignee.phone_e164.trim()) {
    detailsNote = ` I couldn't text ${assignee.name} the details (no phone on file).`;
  } else {
    const run = selectAssignmentDetailsRun(runs);
    let mediaUrls: string[] = [];
    if (run) {
      try {
        mediaUrls = await deps.screenshotUrls(run);
      } catch (err) {
        console.error("owner assignment screenshots", err);
      }
    }
    const details = leadDetailsText({
      senderName: args.senderName,
      contact,
      label,
      member: assignee,
      run,
      forwardedText: command.forwardedText
    });
    let sent = false;
    try {
      sent = await deps.sendDetails(assignee, details, mediaUrls);
    } catch (err) {
      console.error("owner assignment details send", err);
    }
    if (!sent) {
      detailsNote = ` I couldn't text ${assignee.name} the details just now.`;
    }
  }

  const wasNote = previousOwner ? ` (was ${previousOwner.name})` : "";
  return {
    handled: true,
    kind: "assigned",
    replyText: `${label} is assigned to ${assignee.name}${wasNote}.${liveOfferNote}${detailsNote}`,
    leadName: label,
    assigneeName: assignee.name
  };
}
