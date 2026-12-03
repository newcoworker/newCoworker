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

const SERVER_ID_PATTERN = /srv(\d+)\.hstgr\.cloud/gi;

/** All distinct Hostinger VM ids named in the text, in first-seen order. */
export function parseHostingerServerIds(text: string): number[] {
  const ids = new Set<number>();
  for (const match of text.matchAll(SERVER_ID_PATTERN)) {
    ids.add(Number(match[1]));
  }
  return [...ids];
}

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
 * ID is a dead box (see above). False when no ID parses, any ID is live, a
 * lookup errors, or an ID sits in an unexpected inventory state.
 */
export async function shouldSilenceRetiredBoxMail(
  subject: string,
  body: string,
  lookups: RetiredBoxLookups
): Promise<boolean> {
  const ids = parseHostingerServerIds(`${subject}\n${body}`);
  if (ids.length === 0) return false;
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
