/**
 * An owner's "1" after the owner-fallback text, and a prose claim, must not
 * both assign the same run.
 *
 * The fallback text already handed the lead back. A later "1" from that
 * owner settles the run (claimed_by) when nobody has claimed it. A prose
 * claim that already stamped claimed_by wins: the "1" does not overwrite it,
 * and the stale-offer classifier answers claimed_by_other. A prose claim
 * that arrives after the "1" sees that stamp and does not write the contact.
 */
import type { OfferRouting } from "./routing.ts";

// deno-lint-ignore no-explicit-any
type AnyClient = any;

export function proseClaimBlockedBySettledFallback(
  routing: Pick<OfferRouting, "claimed_by" | "owner_fallback_at_ms"> | null,
  assigneeE164: string
): boolean {
  if (!routing) return false;
  if (typeof routing.owner_fallback_at_ms !== "number") return false;
  const claimed = (routing.claimed_by ?? "").trim();
  if (!claimed) return false;
  return claimed !== assigneeE164.trim();
}

function fallbackAddressedTo(routing: OfferRouting): string {
  const raw = (routing as { owner_fallback_e164?: unknown }).owner_fallback_e164;
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * The routing object to store when this owner's "1" settles a fallback run.
 * Null when the run is not a fallback, somebody already claimed it, or the
 * sender is not an owner. A teammate's stale "1" must not stamp claimed_by.
 * Does not mutate the input.
 */
export function ownerFallbackAckClaim(
  routing: OfferRouting,
  senderE164: string,
  nowMs: number,
  ownerE164s: readonly string[] = []
): OfferRouting | null {
  if (typeof routing.owner_fallback_at_ms !== "number") return null;
  if ((routing.claimed_by ?? "").trim()) return null;
  const sender = senderE164.trim();
  if (!sender) return null;
  const addressed = fallbackAddressedTo(routing);
  const isOwner = (addressed !== "" && addressed === sender) || ownerE164s.includes(sender);
  if (!isOwner) return null;
  const next: OfferRouting = { ...routing };
  next.claimed_by = sender;
  next.claimed_at_ms = nowMs;
  return next;
}

/**
 * Stamp claimed_by for an owner-fallback "1" when the run is still unclaimed.
 * Revision compare-and-swap: a prose claim that wrote first keeps the run.
 * Never throws.
 */
export async function persistOwnerFallbackDigitAck(
  supabase: AnyClient,
  args: {
    businessId: string;
    runId: string;
    senderE164: string;
    ownerE164s?: readonly string[];
    nowMs?: number;
  }
): Promise<boolean> {
  try {
    const read = await (supabase
      .from("ai_flow_runs")
      .select("id, context, revision")
      .eq("id", args.runId)
      .eq("business_id", args.businessId)
      .maybeSingle() as Promise<{
      data: { id: string; context: Record<string, unknown> | null; revision: number } | null;
      error: { message: string } | null;
    }>);
    if (read.error || !read.data?.context) return false;
    const context = read.data.context;
    const routing =
      context.routing && typeof context.routing === "object"
        ? (context.routing as OfferRouting)
        : null;
    if (!routing) return false;
    const next = ownerFallbackAckClaim(
      routing,
      args.senderE164,
      args.nowMs ?? Date.now(),
      args.ownerE164s ?? []
    );
    if (!next) return false;
    const write = await (supabase
      .from("ai_flow_runs")
      .update({
        context: { ...context, routing: next },
        updated_at: new Date().toISOString()
      })
      .eq("id", args.runId)
      .eq("business_id", args.businessId)
      .eq("revision", read.data.revision)
      .select("id") as Promise<{ data: { id: string }[] | null; error: { message: string } | null }>);
    if (write.error) return false;
    return (write.data ?? []).length > 0;
  } catch {
    return false;
  }
}
