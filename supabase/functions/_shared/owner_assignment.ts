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
 *    check sends it to the assignee instead of the rotation.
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
   * unowned-lead alerts, fire owner_assigned. Best-effort in the caller.
   */
  applyBookkeeping: (
    contact: AssignmentContact,
    member: AssignmentMember,
    runs: AssignmentRun[]
  ) => Promise<void>;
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

  if (contact.owner_employee_id === assignee.id) {
    return {
      handled: true,
      kind: "already_assigned",
      replyText: `${label} is already assigned to ${assignee.name}.`,
      leadName: label,
      assigneeName: assignee.name
    };
  }
  const previousOwner = contact.owner_employee_id
    ? members.find((member) => member.id === contact.owner_employee_id) ?? null
    : null;

  try {
    await deps.setContactOwner(contact, assignee);
  } catch (err) {
    console.error("owner assignment write", err);
    return clarify("I couldn't assign that lead just now. Try again in a moment.");
  }

  // Ownership has landed. Everything below is best-effort: a failed
  // stamp, details text, or screenshot sign must not un-assign the lead
  // or tell the sender it failed.
  let runs: AssignmentRun[] = [];
  try {
    runs = await deps.leadRuns(contact);
  } catch (err) {
    console.error("owner assignment runs", err);
  }
  try {
    await deps.applyBookkeeping(contact, assignee, runs);
  } catch (err) {
    console.error("owner assignment bookkeeping", err);
  }

  let detailsNote = "";
  if (!assignee.phone_e164.trim()) {
    detailsNote = ` I couldn't text ${assignee.name} the details (no phone on file).`;
  } else {
    const run = runs[0] ?? null;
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
    replyText: `${label} is assigned to ${assignee.name}${wasNote}.${detailsNote}`,
    leadName: label,
    assigneeName: assignee.name
  };
}
