/**
 * Shared per-turn context blocks for the OWNER-OPERATOR chat surfaces,
 * dashboard chat (/api/dashboard/chat) and the owner-over-SMS turn
 * (/api/internal/owner-sms-turn). Extracted from the dashboard chat route
 * so both surfaces ground the model identically:
 *
 *  - `buildIntegrationsStatusLine`: what is ACTUALLY connected (calendar
 *    provider + mailbox), so "are you connected to Calendly?" is answered
 *    from fact, the KYP Ads conversation (Jul 15) had the assistant deny,
 *    then claim, Calendly access within four turns while a live connection
 *    existed the whole time.
 *  - `buildBusinessContextBlock`: the business identity/memory the worker
 *    path carries inside the Rowboat agent's seeded instructions (vault
 *    sync); the platform-side engines would otherwise answer configuration
 *    questions blind.
 *
 * Both are best-effort: a read failure degrades to null (no block), never a
 * failed turn.
 */

import { buildCustomTablesDigestMd } from "@/lib/custom-tables/core";
import { countRowsByTable, listCustomTables } from "@/lib/custom-tables/db";
import { getBusinessConfig } from "@/lib/db/configs";
import { getBusiness } from "@/lib/db/businesses";
import { formatHoldOffNote, redactContestedValues } from "@/lib/knowledge-contradictions/holdoff";
import { formatOwnerOpenConflictsNote } from "@/lib/knowledge-contradictions/owner-brief";
import { listOpenConflicts, type KnowledgeConflictRow } from "@/lib/knowledge-contradictions/store";
import { getTelnyxVoiceRouteForBusiness } from "@/lib/db/telnyx-routes";
import { formatConnectedMailboxes, listCoworkerMailSenders } from "@/lib/email/coworker-send";
import {
  resolveCalendarConnection,
  resolveEmailConnection
} from "@/lib/voice-tools/connections";
import { logger } from "@/lib/logger";
import {
  KNOWLEDGE_WINS_LINE,
  memoryForPrompt
} from "../../../supabase/functions/_shared/knowledge_precedence";

/**
 * Human labels for the calendar providers resolveCalendarConnection can
 * return. Calendly gets its link-mode caveat inline so the model never
 * promises direct booking on a link-only provider.
 */
const CALENDAR_PROVIDER_LABELS: Record<string, string> = {
  vagaro: "Vagaro (real availability search + direct booking)",
  acuity: "Acuity Scheduling (real availability search + direct booking)",
  google: "Google Calendar",
  microsoft: "Outlook Calendar",
  caldav: "CalDAV (e.g. iCloud)",
  calendly:
    "Calendly (slot search + scheduling links, booking hands the person a single-use link, it cannot book on their behalf)"
};

export type ContextBlockDeps = {
  /** Injectable for tests; production reads the owner's own tables. */
  fetchTables?: typeof listCustomTables;
  countRows?: typeof countRowsByTable;
  /** Open knowledge conflicts, for the hold-off note. Production reads the store. */
  fetchConflicts?: typeof listOpenConflicts;
  /** Injectable resolvers/reads (tests). */
  resolveCalendar?: typeof resolveCalendarConnection;
  resolveEmail?: typeof resolveEmailConnection;
  /**
   * Every connected mailbox. Production lists them. Tests that only inject
   * `resolveEmail` keep the single-mailbox label those replays were written
   * against.
   */
  listMailSenders?: (businessId: string) => Promise<{ email: string }[]>;
  fetchConfig?: typeof getBusinessConfig;
  /** The business DID customers call. Null when the account has no voice route. */
  fetchCoworkerDid?: (businessId: string) => Promise<{ to_e164: string } | null>;
};

function coworkerPhoneLine(did: string | null, lookupFailed: boolean): string {
  if (lookupFailed) {
    return "- Coworker phone: unavailable this turn. Do not invent a number for the owner to call.";
  }
  if (!did) {
    return "- Coworker phone: not assigned. Do not invent a number for the owner to call.";
  }
  return (
    `- Coworker phone (the only number to tell the owner to call or text when they want to test the coworker): ${did}. ` +
    "Never substitute a number the owner described as personal or as their own cell."
  );
}

/**
 * Email half of the integrations line.
 *
 * A caller that passes `listMailSenders` (production, via the default) names
 * every connected mailbox. A caller that only injects `resolveEmail` keeps
 * the single-provider label, so older replays stay on the text they assert.
 *
 * An empty address list is not the same as "nothing connected". Legacy
 * connections can send with no email in their metadata, and
 * `sendFromOwnerMailbox` still uses `resolveEmail` for those. Fall back to
 * that check before saying "not connected". A throw from the list is left
 * to the caller: the whole line is omitted rather than asserted false.
 */
