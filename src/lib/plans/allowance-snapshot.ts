/**
 * Typed reader for `usage_allowance_snapshot`.
 *
 * The plan card, the Messaging and AI usage panel, and the ops usage email
 * all parse this payload. A second formula in the page would let them drift
 * again.
 */

type RpcError = { message: string };

export type AllowanceRpc = {
  rpc(
    fn: string,
    args: Record<string, unknown>
  ): PromiseLike<{ data: unknown; error: RpcError | null }>;
};

export type AllowancePack = {
  id: string;
  purchased: number;
  remaining: number;
  expiresAt: string | null;
  purchasedAt: string | null;
  debitedThisWindow: number;
};

export type AllowanceSnapshot = {
  resource: string;
  windowStart: string;
  windowStartAt: string;
  /** Null when the plan has no finite cap (enterprise without a number). */
  planCap: number | null;
  planUsed: number;
  packUsed: number;
  overageUnits: number;
  sentUnits: number;
  packs: AllowancePack[];
};

/** Whole numbers stay whole. Fractions (an MMS is 2.2) keep one decimal. */
export function formatAllowanceUnits(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const rounded = Math.round(n * 10) / 10;
  if (Number.isInteger(rounded)) return rounded.toLocaleString("en-US");
  return rounded.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

/** UTC calendar date for a pack expiry. Empty when the instant does not parse. */
export function formatAllowanceDate(iso: string | null): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC"
  });
}

function finite(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

function nonNeg(value: unknown): number {
  const n = finite(value);
  return n != null && n > 0 ? n : 0;
}

function parsePack(value: unknown): AllowancePack | null {
  if (value == null || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const id = typeof row.id === "string" ? row.id : "";
  if (!id) return null;
  const expires = row.expires_at;
  const purchasedAt = row.purchased_at;
  return {
    id,
    purchased: nonNeg(row.purchased),
    remaining: nonNeg(row.remaining),
    expiresAt: typeof expires === "string" && expires.length > 0 ? expires : null,
    purchasedAt: typeof purchasedAt === "string" && purchasedAt.length > 0 ? purchasedAt : null,
    debitedThisWindow: nonNeg(row.debited_this_window)
  };
}

/** Null when the payload is missing or not an object. Numbers that are not finite become 0. */
export function parseAllowanceSnapshot(data: unknown): AllowanceSnapshot | null {
  if (data == null || typeof data !== "object" || Array.isArray(data)) return null;
  const row = data as Record<string, unknown>;
  const cap = finite(row.plan_cap);
  const packs = Array.isArray(row.packs)
    ? row.packs.map(parsePack).filter((p): p is AllowancePack => p != null)
    : [];
  return {
    resource: typeof row.resource === "string" ? row.resource : "",
    windowStart: typeof row.window_start === "string" ? row.window_start.slice(0, 10) : "",
    windowStartAt: typeof row.window_start_at === "string" ? row.window_start_at : "",
    planCap: cap != null && cap > 0 ? cap : null,
    planUsed: nonNeg(row.plan_used),
    packUsed: nonNeg(row.pack_used),
    overageUnits: nonNeg(row.overage_units),
    sentUnits: nonNeg(row.sent_units),
    packs
  };
}

/**
 * Read the shared snapshot. Null on RPC error or a payload that is not an
 * object, so a caller can fall back to static plan copy instead of inventing
 * a second total.
 */
export async function fetchAllowanceSnapshot(
  db: AllowanceRpc,
  businessId: string,
  resource: "sms" | "voice" | "chat"
): Promise<AllowanceSnapshot | null> {
  try {
    const { data, error } = await db.rpc("usage_allowance_snapshot", {
      p_business_id: businessId,
      p_resource: resource
    });
    if (error) {
      console.error("fetchAllowanceSnapshot", error.message);
      return null;
    }
    return parseAllowanceSnapshot(data);
  } catch (err) {
    console.error(
      "fetchAllowanceSnapshot",
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}
