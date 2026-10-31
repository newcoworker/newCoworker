/**
 * claim_lead: assign an unowned lead to a roster member.
 *
 * Wraps claimLeadForCaller (compare-and-swap, claimed_by stamp, analytics,
 * offer stop). The caller is the verified person on the surface, never a
 * name the model invented for itself. Owners and managers may name a
 * teammate. Staff may claim only for themselves. Every read and write uses
 * the pinned business id.
 */

import type { BusinessRole } from "@/lib/authz/policy";
import { getBusinessRoleForEmail } from "@/lib/db/business-members";
import { businessOwnerNumbers } from "@/lib/db/contact-names";
import { resolveCallerEmployeeId } from "@/lib/db/caller-employee";
import { listTeamMembers, type TeamMemberRow } from "@/lib/db/employees";
import { getCustomerMemory, listCustomerMemories } from "@/lib/customer-memory/db";
import { isLeadE164 } from "@/lib/ai-flows/tasks";
import { claimLeadForCaller, type ClaimLeadResult } from "@/lib/leads/claim";
import {
  alreadyAssignedSentence,
  claimConfirmation
} from "@/lib/leads/claim-copy";
import { matchByFoldedName } from "@/lib/leads/name-match";

export type ClaimActor = {
  /** Set by the surface after it has verified the speaker. Null asks the lookup. */
  role: BusinessRole | null;
  email: string | null;
  phoneE164: string | null;
  name: string | null;
};

export type ClaimLeadToolResult = {
  /** True only when this call assigned the lead or it was already theirs. */
  ok: boolean;
  message: string;
  contactName?: string;
  assigneeName?: string;
  /** Null when the contact was unowned. Omitted when nothing was assigned. */
  previousOwnerName?: string | null;
};

type RosterMember = Pick<TeamMemberRow, "id" | "name" | "phone_e164" | "active">;

type ContactHit = {
  customer_e164: string;
  display_name: string | null;
  alias_e164s?: string[] | null;
  owner_employee_id: string | null;
};

export type RunClaimLeadDeps = {
  listMembers?: (businessId: string) => Promise<RosterMember[]>;
  searchContacts?: (businessId: string, query: string) => Promise<ContactHit[]>;
  getContact?: (businessId: string, key: string) => Promise<ContactHit | null>;
  claim?: typeof claimLeadForCaller;
  resolveSelfId?: (
    businessId: string,
    email: string | null
  ) => Promise<string | null>;
  resolveRole?: (
    businessId: string,
    actor: ClaimActor
  ) => Promise<BusinessRole | null>;
};

function whichList(kind: "teammate" | "contact", names: string[]): string {
  const label = kind === "teammate" ? "teammate" : "contact";
  const list = `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
  return `Which ${label}? ${list}.`;
}

function asPhone(value: string): string | null {
  const trimmed = value.trim();
  if (isLeadE164(trimmed)) return trimmed;
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

function displayContact(contact: ContactHit, typed: string): string {
  return contact.display_name?.trim() || typed.trim();
}

/* c8 ignore start -- production IO; unit tests inject these */
async function defaultListMembers(businessId: string): Promise<RosterMember[]> {
  const rows = await listTeamMembers(businessId);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    phone_e164: row.phone_e164,
    active: row.active
  }));
}

async function defaultSearchContacts(businessId: string, query: string): Promise<ContactHit[]> {
  const rows = await listCustomerMemories(businessId, { search: query, limit: 25 });
  return rows.map((row) => ({
    customer_e164: row.customer_e164,
    display_name: row.display_name,
    alias_e164s: row.alias_e164s,
    owner_employee_id: row.owner_employee_id
  }));
}

async function defaultGetContact(businessId: string, key: string): Promise<ContactHit | null> {
  const row = await getCustomerMemory(businessId, key);
  if (!row) return null;
  return {
    customer_e164: row.customer_e164,
    display_name: row.display_name,
    alias_e164s: row.alias_e164s,
    owner_employee_id: row.owner_employee_id
  };
}

async function defaultResolveRole(
  businessId: string,
  actor: ClaimActor
): Promise<BusinessRole | null> {
  if (actor.email) {
    const role = await getBusinessRoleForEmail(businessId, actor.email).catch(() => null);
    if (role) return role;
  }
  if (actor.phoneE164) {
    const numbers = await businessOwnerNumbers(businessId).catch(() => [] as string[]);
    if (numbers.includes(actor.phoneE164)) return "owner";
  }
  return null;
}
/* c8 ignore stop */

function messageFor(
  result: ClaimLeadResult,
  contactName: string,
  assigneeName: string
): ClaimLeadToolResult {
  switch (result.outcome) {
    case "claimed":
      return {
        ok: true,
        message: claimConfirmation(contactName, assigneeName),
        contactName,
        assigneeName,
        previousOwnerName: null
      };
    case "already_mine":
      return {
        ok: true,
        message: alreadyAssignedSentence(contactName, assigneeName),
        contactName,
        assigneeName,
        previousOwnerName: assigneeName
      };
    case "already_owned":
      return {
        ok: false,
        message: alreadyAssignedSentence(
          contactName,
          result.ownerName?.trim() || "another teammate"
        )
      };
    case "not_found":
      return { ok: false, message: `I couldn't find a contact named ${contactName}.` };
    case "not_linked":
      return {
        ok: false,
        message: "That teammate is not on this business's roster."
      };
  }
}

