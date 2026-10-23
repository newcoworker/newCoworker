/**
 * Ageless list-contacts client.
 *
 * The published catalog has no path and no auth header, so the default
 * call returns `api_unpublished` and does not touch the network. Tests
 * inject a catalog and a fetch to prove the request shape for the day
 * the portal fills those fields in.
 */
import { agelessApiIsPublished, type AgelessApiCatalog, PUBLISHED_AGELESS_API } from "@/lib/ageless/catalog";
import { parseAgelessApiBaseUrl } from "@/lib/ageless/base-url";
import { parseAgelessLead, type AgelessLead } from "@/lib/ageless/parse";

export type AgelessFetch = (url: string, init: RequestInit) => Promise<Response>;

export type AgelessListResult =
  | { ok: true; leads: AgelessLead[]; skipped: number }
  | {
      ok: false;
      reason:
        | "api_unpublished"
        | "missing_credentials"
        | "missing_base_url"
        | "base_url_rejected"
        | "http_error"
        | "invalid_response";
      status?: number;
      message: string;
    };

const LIST_KEYS = ["contacts", "data", "results", "patients", "items", "leads"];

function joinUrl(base: string, path: string): URL {
  const relative = path.startsWith("/") ? path.slice(1) : path;
  return new URL(relative, `${base}/`);
}

function extractList(json: unknown): unknown[] | null {
  if (Array.isArray(json)) return json;
  if (!json || typeof json !== "object") return null;
  const obj = json as Record<string, unknown>;
  for (const key of LIST_KEYS) {
    if (Array.isArray(obj[key])) return obj[key];
  }
  return null;
}

export async function listAgelessContacts(input: {
  apiKey: string | null;
  apiBaseUrl: string | null;
  since: string | null;
  catalog?: AgelessApiCatalog;
  fetchImpl?: AgelessFetch;
}): Promise<AgelessListResult> {
  const catalog = input.catalog ?? PUBLISHED_AGELESS_API;
  if (!agelessApiIsPublished(catalog)) {
    return {
      ok: false,
      reason: "api_unpublished",
      message: "Ageless has not published the list-contacts path or the auth header"
    };
  }
  const apiKey = input.apiKey?.trim() ?? "";
  if (!apiKey) {
    return { ok: false, reason: "missing_credentials", message: "No Ageless API key is saved" };
  }
  const base = input.apiBaseUrl?.trim() ?? "";
  if (!base) {
    return { ok: false, reason: "missing_base_url", message: "No Ageless API base URL is saved" };
  }
  const parsed = parseAgelessApiBaseUrl(base);
  if (!parsed.ok) {
    return {
      ok: false,
      reason: "base_url_rejected",
      message: parsed.reason === "base_url_private" ? "API base URL is a private host" : "API base URL is not a public https URL"
    };
  }
  const url = joinUrl(parsed.url, catalog.listContactsPath!);
  if (input.since) url.searchParams.set(catalog.sinceQueryParam!, input.since);
  const fetchImpl = input.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(url.toString(), {
      method: "GET",
      redirect: "manual",
      headers: {
        accept: "application/json",
        [catalog.apiKeyHeader!]: `${catalog.apiKeyPrefix}${apiKey}`
      },
      signal: AbortSignal.timeout(15_000)
    });
  } catch (err) {
    const aborted = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      reason: "http_error",
      message: aborted ? "Ageless API timed out" : err instanceof Error ? err.message : "Ageless API unreachable"
    };
  }
  if (response.status >= 300 && response.status < 400) {
    return { ok: false, reason: "http_error", status: response.status, message: "Ageless API redirected" };
  }
  if (response.status === 204) return { ok: true, leads: [], skipped: 0 };
  if (!response.ok) {
    return {
      ok: false,
      reason: "http_error",
      status: response.status,
      message: `Ageless API returned ${response.status}`
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(await response.text());
  } catch {
    return { ok: false, reason: "invalid_response", message: "Ageless API did not return JSON" };
  }
  const rows = extractList(json);
  if (!rows) {
    return { ok: false, reason: "invalid_response", message: "Ageless API JSON had no contact list" };
  }
  const leads: AgelessLead[] = [];
  let skipped = 0;
  for (const row of rows) {
    const parsedLead = parseAgelessLead(row);
    if (!parsedLead.ok) {
      skipped += 1;
      continue;
    }
    leads.push(parsedLead.lead);
  }
  return { ok: true, leads, skipped };
}
