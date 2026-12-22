/**
 * Square REST calls for a connected business: locations, customers,
 * catalog variations, payment links, and refunds.
 *
 * Access tokens are refreshed when they are inside the skew window, and
 * once more after a 401. An invalid_grant wipes the row so the card asks
 * the owner to reconnect instead of failing every booking forever.
 */
import {
  SQUARE_REFRESH_SKEW_MS,
  squareHost,
  type SquareEnvironment
} from "@/lib/square/config";
import { SquareOAuthError, parseSquareErrorEntries, squareErrorDetail } from "@/lib/square/errors";
import { squareHttp, type SquareHttpResult } from "@/lib/square/http";
import { refreshSquareToken } from "@/lib/square/oauth";
import {
  customerCreateBody,
  customerSearchBody,
  firstCustomerId,
  parseCatalogVariations,
  parseCustomerIds,
  parseCreatedCustomerId,
  parseMerchantName,
  parsePaymentLink,
  parseSquareCustomerContact,
  parseSquarePayment,
  parseSquarePaymentsList,
  parseSquareLocations,
  paymentLinkBody,
  pickActiveLocation,
  squareCurrency,
  type SquareCatalogVariation,
  type SquareLocation,
  type SquarePaymentRecord
} from "@/lib/square/payloads";
import type { SquareConnectionRow } from "@/lib/db/square-connections";
import {
  markSquareNeedsReauth,
  updateSquareTokens
} from "@/lib/db/square-connections";

type FetchImpl = typeof fetch;

function mustOk(result: SquareHttpResult, fallback: string): unknown {
  if (result.status >= 200 && result.status < 300) return result.body;
  const squareErrors = parseSquareErrorEntries(result.body);
  if (result.status === 401) {
    throw new SquareOAuthError(
      "invalid_grant",
      squareErrorDetail(result.body, fallback),
      result.status,
      squareErrors
    );
  }
  throw new SquareOAuthError(
    "request_failed",
    squareErrorDetail(result.body, fallback),
    result.status,
    squareErrors
  );
}

function tokenDue(conn: SquareConnectionRow, now: number): boolean {
  if (!conn.token_expires_at) return true;
  const expires = Date.parse(conn.token_expires_at);
  if (Number.isNaN(expires)) return true;
  return expires - now < SQUARE_REFRESH_SKEW_MS;
}

async function refreshConnection(
  conn: SquareConnectionRow,
  fetchImpl: FetchImpl | undefined
): Promise<SquareConnectionRow> {
  try {
    const refreshed = await refreshSquareToken(conn.refreshToken, conn.environment, fetchImpl);
    await updateSquareTokens(conn.business_id, refreshed);
    return {
      ...conn,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      token_expires_at: refreshed.expiresAt.toISOString(),
      is_active: true,
      needs_reauth: false
    };
  } catch (err) {
    if (err instanceof SquareOAuthError && err.code === "invalid_grant") {
      await markSquareNeedsReauth(conn.business_id);
    }
    throw err;
  }
}

async function squareAuthorized(
  conn: SquareConnectionRow,
  req: { method: "GET" | "POST" | "DELETE"; path: string; body?: unknown },
  fetchImpl?: FetchImpl,
  now = Date.now()
): Promise<{ body: unknown; conn: SquareConnectionRow }> {
  let current = conn;
  if (tokenDue(conn, now)) current = await refreshConnection(conn, fetchImpl);
  const call = (token: string) =>
    squareHttp({
      url: `${squareHost(current.environment)}${req.path}`,
      method: req.method,
      headers: { Authorization: `Bearer ${token}` },
      body: req.body,
      fetchImpl
    });
  const first = await call(current.accessToken);
  if (first.status !== 401) return { body: mustOk(first, "Square request failed"), conn: current };
  current = await refreshConnection(current, fetchImpl);
  return { body: mustOk(await call(current.accessToken), "Square request failed"), conn: current };
}

async function bearerGet(
  accessToken: string,
  environment: SquareEnvironment,
  path: string,
  fetchImpl?: FetchImpl
): Promise<unknown> {
  const result = await squareHttp({
    url: `${squareHost(environment)}${path}`,
    method: "GET",
    headers: { Authorization: `Bearer ${accessToken}` },
    fetchImpl
  });
  return mustOk(result, "Square request failed");
}

