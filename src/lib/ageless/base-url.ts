/**
 * Owner-pasted Ageless API origin. The portal has not named the host, so
 * the only check we can make is "this is a public https URL", the same
 * refusal custom integrations use. Polling still does not call it until
 * the path catalog is published.
 */
import { isBareIpHost, isPrivateOrLoopbackHost } from "@/lib/db/custom-integrations";

const MAX_LEN = 300;

export type AgelessBaseUrlResult =
  | { ok: true; url: string }
  | { ok: false; reason: "base_url_invalid" | "base_url_private" };

export function parseAgelessApiBaseUrl(raw: string): AgelessBaseUrlResult {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_LEN) return { ok: false, reason: "base_url_invalid" };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: "base_url_invalid" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "base_url_invalid" };
  if (url.username || url.password) return { ok: false, reason: "base_url_invalid" };
  if (url.search || url.hash) return { ok: false, reason: "base_url_invalid" };
  if (
    !url.hostname.includes(".") ||
    url.hostname.startsWith(".") ||
    url.hostname.endsWith(".")
  ) {
    return { ok: false, reason: "base_url_invalid" };
  }
  if (isPrivateOrLoopbackHost(url.hostname)) return { ok: false, reason: "base_url_private" };
  if (isBareIpHost(url.hostname)) return { ok: false, reason: "base_url_invalid" };
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  return { ok: true, url: `${url.origin}${path}` };
}
