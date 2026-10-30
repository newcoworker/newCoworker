/**
 * Per-business calendar snapshot cache for the central ai-flow-worker.
 *
 * What the worker actually refetches on every run: the pre-send booking
 * gate (see the worker's readBookingPrecheck) POSTs the platform
 * booking-precheck route, which reads the business's calendars and
 * scheduling provider to answer whether THIS run's lead already holds a
 * booking. That answer is lead-specific, so caching it per business alone
 * would hand one lead's answer to another lead. The cache key is
 * therefore business plus lead identity, derived with the exact
 * identifier rules the route itself uses (same phone keys, same E.164
 * normalizer, same extractLeadIdentity), so two runs share an entry only
 * when the route would have computed the same answer for both.
 *
 * Conservative rules, all load-bearing:
 *   - A read whose calendar could not be read ("unread") is NEVER cached.
 *     An outage must not turn into a cached clear, and a cached clear
 *     must not survive a fresh unread: a live unread invalidates the
 *     entry it would otherwise have reused.
 *   - A lead with no phone and no email is never cached (name-only
 *     matching is too fuzzy to key on). Such runs always fetch live.
 *   - A miss, an expired entry, or a null key always falls back to a
 *     live fetch. Nothing here ever serves a stale-forever snapshot:
 *     entries older than the TTL are treated exactly like a miss.
 *   - The TTL is configurable with a 5 minute default, deliberately
 *     stricter than the worker's existing 15 minute per-run precheck
 *     stamp: the cache only dedupes bursts across runs (kick plus cron
 *     ticks inside a few minutes), it never extends how long one run
 *     trusts an answer.
 *   - Forced refresh is a first-class path: the caller passes
 *     forceRefresh when the run genuinely needs fresh state (the worker
 *     does this when a previous unread hold is recorded in the run's
 *     vars, so a cached clear can never override an in-progress hold).
 *     The check_calendar flow step never touches this cache at all: an
 *     explicit calendar step always reads live.
 *
 * Production state lives in the public.ai_flow_calendar_snapshot_cache
 * table (see the PR 4 replacement migration), written only through the
 * aiflow_calendar_snapshot_get, set, and invalidate security-definer
 * RPCs. The table key is the business plus the SHA-256 hash of the
 * plaintext key derived here, so raw phone numbers and emails are
 * never stored. The in-memory implementation below is the reference
 * model for the TTL and unread rules: unit tests prove the behavior
 * here, and the worker-integration suite proves the RPCs. The worker
 * itself uses the table, not this Map, so a cached read is shared
 * across worker instances.
 */
import {
  extractLeadIdentity,
  isE164,
  normalizeNanpToE164
} from "./engine.ts";
import type { BookingPrecheckRead } from "./booking_precheck_hold.ts";

/** Default freshness window for a cached calendar read. */
export const CALENDAR_SNAPSHOT_TTL_MS_DEFAULT = 5 * 60 * 1000;

/** Phone var keys the booking-precheck route reads, in its order. */
const LEAD_PHONE_KEYS = [
  "lead_phone",
  "subscriber_phone",
  "patient_phone",
  "contact_phone",
  "invitee_phone",
  "attendee_phone",
  "customer_phone",
  "seller_phone",
  "buyer_phone",
  "phone"
] as const;

/**
 * Normalize one raw phone exactly the way the booking-precheck route
 * does: strict E.164 passes through untouched, anything else goes
 * through the NANP normalizer (which returns null for non-phone input).
 */
function normalizeKeyPhone(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (isE164(trimmed)) return trimmed;
  return normalizeNanpToE164(trimmed);
}

function normalizeKeyEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  return email.includes("@") ? email : null;
}

/**
 * The cache key for one business's calendar read for one lead, or null
 * when the lead cannot be keyed safely (no phone and no email). The key
 * is business first, so a lookup can never return another business's
 * snapshot, and it includes every identifier the route matches on, so a
 * lookup can never return another lead's snapshot either. Inputs are
 * sorted and deduped so identifier order never splits one lead into
 * two entries.
 */