export async function loadSquareAccount(
  accessToken: string,
  environment: SquareEnvironment,
  merchantId: string,
  fetchImpl?: FetchImpl
): Promise<{ location: SquareLocation; merchantName: string }> {
  const locations = parseSquareLocations(
    await bearerGet(accessToken, environment, "/v2/locations", fetchImpl)
  );
  const location = pickActiveLocation(locations);
  if (!location) {
    throw new SquareOAuthError("no_location", "Square has no active location");
  }
  let merchantName = location.name;
  try {
    const name = parseMerchantName(
      await bearerGet(accessToken, environment, `/v2/merchants/${encodeURIComponent(merchantId)}`, fetchImpl)
    );
    if (name) merchantName = name;
  } catch {
    // The location name still labels the card when the merchant read fails.
  }
  return { location, merchantName };
}

export async function listSquareCatalog(
  conn: SquareConnectionRow,
  fetchImpl?: FetchImpl
): Promise<SquareCatalogVariation[]> {
  const items: SquareCatalogVariation[] = [];
  let cursor: string | null = null;
  // Pages share one refresh. Square rotates the refresh token, so a second
  // refresh in the same listing would present the token we just replaced.
  let current = conn;
  for (let page = 0; page < 3; page += 1) {
    const path = cursor
      ? `/v2/catalog/list?types=ITEM&cursor=${encodeURIComponent(cursor)}`
      : "/v2/catalog/list?types=ITEM";
    const authorized = await squareAuthorized(current, { method: "GET", path }, fetchImpl);
    current = authorized.conn;
    const parsed = parseCatalogVariations(authorized.body);
    items.push(...parsed.items);
    if (!parsed.cursor) break;
    cursor = parsed.cursor;
  }
  return items;
}

export async function upsertSquareCustomer(
  conn: SquareConnectionRow,
  input: { name: string; email: string; phone: string; idempotencyKey: string },
  fetchImpl?: FetchImpl
): Promise<string | null> {
  let current = conn;
  const byEmailResult = await squareAuthorized(
    current,
    {
      method: "POST",
      path: "/v2/customers/search",
      body: customerSearchBody("email_address", input.email)
    },
    fetchImpl
  );
  current = byEmailResult.conn;
  const byEmail = firstCustomerId(byEmailResult.body);
  if (byEmail) return byEmail;
  if (input.phone.length > 0) {
    const byPhoneResult = await squareAuthorized(
      current,
      {
        method: "POST",
        path: "/v2/customers/search",
        body: customerSearchBody("phone_number", input.phone)
      },
      fetchImpl
    );
    current = byPhoneResult.conn;
    const byPhone = firstCustomerId(byPhoneResult.body);
    if (byPhone) return byPhone;
  }
  const created = await squareAuthorized(
    current,
    {
      method: "POST",
      path: "/v2/customers",
      body: customerCreateBody(input)
    },
    fetchImpl
  );
  return parseCreatedCustomerId(created.body);
}

/**
 * Square customer ids whose profile carries any of these emails or
 * phones (exact search, no creation). Privacy erasure uses this to
 * find customer-only ledger rows: a POS payment can store customer_id
 * before email/phone resolve, and with no local email/phone row the
 * Square profile is the only link back to the person.
 */
export async function findSquareCustomerIds(
  conn: SquareConnectionRow,
  input: { emails: string[]; phones: string[] },
  fetchImpl?: FetchImpl
): Promise<{ customerIds: string[]; conn: SquareConnectionRow }> {
  let current = conn;
  const ids = new Set<string>();
  const searches: Array<["email_address" | "phone_number", string]> = [
    ...input.emails.map((email): ["email_address", string] => ["email_address", email]),
    ...input.phones.map((phone): ["phone_number", string] => ["phone_number", phone])
  ];
  for (const [field, value] of searches) {
    const result = await squareAuthorized(
      current,
      {
        method: "POST",
        path: "/v2/customers/search",
        body: customerSearchBody(field, value)
      },
      fetchImpl
    );
    current = result.conn;
    for (const id of parseCustomerIds(result.body)) ids.add(id);
  }
  return { customerIds: [...ids], conn: current };
}

