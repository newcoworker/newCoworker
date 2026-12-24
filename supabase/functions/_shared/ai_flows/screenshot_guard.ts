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

/**
 * Named screenshots: a browse step may publish its shot under a name
 * (`screenshotName: "lead_info"`), and a later send/offer step may attach
 * several by name (`attachScreenshots: ["lead_info", "houses"]`) or every
 * published shot in capture order (`attachScreenshots: "all"`), capped at
 * MAX_ATTACH_SCREENSHOTS. The registry rides in scope.vars as a JSON string
 * under SCREENSHOT_REGISTRY_VAR so it persists across parks/resumes exactly
 * like `screenshot_path` does. It shares the extraction namespace, so every
 * path read back out passes tenantScreenshotPath before signing/attaching:
 * a crafted registry naming another tenant's prefix selects nothing.
 */

/** Scope var holding the named-screenshot registry (JSON array string). */
export const SCREENSHOT_REGISTRY_VAR = "__screenshot_paths";

/** Most screenshots one text/email may carry (the ShowcaseMLS three). */
export const MAX_ATTACH_SCREENSHOTS = 3;

/** Registry entries kept per run; older names fall off past this. */
const MAX_REGISTRY_ENTRIES = 10;

/** What a send/offer step asks to attach: named shots in list order, or all. */
export type AttachScreenshots = string[] | "all";

export type NamedScreenshot = { name: string; path: string };

/** Parse the registry var tolerantly: anything malformed reads as empty. */
export function parseScreenshotRegistry(value: unknown): NamedScreenshot[] {
  let raw: unknown = value;
  if (typeof value === "string") {
    if (!value.trim()) return [];
    try {
      raw = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(raw)) return [];
  const out: NamedScreenshot[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const name = (entry as { name?: unknown }).name;
    const path = (entry as { path?: unknown }).path;
    if (typeof name !== "string" || !name.trim()) continue;
    if (typeof path !== "string" || !path.trim()) continue;
    const key = name.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: key, path: path.trim() });
  }
  return out;
}

/**
 * Publish (or clear) one named screenshot, returning the new registry var
 * value. Re-publishing a name updates its path in place, keeping capture
 * order; an empty path removes the name, so a failed re-capture never
 * leaves a stale shot attached under that name (mirrors how a failed
 * capture clears `screenshot_path`).
 */
export function publishNamedScreenshot(
  registryValue: unknown,
  name: string,
  path: string
): string {
  const entries = parseScreenshotRegistry(registryValue);
  const key = name.trim();
  const cleanPath = path.trim();
  const at = entries.findIndex((e) => e.name === key);
  if (!cleanPath) {
    if (at >= 0) entries.splice(at, 1);
  } else if (at >= 0) {
    entries[at] = { name: key, path: cleanPath };
  } else {
    entries.push({ name: key, path: cleanPath });
  }
  return JSON.stringify(entries.slice(-MAX_REGISTRY_ENTRIES));
}

/**
 * The screenshot paths a send should attach, tenant-guarded and deduped.
 *
 * - `attach` undefined: the legacy single latest shot (`screenshot_path`),
 *   exactly what `attachScreenshot: true` has always sent.
 * - a name list: those names in list order; a name never published (its
 *   browse step failed/skipped) is simply absent, the text still goes out.
 * - `"all"`: every named shot in capture order, plus the latest unnamed
 *   shot appended when it is not already among them.
 * Capped at MAX_ATTACH_SCREENSHOTS either way.
 */
export function selectScreenshotPaths(
  businessId: string,
  registryValue: unknown,
  attach: AttachScreenshots | undefined,
  latestPath: unknown
): string[] {
  const latest = tenantScreenshotPath(businessId, latestPath);
  if (attach === undefined) return latest ? [latest] : [];
  const registry = parseScreenshotRegistry(registryValue);
  const picked: string[] = [];
  const push = (value: unknown) => {
    const path = tenantScreenshotPath(businessId, value);
    if (path && !picked.includes(path)) picked.push(path);
  };
  if (attach === "all") {
    for (const entry of registry) push(entry.path);
    if (latest) push(latest);
  } else {
    const byName = new Map(registry.map((e) => [e.name, e.path]));
    for (const name of attach) push(byName.get(name.trim()));
  }
  return picked.slice(0, MAX_ATTACH_SCREENSHOTS);
}
