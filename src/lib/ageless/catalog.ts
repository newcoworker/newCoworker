/**
 * What Ageless AI has actually published, and the source label we file.
 *
 * Public surface, October 2026:
 * - Zapier lists two instant triggers, New Contact (`newPatientContact`)
 *   and Booking Request (`bookingRequest`), and one write, Update Client
 *   Status. Auth type is "other". No base URL, header name, or sample JSON.
 * - Aesthetic Record's help page is the reverse direction: the clinic
 *   generates a key and pastes it into the Ageless portal so Ageless pushes
 *   name, email, phone, and assessment notes.
 *
 * `PUBLISHED_AGELESS_API` stays null on every field until the developer
 * portal documents them. The poller refuses to call the network while any
 * required field is null, so a saved key cannot be sent to a guessed host.
 */

/** Flow `from_matches` value and lead-submission source. */
export const AGELESS_AI_SOURCE = "ageless_ai";

/** contacts.lead_source and the contact tag. Human label, not the flow key. */
export const AGELESS_LEAD_LABEL = "Ageless AI";

/**
 * First poll, and any poll with no cursor, looks back this far. A null
 * cursor must not download the whole account and text old patients.
 */
export const AGELESS_FIRST_POLL_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/**
 * Fields the portal still has to give us before polling can run.
 * `apiKeyPrefix` may be "" (send the key with no prefix) but null means
 * the scheme is unknown, which is the same as unpublished.
 */
export type AgelessApiCatalog = {
  listContactsPath: string | null;
  apiKeyHeader: string | null;
  apiKeyPrefix: string | null;
  sinceQueryParam: string | null;
};

export const PUBLISHED_AGELESS_API: AgelessApiCatalog = {
  listContactsPath: null,
  apiKeyHeader: null,
  apiKeyPrefix: null,
  sinceQueryParam: null
};

/** Codes the integrations API returns so the card and the docs stay aligned. */
export const AGELESS_PORTAL_GAPS = [
  "api_base_url",
  "api_key_header",
  "api_key_prefix",
  "list_contacts_path",
  "since_query_param",
  "new_contact_json_sample",
  "webhook_signing"
] as const;

export type AgelessPortalGap = (typeof AGELESS_PORTAL_GAPS)[number];

export function agelessApiIsPublished(
  catalog: AgelessApiCatalog = PUBLISHED_AGELESS_API
): boolean {
  return Boolean(
    catalog.listContactsPath &&
      catalog.apiKeyHeader &&
      catalog.sinceQueryParam &&
      catalog.apiKeyPrefix !== null
  );
}