async function mailboxLabel(
  businessId: string,
  listMailSenders: ((businessId: string) => Promise<{ email: string }[]>) | null,
  resolveEmail: typeof resolveEmailConnection
): Promise<string> {
  if (listMailSenders) {
    const senders = await listMailSenders(businessId);
    const listed = formatConnectedMailboxes(senders.map((sender) => sender.email));
    if (listed !== "not connected") return listed;
  }
  const email = await resolveEmail(businessId);
  if (!email) return "not connected";
  return email.provider === "google" ? "Google mailbox connected" : "Microsoft mailbox connected";
}

/** Per-turn "what is actually connected" system line. Null on failure. */
export async function buildIntegrationsStatusLine(
  businessId: string,
  deps: ContextBlockDeps = {}
): Promise<string | null> {
  /* c8 ignore next -- production default; tests inject */
  const resolveCalendar = deps.resolveCalendar ?? resolveCalendarConnection;
  /* c8 ignore next -- production default; tests inject */
  const resolveEmail = deps.resolveEmail ?? resolveEmailConnection;
  /* c8 ignore next -- production default; tests inject */
  const listMailSenders = deps.listMailSenders ?? (deps.resolveEmail ? null : listCoworkerMailSenders);
  /* c8 ignore next -- production default; tests inject */
  const fetchCoworkerDid = deps.fetchCoworkerDid ?? getTelnyxVoiceRouteForBusiness;
  try {
    const [calendar, emailLabel, didResult] = await Promise.all([
      resolveCalendar(businessId),
      mailboxLabel(businessId, listMailSenders, resolveEmail),
      fetchCoworkerDid(businessId)
        .then((route) => ({ did: route?.to_e164 ?? null, lookupFailed: false }))
        .catch((err: unknown) => {
          logger.warn("owner chat: coworker phone lookup failed", {
            businessId,
            error: err instanceof Error ? err.message : String(err)
          });
          return { did: null, lookupFailed: true };
        })
    ]);
    const calendarLabel = calendar
      ? CALENDAR_PROVIDER_LABELS[calendar.provider] ?? calendar.provider
      : "not connected";
    return (
      "CONNECTED INTEGRATIONS (ground truth for THIS turn, answer connection questions from this line, never guess or ask the owner for API details):\n" +
      `- Calendar: ${calendarLabel}\n` +
      `- Email mailbox: ${emailLabel}\n` +
      "- Texting: the business's own SMS number (always available on this platform).\n" +
      coworkerPhoneLine(didResult.did, didResult.lookupFailed)
    );
  } catch (err) {
    logger.warn("owner chat: integrations status line failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}

/**
 * Per-side cap on the identity/memory blocks. Generous (Gemini flash
 * context is huge) but bounded so a pathological memory_md can't dominate
 * the prompt. Memory keeps its TAIL (owner-chat capture sections append
 * newest-last).
 */
export const BUSINESS_CONTEXT_MAX_CHARS = 12_000;

/**
 * Business identity + memory, plus a one-line-per-table digest of the
 * owner's own Tables. Null when everything is empty or the read failed.
 *
 * The tables digest lives HERE and deliberately nowhere else. It is names
 * and column labels only, never row contents: the coworker reads rows live
 * through the custom_table_ tools, so a prompt copy would be both enormous
 * and stale. Without it the coworker cannot volunteer "you have an Equipment
 * table" until it has spent a tool call finding out.
 *
 * Why not in buildAgentInstructions (the vault sync): that string is written
 * to EVERY agent in Mongo, including the customer-facing texting coworker,
 * so folding the digest in there would print the owner's table names and
 * column labels into the prompt of the agent that answers customers. The
 * same reasoning rules out the messenger and webchat engines. This function
 * is the inline OWNER path, which is exactly the audience the tools are
 * gated to: dashboard chat, owner-over-SMS, email, and Slack.
 */
export async function buildBusinessContextBlock(
  businessId: string,
  deps: ContextBlockDeps = {},
  options: { includeCustomTables?: boolean; includeOwnerConflictBrief?: boolean } = {}
): Promise<string | null> {
  /* c8 ignore next 2 -- production defaults; tests inject */
  const fetchConfig = deps.fetchConfig ?? getBusinessConfig;
  const fetchTables = deps.fetchTables ?? listCustomTables;
  const countRows = deps.countRows ?? countRowsByTable;
  /* c8 ignore next -- production default; tests inject */
  const fetchConflicts = deps.fetchConflicts ?? listOpenConflicts;
  try {
    const config = await fetchConfig(businessId);
    if (!config) return null;
    // Best-effort, like the tables digest: a conflicts read that fails
    // must not cost the owner their identity and memory context.
    let openConflicts: KnowledgeConflictRow[] = [];
    let holdOffNote: string | null = null;
    let ownerConflictNote: string | null = null;
    let holdOffContext: { businessPhone: string | null; businessAddress: string | null } = {
      businessPhone: null,
      businessAddress: null
    };
    try {
      openConflicts = await fetchConflicts(businessId);
      const business = await getBusiness(businessId).catch(() => null);
      holdOffContext = {
        businessPhone: business?.phone ?? null,
        businessAddress: business?.address ?? null
      };
      holdOffNote = formatHoldOffNote(openConflicts, holdOffContext);
      // Owner surfaces only. The hold-off note stays null while its flag
      // is off, which is production. This brief still names every open
      // conflict, with the full phone numbers the digest masked, so the
      // owner can settle it. The email coworker does not opt in.
      if (options.includeOwnerConflictBrief) {
        ownerConflictNote = formatOwnerOpenConflictsNote(openConflicts);
      }
    } catch (err) {
      logger.warn("owner chat: open conflicts read failed", {
        businessId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
    const clipHead = (s: string): string =>
      s.length > BUSINESS_CONTEXT_MAX_CHARS
        ? `${s.slice(0, BUSINESS_CONTEXT_MAX_CHARS)}\n… (truncated)`
        : s;
    const clipTail = (s: string): string =>
      s.length > BUSINESS_CONTEXT_MAX_CHARS
        ? `… (older content truncated)\n${s.slice(-BUSINESS_CONTEXT_MAX_CHARS)}`
        : s;
    // While a conflict is open, every disputed spelling in the owner's
    // own docs reads [unconfirmed], so the model never sees the number
    // it must not quote. The redaction runs before memoryForPrompt so
    // the merged memory copy is redacted too.
    const identity = redactContestedValues((config.identity_md ?? "").trim(), openConflicts, holdOffContext);
    const soul = redactContestedValues((config.soul_md ?? "").trim(), openConflicts, holdOffContext);
    const memory = memoryForPrompt(
      identity,
      redactContestedValues((config.memory_md ?? "").trim(), openConflicts, holdOffContext),
      soul
    ).trim();
    // Best-effort: a tables read that fails must not cost the owner their
    // identity and memory context, which is the load-bearing half.
    let tablesMd = "";
    // OPT-IN, and defaulting to off on purpose. This block is also injected
    // into the email coworker's prompt, whose correspondent is a prospect or
    // a delegate rather than the owner. Table names and column labels are
    // the owner's own business, so a surface has to ask for them; a future
    // caller that forgets gets silence rather than a leak.
    if (options.includeCustomTables) {
      try {
        const tables = await fetchTables(businessId);
        if (tables.length > 0) {
          const counts = await countRows(businessId);
          tablesMd = buildCustomTablesDigestMd(
            tables.map((t) => ({
              name: t.name,
              rowLink: t.rowLink,
              fields: t.fields,
              rowCount: counts.get(t.id) ?? 0
            }))
          );
        }
      } catch (err) {
        logger.warn("owner chat: custom tables digest read failed", {
          businessId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
    if (!identity && !memory && !tablesMd && !holdOffNote && !ownerConflictNote) return null;
    // With an open conflict the hold-off overrides the block: the
    // "quote from it freely" line is dropped, and the note sits first,
    // ahead of the identity and memory it constrains, so the model reads
    // the override before any business fact.
    const header = holdOffNote
      ? "YOUR BUSINESS CONFIGURATION (identity + memory, the owner's own data. The UNCONFIRMED FACTS note below overrides this block: do not quote any fact it marks unconfirmed.):"
      : "YOUR BUSINESS CONFIGURATION (identity + memory, the owner's own data; quote from it freely):";
    const parts = [header];
    if (holdOffNote) parts.push(holdOffNote);
    if (ownerConflictNote) parts.push(ownerConflictNote);
    if (identity) parts.push(`# identity.md\n${clipHead(identity)}`);
    if ((identity || soul) && memory) parts.push(KNOWLEDGE_WINS_LINE);
    if (memory) parts.push(`# memory.md\n${clipTail(memory)}`);
    if (tablesMd) parts.push(tablesMd);
    return parts.join("\n\n");
  } catch (err) {
    logger.warn("owner chat: business context block read failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}
