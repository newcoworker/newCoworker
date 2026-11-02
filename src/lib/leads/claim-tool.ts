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
import { getCustomerMemory } from "@/lib/customer-memory/db";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { isLeadE164 } from "@/lib/ai-flows/tasks";
import { claimLeadForCaller, type ClaimLeadResult } from "@/lib/leads/claim";
import {
  alreadyAssignedSentence,
  claimConfirmation
} from "@/lib/leads/claim-copy";
import { matchByFoldedName } from "@/lib/leads/name-match";
import { normalizeLeadName } from "../../../supabase/functions/_shared/ai_flows/offer_identity";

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

type RosterMember = Pick<TeamMemberRow, "id" | "name" | "phone_e164" | "active"> & {
  email?: string | null;
};

type ContactHit = {
  customer_e164: string;
  display_name: string | null;
  alias_e164s?: string[] | null;
  owner_employee_id: string | null;
};

/** Name search. `capped` means the 25-row limit filled, so a match may be hidden. */
type ContactSearch = { rows: ContactHit[]; capped: boolean };

const CONTACT_SEARCH_LIMIT = 25;

export type RunClaimLeadDeps = {
  listMembers?: (businessId: string) => Promise<RosterMember[]>;
  searchContacts?: (
    businessId: string,
    query: string
  ) => Promise<ContactHit[] | ContactSearch>;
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
  roleForEmail?: (businessId: string, email: string) => Promise<BusinessRole | null>;
  ownerNumbers?: (businessId: string) => Promise<string[]>;
  /**
   * Database client for the worker-integration test. Production omits it
   * and the defaults open their own service client. Unit tests inject the
   * functions above and never reach this.
   */
  db?: NonNullable<Parameters<typeof claimLeadForCaller>[0]["db"]>;
};

/**
 * Subjects of an owner sentence that name a role, not a person. A subject
 * made only of these never skips the model, however it folds against the
 * roster: "the" prefix-matches Theo and Theresa, and "seller"
 * prefix-matches Selena. A real name next to one ("The Dave", "Seller
 * Selena") still matches, because the gate refuses only all-common
 * subjects. The model path still handles those sentences; this gate only
 * decides the skip-the-model shortcut.
 */
const COMMON_SUBJECT_WORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "the",
  "agent",
  "appraiser",
  "attorney",
  "bank",
  "broker",
  "builder",
  "buyer",
  "client",
  "company",
  "contractor",
  "coworker",
  "customer",
  "employee",
  "homeowner",
  "inspector",
  "insurance",
  "landlord",
  "lawyer",
  "lender",
  "manager",
  "neighbor",
  "office",
  "owner",
  "partner",
  "seller",
  "staff",
  "team",
  "tenant",
  "vendor"
]);

/**
 * True when a parsed "NAME is claiming" should skip the model. "I" always
 * does. A name does only when it fits someone on the active roster. "The
 * seller is claiming the roof is new" does not, even when the roster has
 * a Theo, Theresa, or Selena.
 */
export function claimTeammateIsOnRoster(
  teammate: string | null,
  members: readonly { name: string; active: boolean }[]
): boolean {
  if (teammate === null) return true;
  const foldedTokens = normalizeLeadName(teammate)
    .split(" ")
    .filter((token) => token.length > 0);
  if (
    foldedTokens.length > 0 &&
    foldedTokens.every((token) => COMMON_SUBJECT_WORDS.has(token))
  ) {
    return false;
  }
  const active = members.filter((member) => member.active);
  const match = matchByFoldedName(active, teammate, (member) => member.name);
  return match.kind !== "none";
}

/**
 * SMS has no login email. Owners match the business owner numbers. A
 * manager matches the same way the dashboard does: the roster phone's
 * email, then getBusinessRoleForEmail. Two roster rows on one phone, or a
 * row with no email, stay staff.
 */
async function resolveCallerRoleFromRoster(
  businessId: string,
  actor: ClaimActor,
  members: readonly RosterMember[],
  io: {
    roleForEmail: (businessId: string, email: string) => Promise<BusinessRole | null>;
    ownerNumbers: (businessId: string) => Promise<string[]>;
  }
): Promise<BusinessRole | null> {
  if (actor.email?.trim()) {
    const role = await io.roleForEmail(businessId, actor.email).catch(() => null);
    if (role) return role;
  }
  const phone = actor.phoneE164?.trim();
  if (!phone) return null;
  const numbers = await io.ownerNumbers(businessId).catch(() => [] as string[]);
  if (numbers.includes(phone)) return "owner";
  const matches = members.filter((member) => member.phone_e164 === phone);
  if (matches.length !== 1) return null;
  const email = matches[0].email?.trim();
  if (!email) return null;
  return io.roleForEmail(businessId, email).catch(() => null);
}

