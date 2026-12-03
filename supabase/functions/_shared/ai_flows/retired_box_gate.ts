/**
 * Deterministic server-ID gate for retired Hostinger boxes in the HQ inbox
 * triage flow.
 *
 * HQ already files hosting renewal/server notices as automated_notice, but
 * that is LLM wording only: stage 2 never reads the server ID, so a
 * retired-box expiry can still be filed as billing or automated_important
 * (Aug 6 and Aug 20 2026 both paged Brian about boxes flagged never_renew
 * precisely so they would lapse). This gate reads the ID deterministically
 * and forces automated_notice when every server named in the mail is dead.
 *
 * A box counts as dead when every parsed ID is one of:
 * - vps_inventory.state is "retired";
 * - state is "available" and never_renew is true;
 * - no inventory row exists for it and no business points at it (untracked).
 *
 * A business pointing at the ID is a live assigned box and vetoes the gate
 * outright, whatever the inventory says (stale linkage must stay loud).
 * An "assigned" inventory row with no business pointer is an inconsistent
 * state, so it also stays loud rather than silenced.
 *
 * The decision is pure over injectable lookups, so unit tests need no live
 * database. A lookup error leaves the classify result unchanged.
 */

/**
 * A complete srv host only: the match must not be a suffix of a longer
 * label (xsrv123) or a prefix of a longer host (srv9999999.hstgr.cloud
 * .evil.com). The lookbehind rejects a label character before srv; the
 * lookaheads reject a label character after .cloud and a dot followed by
 * a label character (a subdomain continuation). A trailing sentence
 * period, a port, a path, or a closing bracket still parse, since the
 * character after .cloud is not a label character in those cases.
 */
const SERVER_ID_PATTERN = /(?<![A-Za-z0-9-])srv(\d+)\.hstgr\.cloud(?![A-Za-z0-9-])(?!\.[A-Za-z0-9-])/gi;

/** All distinct Hostinger VM ids named in the text, in first-seen order. */
export function parseHostingerServerIds(text: string): number[] {
  const ids = new Set<number>();
  for (const match of text.matchAll(SERVER_ID_PATTERN)) {
    ids.add(Number(match[1]));
  }
  return [...ids];
}

/**
 * Hostinger's official sending domains, per
 * https://www.hostinger.com/support/5394387-official-hostinger-email-addresses/
 */
const HOSTINGER_SENDER_DOMAINS = [
  "abuse.hostinger.com",
  "account.hostinger.com",
  "emails.hostinger.com",
  "hostinger.com",
  "hostingerdomains.com",
  "hostinger-domains.com",
  "hostingermedia.com",
  "info.hostinger.com",
  "support.hostinger.com",
  "updates.hostinger.com",
  "user.hostinger.com"
] as const;

/**
 * True when the From header belongs to one of Hostinger's official sending
 * domains. Extracts the domain from a bare address
 * (no-reply@hostinger.com) or a display name plus angle-bracket address
 * (Hostinger <no-reply@hostinger.com>). The domain must equal an official
 * domain or be a subdomain of one, so hostinger.com.evil.com and a
 * lookalike such as nothostinger.com both fail. A missing, empty, or
 * non-address From is not a Hostinger sender.
 */
export function isHostingerSender(from: unknown): boolean {
  if (typeof from !== "string") return false;
  const trimmed = from.trim();
  if (trimmed === "") return false;
  const bracketed = trimmed.match(/<([^<>]+)>/);
  const address = (bracketed ? bracketed[1] : trimmed).trim();
  const at = address.lastIndexOf("@");
  if (at < 0) return false;
  const domain = address.slice(at + 1).trim().toLowerCase();
  if (domain === "") return false;
  return HOSTINGER_SENDER_DOMAINS.some(
    (official) => domain === official || domain.endsWith(`.${official}`)
  );
}

/** A mail naming more than this many distinct server IDs is not a single-box expiry. */
const MAX_PARSED_SERVER_IDS = 20;

/**
 * The body text the retired-box gate scans for server IDs. The email
 * poller keeps trigger.newestText as the newest subject plus body only;
 * trigger conditions already use it so older messages cannot decide the
 * new one. The gate must do the same: action.text is planned from
 * trigger.windowText, which prepends prior-thread context, so a dead srv
 * ID in history could silence a new message that names no server, and a
 * live ID in history could block silencing a real retired-box expiry.
 * Fall back to action.text only when newestText is absent (non-email
 * channels set no newestText and have no prior-thread context to confuse
 * the gate). windowText must never be scanned.
 */
export function resolveRetiredBoxGateText(newestText: unknown, actionText: string): string {
  if (typeof newestText === "string" && newestText !== "") return newestText;
  return actionText;
}

export type RetiredBoxInventoryRow = {
  state: string;
  never_renew: boolean;
};

/**
 * Lookups the gate needs, injected so tests can stub them. The worker wires
 * these to the live Supabase client; the signatures mirror the existing
 * src/lib/db helpers getVpsInventoryByVmId (vmId is numeric) and
 * listBusinessesByHostingerVpsId (hostinger_vps_id is text, so String(id)).
 */
export type RetiredBoxLookups = {
  getVpsInventoryByVmId: (vmId: number) => Promise<RetiredBoxInventoryRow | null>;
  listBusinessesByHostingerVpsId: (vpsId: string) => Promise<unknown[]>;
};

/**
 * True when the mail names at least one Hostinger server ID and every named
 * ID is a dead box (see above). False when the sender is not Hostinger, no
 * ID parses, more than 20 distinct IDs parse, any ID is live, a lookup
 * errors, or an ID sits in an unexpected inventory state. The sender check
 * runs first: only Hostinger itself can name a retired box, so an outside
 * sender quoting a dead srv ID can never force automated_notice.
 */
export async function shouldSilenceRetiredBoxMail(
  subject: string,
  body: string,
  lookups: RetiredBoxLookups,
  from: unknown
): Promise<boolean> {
  if (!isHostingerSender(from)) return false;
  const ids = parseHostingerServerIds(`${subject}\n${body}`);
  if (ids.length === 0) return false;
  if (ids.length > MAX_PARSED_SERVER_IDS) return false;
  try {
    for (const id of ids) {
      // A business pointing at the ID is a live assigned box: veto the gate
      // outright, whatever the inventory says.
      const businesses = await lookups.listBusinessesByHostingerVpsId(String(id));
      if (businesses.length > 0) return false;
      const row = await lookups.getVpsInventoryByVmId(id);
      // Untracked (no inventory row) with no business pointer is dead.
      if (row === null) continue;
      if (row.state === "retired") continue;
      if (row.state === "available" && row.never_renew) continue;
      // Any other state (assigned, or available without never_renew) with
      // no business pointer stays loud: do not silence on a guess.
      return false;
    }
  } catch {
    // A lookup error leaves the classify result unchanged.
    return false;
  }
  return true;
}