export async function runClaimLead(
  args: {
    businessId: string;
    lead: string;
    teammateName: string | null;
    actor: ClaimActor;
  },
  deps: RunClaimLeadDeps = {}
): Promise<ClaimLeadToolResult> {
  /* c8 ignore start -- production defaults; tests inject */
  const listMembers = deps.listMembers ?? defaultListMembers;
  const searchContacts = deps.searchContacts ?? defaultSearchContacts;
  const getContact = deps.getContact ?? defaultGetContact;
  const claim = deps.claim ?? claimLeadForCaller;
  const resolveSelfId = deps.resolveSelfId ?? resolveCallerEmployeeId;
  const resolveRole = deps.resolveRole ?? defaultResolveRole;
  /* c8 ignore stop */

  const businessId = args.businessId;
  let members: RosterMember[];
  try {
    members = (await listMembers(businessId)).filter((member) => member.active);
  } catch (err) {
    return {
      ok: false,
      message: `I couldn't read the roster (${err instanceof Error ? err.message : "error"}). Nothing was assigned.`
    };
  }

  const selfId = args.actor.email
    ? await resolveSelfId(businessId, args.actor.email).catch(() => null)
    : null;
  const selfByPhone =
    !selfId && args.actor.phoneE164
      ? members.filter((member) => member.phone_e164 === args.actor.phoneE164)
      : [];
  const self =
    (selfId ? members.find((member) => member.id === selfId) : null) ??
    (selfByPhone.length === 1 ? selfByPhone[0] : null) ??
    null;

  const role = args.actor.role ?? (await resolveRole(businessId, args.actor));
  const canAssignOthers = role === "owner" || role === "manager";

  let assignee: RosterMember | null = null;
  if (args.teammateName?.trim()) {
    const match = matchByFoldedName(members, args.teammateName, (member) => member.name);
    if (match.kind === "none") {
      return {
        ok: false,
        message: `I couldn't find ${args.teammateName.trim()} on the active roster.`
      };
    }
    if (match.kind === "ambiguous") {
      return { ok: false, message: whichList("teammate", match.names) };
    }
    if (!canAssignOthers && match.item.id !== self?.id) {
      return {
        ok: false,
        message: "You can only claim a lead for yourself."
      };
    }
    assignee = match.item;
  } else {
    assignee = self;
    if (!assignee) {
      return {
        ok: false,
        message:
          "Your login isn't linked to a team member, so I can't claim this lead for you."
      };
    }
  }

  const typedLead = args.lead.trim();
  const phone = asPhone(typedLead);
  let contact: ContactHit | null = null;
  if (phone) {
    contact = await getContact(businessId, phone);
    if (!contact) {
      return { ok: false, message: `I couldn't find a contact for ${typedLead}.` };
    }
  } else {
    let hits: ContactHit[] = [];
    try {
      hits = await searchContacts(businessId, typedLead);
    } catch (err) {
      return {
        ok: false,
        message: `I couldn't look up that contact (${err instanceof Error ? err.message : String(err)}). Nothing was assigned.`
      };
    }
    const match = matchByFoldedName(hits, typedLead, (row) => row.display_name ?? "");
    if (match.kind === "none") {
      return { ok: false, message: `I couldn't find a contact named ${typedLead}.` };
    }
    if (match.kind === "ambiguous") {
      return {
        ok: false,
        message: whichList("contact", match.names)
      };
    }
    contact = match.item;
  }

  const contactName = displayContact(contact, typedLead);
  let result: ClaimLeadResult;
  try {
    result = await claim({
      businessId,
      contactKey: contact.customer_e164,
      callerEmail: args.actor.email,
      assigneeEmployeeId: assignee.id
    });
  } catch (err) {
    return {
      ok: false,
      message: `I couldn't assign ${contactName} (${err instanceof Error ? err.message : "error"}).`
    };
  }
  return messageFor(result, contactName, assignee.name);
}