export function bookingPrecheckCacheKey(
  businessId: string,
  vars: Record<string, unknown>,
  trigger: Record<string, unknown>
): string | null {
  if (!businessId) return null;
  const phones = new Set<string>();
  for (const key of LEAD_PHONE_KEYS) {
    const normalized = normalizeKeyPhone(vars[key]);
    if (normalized) phones.add(normalized);
  }
  const triggerPhone = normalizeKeyPhone(trigger.from);
  if (triggerPhone) phones.add(triggerPhone);
  const emails = new Set<string>();
  const identityEmail = normalizeKeyEmail(extractLeadIdentity(vars).email);
  if (identityEmail) emails.add(identityEmail);
  if (phones.size === 0 && emails.size === 0) return null;
  const name = extractLeadIdentity(vars).name;
  const normalizedName =
    typeof name === "string" && name.trim() ? name.trim().toLowerCase() : "";
  return [
    businessId,
    [...phones].sort().join(","),
    [...emails].sort().join(","),
    normalizedName
  ].join("|");
}

/**
 * The table key for one plaintext cache key: the hex SHA-256 of the key
 * string, or null when the key is null. Hashing is what keeps raw phone
 * numbers and emails out of the table: the hash is one-way, so a row
 * reveals nothing about the lead, and two runs share a row only when
 * their plaintext keys are identical. Returns null when Web Crypto is
 * unavailable, so the caller falls back to a live fetch rather than
 * storing a weak key.
 */
export async function bookingPrecheckCacheKeyHash(key: string | null): Promise<string | null> {
  if (key === null) return null;
  try {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return null;
    const digest = await subtle.digest("SHA-256", new TextEncoder().encode(key));
    return [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return null;
  }
}

/**
 * Resolve the snapshot TTL from an env var value. A missing, non-numeric,
 * or negative value falls back to the default; zero explicitly disables
 * the cache (every read fetches live). Fractional values are floored.
 */
export function resolveCalendarSnapshotTtlMs(
  raw: string | undefined,
  fallbackMs: number = CALENDAR_SNAPSHOT_TTL_MS_DEFAULT
): number {
  if (raw === undefined) return fallbackMs;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallbackMs;
  return Math.floor(parsed);
}

export type BusinessCalendarSnapshotCache = {
  /** A fresh entry for this key, or null on a miss, an expired entry, or a null key. */
  get(key: string | null, nowMs: number): BookingPrecheckRead | null;
  /**
   * Store a successful read. Unread reads are refused (returns false and
   * stores nothing); a null key is refused the same way. Overwrites any
   * previous entry for the key with a fresh timestamp.
   */
  set(key: string | null, read: BookingPrecheckRead, nowMs: number): boolean;
  /** Drop the entry for this key, if any. A null key is a no-op. */
  invalidate(key: string | null): void;
  /** Entries currently held, including expired ones not yet reaped. */
  size(): number;
};

/**
 * Create an independent cache. A TTL of zero disables it: get always
 * misses and set stores nothing, so callers need no special-casing.
 */
export function createBusinessCalendarSnapshotCache(
  ttlMs: number
): BusinessCalendarSnapshotCache {
  const enabled = Number.isFinite(ttlMs) && ttlMs > 0;
  const entries = new Map<string, { read: BookingPrecheckRead; fetchedAtMs: number }>();
  return {
    get(key, nowMs) {
      if (!enabled || key === null) return null;
      const entry = entries.get(key);
      if (!entry) return null;
      if (nowMs - entry.fetchedAtMs >= ttlMs) {
        entries.delete(key);
        return null;
      }
      return entry.read;
    },
    set(key, read, nowMs) {
      if (!enabled || key === null) return false;
      if (read.kind === "unread") return false;
      entries.set(key, { read, fetchedAtMs: nowMs });
      return true;
    },
    invalidate(key) {
      if (key === null) return;
      entries.delete(key);
    },
    size() {
      return entries.size;
    }
  };
}