function asContactSearch(value: ContactHit[] | ContactSearch): ContactSearch {
  if (Array.isArray(value)) return { rows: value, capped: false };
  return { rows: value.rows, capped: value.capped };
}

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
async function defaultListMembers(
  businessId: string,
  client?: NonNullable<Parameters<typeof claimLeadForCaller>[0]["db"]>
): Promise<RosterMember[]> {
  const rows = await listTeamMembers(businessId, client);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    phone_e164: row.phone_e164,
    email: row.email,
    active: row.active
  }));
}

async function defaultSearchContacts(
  businessId: string,
  query: string,
  client?: NonNullable<Parameters<typeof claimLeadForCaller>[0]["db"]>
): Promise<ContactSearch> {
  const db = client ?? (await createSupabaseServiceClient());
  const trimmed = query.trim();
  const escaped = trimmed.replace(/[%_\\]/g, (ch) => `\\${ch}`);
  const { data, error } = await db
    .from("contacts")
    .select("customer_e164, display_name, alias_e164s, owner_employee_id")
    .eq("business_id", businessId)
    .ilike("display_name", `%${escaped}%`)
    .limit(CONTACT_SEARCH_LIMIT);
  if (error) throw new Error(`search contacts: ${error.message}`);
  const rows = ((data ?? []) as ContactHit[]).map((row) => ({
    customer_e164: row.customer_e164,
    display_name: row.display_name,
    alias_e164s: row.alias_e164s,
    owner_employee_id: row.owner_employee_id
  }));
  return { rows, capped: rows.length >= CONTACT_SEARCH_LIMIT };
}

async function defaultGetContact(
  businessId: string,
  key: string,
  client?: NonNullable<Parameters<typeof claimLeadForCaller>[0]["db"]>
): Promise<ContactHit | null> {
  const row = await getCustomerMemory(businessId, key, client);
  if (!row) return null;
  return {
    customer_e164: row.customer_e164,
    display_name: row.display_name,
    alias_e164s: row.alias_e164s,
    owner_employee_id: row.owner_employee_id
  };
}

/* c8 ignore next 3 -- production roster read; the owner turn injects this */
export async function listActiveClaimRoster(businessId: string): Promise<RosterMember[]> {
  return defaultListMembers(businessId);
}

/* c8 ignore stop */

/* c8 ignore start -- production role lookup; tests inject resolveRole or roleForEmail */
function productionRoleIo(
  client?: NonNullable<Parameters<typeof claimLeadForCaller>[0]["db"]>
): {
  roleForEmail: (businessId: string, email: string) => Promise<BusinessRole | null>;
  ownerNumbers: (businessId: string) => Promise<string[]>;
} {
  return {
    roleForEmail: (businessId, email) => getBusinessRoleForEmail(businessId, email, client),
    ownerNumbers: (businessId) => businessOwnerNumbers(businessId, client)
  };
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
  const listMembers =
    deps.listMembers ?? ((businessId: string) => defaultListMembers(businessId, deps.db));
  const searchContacts =
    deps.searchContacts ??
    ((businessId: string, query: string) => defaultSearchContacts(businessId, query, deps.db));
  const getContact =
    deps.getContact ??
    ((businessId: string, key: string) => defaultGetContact(businessId, key, deps.db));
  const claim =
    deps.claim ??
    ((claimArgs: Parameters<typeof claimLeadForCaller>[0]) =>
      claimLeadForCaller({ ...claimArgs, db: claimArgs.db ?? deps.db }));
  const resolveSelfId =
    deps.resolveSelfId ??
    ((businessId: string, email: string | null) =>
      resolveCallerEmployeeId(businessId, email, deps.db));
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

  let role = args.actor.role;
  if (role == null) {
    if (deps.resolveRole) {
      role = await deps.resolveRole(businessId, args.actor);
    } else {
      /* c8 ignore next -- production role IO; tests pass resolveRole or roleForEmail */
      const io = deps.roleForEmail
        ? {
            roleForEmail: deps.roleForEmail,
            ownerNumbers: deps.ownerNumbers ?? (async () => [] as string[])
          }
        : productionRoleIo(deps.db);
      role = await resolveCallerRoleFromRoster(businessId, args.actor, members, io);
    }
  }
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
      if (!self) {
        return {
          ok: false,
          message:
            "Your login isn't linked to a team member, so I can't claim this lead for you."
        };
      }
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
    let found: ContactSearch;
    try {
      found = asContactSearch(await searchContacts(businessId, typedLead));
    } catch (err) {
      return {
        ok: false,
        message: `I couldn't look up that contact (${err instanceof Error ? err.message : String(err)}). Nothing was assigned.`
      };
    }
    if (found.capped) {
      return {
        ok: false,
        message: `I found several contacts for ${typedLead}. Send more of the name so I claim the right one.`
      };
    }
    const hits = found.rows;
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