export async function createSquarePaymentLink(
  conn: SquareConnectionRow,
  input: {
    idempotencyKey: string;
    amountCents: number;
    currency: string;
    title: string;
    kind: "full" | "deposit";
    catalogObjectId: string | null;
    redirectUrl: string;
    referenceId: string;
    customerId: string | null;
  },
  fetchImpl?: FetchImpl
): Promise<{ id: string; url: string; orderId: string | null }> {
  if (!conn.locationId) {
    throw new SquareOAuthError("no_location", "Square has no location for this business");
  }
  const authorized = await squareAuthorized(
    conn,
    {
      method: "POST",
      path: "/v2/online-checkout/payment-links",
      body: paymentLinkBody({
        idempotencyKey: input.idempotencyKey,
        locationId: conn.locationId,
        customerId: input.customerId,
        amountCents: input.amountCents,
        currency: input.currency,
        title: input.title,
        kind: input.kind,
        catalogObjectId: input.catalogObjectId,
        redirectUrl: input.redirectUrl,
        referenceId: input.referenceId
      })
    },
    fetchImpl
  );
  const link = parsePaymentLink(authorized.body);
  if (!link) {
    throw new SquareOAuthError("request_failed", "Square did not return a checkout link");
  }
  return link;
}

export async function deleteSquarePaymentLink(
  conn: SquareConnectionRow,
  linkId: string,
  fetchImpl?: FetchImpl
): Promise<void> {
  await squareAuthorized(
    conn,
    { method: "DELETE", path: `/v2/online-checkout/payment-links/${encodeURIComponent(linkId)}` },
    fetchImpl
  );
}

export async function refundSquarePayment(
  conn: SquareConnectionRow,
  input: { paymentId: string; amountCents: number; currency: string; idempotencyKey: string },
  fetchImpl?: FetchImpl
): Promise<void> {
  await squareAuthorized(
    conn,
    {
      method: "POST",
      path: "/v2/refunds",
      body: {
        idempotency_key: input.idempotencyKey,
        payment_id: input.paymentId,
        reason: "The appointment time was taken before payment finished",
        amount_money: { amount: input.amountCents, currency: squareCurrency(input.currency) }
      }
    },
    fetchImpl
  );
}

/**
 * One page of GET /v2/payments (POS included; needs PAYMENTS_READ).
 * Scoped to the connection's location when it has one, so a merchant
 * shared with another business at a different location never lists
 * that business's sales into this sync. The caller threads `conn`
 * through pages like listSquareCatalog, so a refresh happens at most
 * once.
 */
export async function listSquarePaymentsPage(
  conn: SquareConnectionRow,
  input: { beginTime: string; cursor: string | null },
  fetchImpl?: FetchImpl
): Promise<{ payments: SquarePaymentRecord[]; cursor: string | null; conn: SquareConnectionRow }> {
  const params = new URLSearchParams({
    begin_time: input.beginTime,
    sort_order: "ASC",
    limit: "100"
  });
  if (conn.locationId) params.set("location_id", conn.locationId);
  if (input.cursor) params.set("cursor", input.cursor);
  const authorized = await squareAuthorized(
    conn,
    { method: "GET", path: `/v2/payments?${params.toString()}` },
    fetchImpl
  );
  const parsed = parseSquarePaymentsList(authorized.body);
  return { payments: parsed.payments, cursor: parsed.cursor, conn: authorized.conn };
}

/** One payment by id (refund webhooks carry only the refund, not totals). */
export async function getSquarePayment(
  conn: SquareConnectionRow,
  paymentId: string,
  fetchImpl?: FetchImpl
): Promise<{ payment: SquarePaymentRecord | null; conn: SquareConnectionRow }> {
  const authorized = await squareAuthorized(
    conn,
    { method: "GET", path: `/v2/payments/${encodeURIComponent(paymentId)}` },
    fetchImpl
  );
  const body = authorized.body as { payment?: unknown } | null;
  return { payment: parseSquarePayment(body?.payment), conn: authorized.conn };
}

/** A Square customer's email/phone for POS attribution (CUSTOMERS_READ). */
export async function getSquareCustomerContact(
  conn: SquareConnectionRow,
  customerId: string,
  fetchImpl?: FetchImpl
): Promise<{
  email: string | null;
  phone: string | null;
  conn: SquareConnectionRow;
}> {
  const authorized = await squareAuthorized(
    conn,
    { method: "GET", path: `/v2/customers/${encodeURIComponent(customerId)}` },
    fetchImpl
  );
  return { ...parseSquareCustomerContact(authorized.body), conn: authorized.conn };
}
