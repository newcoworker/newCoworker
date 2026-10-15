/**
 * Tenant guard for the `screenshot_path` scope var.
 *
 * The var is normally WORKER-written (`${business_id}/${run_id}/step-N.jpg`,
 * see storeScreenshot), but it lives in the same `scope.vars` namespace as
 * extraction outputs, an owner can name an extract field `screenshot_path`,
 * and extraction VALUES come from inbound text a stranger controls. The
 * consuming sinks (send_email attachment download, route_to_team MMS
 * signing) read the screenshots bucket with the service role, so without a
 * check a crafted value naming another tenant's `businessId/runId/...` path
 * could exfiltrate that tenant's screenshot. The UUIDs make such paths
 * unguessable in practice; this guard makes the invariant structural
 * instead of probabilistic: a path is usable only under THIS run's own
 * business prefix, anything else reads as "no screenshot".
 */

/**
 * The newest usable screenshot among the paths a run stored.
 *
 * Worker paths look like `<business>/<run>/step-N.jpg`, with an optional
 * variant (`step-N-before.jpg`). A later step beats an earlier one. On the
 * same step the plain shot beats a variant, because the variant is the page
 * before the action and the plain shot is the page the flow meant to keep.
 * Anything that is not an image under this tenant's prefix is ignored.
 */
const SCREENSHOT_FILE_RE = /\/step-(\d+)(?:-([a-z0-9]+))?\.(?:jpe?g|png)$/i;

export function latestScreenshotPath(businessId: string, paths: readonly unknown[]): string {
  let best = "";
  let bestRank = -1;
  for (const value of paths) {
    const path = tenantScreenshotPath(businessId, value);
    if (!path) continue;
    const file = SCREENSHOT_FILE_RE.exec(path);
    if (!file) continue;
    const step = Number(file[1]);
    const variant = file[2] ?? "";
    // Plain shot of a step outranks that step's variant, and any later step
    // outranks an earlier one.
    const rank = step * 10 + (variant ? 1 : 2);
    if (rank > bestRank) {
      best = path;
      bestRank = rank;
    }
  }
  return best;
}

/**
 * Did the send actually carry media? An empty list, a null slot, and a
 * missing argument are all "the text went out with no picture".
 */
export function flowMediaSent(
  mediaUrls: readonly (string | null | undefined)[] | null | undefined
): boolean {
  if (!mediaUrls) return false;
  return mediaUrls.some((u) => typeof u === "string" && u.length > 0);
}

/** The run's screenshot path, or "" unless it sits under the tenant's prefix. */
export function tenantScreenshotPath(businessId: string, value: unknown): string {
  if (typeof value !== "string") return "";
  const path = value.trim();
  if (!path.startsWith(`${businessId}/`)) return "";
  // Reject traversal-ish shapes outright; worker-written paths never carry them.
  if (path.includes("..") || path.includes("\\")) return "";
  return path;
}
