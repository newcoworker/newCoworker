/**
 * Pure Square request and response shapes. No network, so the booking
 * charge (full price or deposit, catalog item or ad-hoc line) can be
 * pinned without a merchant account.
 */

export type SquareLocation = {
  id: string;
  name: string;
  status: string;
  currency: string;
};

export type SquareCatalogVariation = {
  id: string;
  name: string;
  priceCents: number | null;
  currency: string | null;
};

export type SquareTokenSet = {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  merchantId: string;
};

export function squareCurrency(code: string): string {
  return code.trim().toUpperCase();
}

export function formatSquareMoney(cents: number, currency: string, locale: string): string {
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: squareCurrency(currency)
  }).format(cents / 100);
}

function splitPersonName(name: string): { givenName: string; familyName: string | null } {
  const trimmed = name.trim().replace(/\s+/g, " ");
  const space = trimmed.indexOf(" ");
  if (space === -1) return { givenName: trimmed, familyName: null };
  return { givenName: trimmed.slice(0, space), familyName: trimmed.slice(space + 1) };
}

export function parseSquareTokenResponse(body: unknown): SquareTokenSet | null {
  if (typeof body !== "object" || body === null) return null;
  const row = body as Record<string, unknown>;
  const accessToken = typeof row.access_token === "string" ? row.access_token : "";
  const refreshToken = typeof row.refresh_token === "string" ? row.refresh_token : "";
  const merchantId = typeof row.merchant_id === "string" ? row.merchant_id : "";
  const expiresAt = typeof row.expires_at === "string" ? new Date(row.expires_at) : null;
  if (!accessToken || !refreshToken || !merchantId || !expiresAt || Number.isNaN(expiresAt.getTime())) {
    return null;
  }
  return { accessToken, refreshToken, expiresAt, merchantId };
}

/** Refresh responses sometimes omit a rotated refresh token. */
export function parseSquareRefreshResponse(
  body: unknown
): { accessToken: string; refreshToken: string | null; expiresAt: Date } | null {
  if (typeof body !== "object" || body === null) return null;
  const row = body as Record<string, unknown>;
  const accessToken = typeof row.access_token === "string" ? row.access_token : "";
  const refreshToken = typeof row.refresh_token === "string" ? row.refresh_token : null;
  const expiresAt = typeof row.expires_at === "string" ? new Date(row.expires_at) : null;
  if (!accessToken || !expiresAt || Number.isNaN(expiresAt.getTime())) return null;
  return { accessToken, refreshToken, expiresAt };
}

export function parseSquareLocations(body: unknown): SquareLocation[] {
  if (typeof body !== "object" || body === null) return [];
  const list = (body as { locations?: unknown }).locations;
  if (!Array.isArray(list)) return [];
  const out: SquareLocation[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== "string" || row.id.length === 0) continue;
    out.push({
      id: row.id,
      name: typeof row.name === "string" && row.name.length > 0 ? row.name : row.id,
      status: typeof row.status === "string" ? row.status : "",
      currency: typeof row.currency === "string" && row.currency.length > 0 ? row.currency : "USD"
    });
  }
  return out;
}

export function pickActiveLocation(locations: SquareLocation[]): SquareLocation | null {
  return locations.find((location) => location.status === "ACTIVE") ?? null;
}

export function parseMerchantName(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const merchant = (body as { merchant?: unknown }).merchant;
  if (typeof merchant !== "object" || merchant === null) return null;
  const name = (merchant as { business_name?: unknown }).business_name;
  return typeof name === "string" && name.trim().length > 0 ? name.trim() : null;
}

export function parseCatalogVariations(body: unknown): {
  items: SquareCatalogVariation[];
  cursor: string | null;
} {
  if (typeof body !== "object" || body === null) return { items: [], cursor: null };
  const row = body as { objects?: unknown; cursor?: unknown };
  const cursor = typeof row.cursor === "string" && row.cursor.length > 0 ? row.cursor : null;
  if (!Array.isArray(row.objects)) return { items: [], cursor };
  const items: SquareCatalogVariation[] = [];
  for (const object of row.objects) {
    if (typeof object !== "object" || object === null) continue;
    const item = object as { item_data?: unknown };
    const data = item.item_data;
    if (typeof data !== "object" || data === null) continue;
    const itemName = (data as { name?: unknown }).name;
    const label = typeof itemName === "string" && itemName.trim().length > 0 ? itemName.trim() : "Item";
    const variations = (data as { variations?: unknown }).variations;
    if (!Array.isArray(variations)) continue;
    for (const variation of variations) {
      if (typeof variation !== "object" || variation === null) continue;
      const v = variation as { id?: unknown; item_variation_data?: unknown };
      if (typeof v.id !== "string" || v.id.length === 0) continue;
      const vData = v.item_variation_data;
      const vName =
        typeof vData === "object" && vData !== null
          ? (vData as { name?: unknown }).name
          : null;
      const price =
        typeof vData === "object" && vData !== null
          ? (vData as { price_money?: unknown }).price_money
          : null;
      const amount =
        typeof price === "object" && price !== null ? (price as { amount?: unknown }).amount : null;
      const currency =
        typeof price === "object" && price !== null
          ? (price as { currency?: unknown }).currency
          : null;
      const variationName = typeof vName === "string" ? vName.trim() : "";
      const name =
        variationName.length > 0 && variationName.toLowerCase() !== "regular"
          ? `${label} (${variationName})`
          : label;
      items.push({
        id: v.id,
        name,
        priceCents: typeof amount === "number" && Number.isInteger(amount) ? amount : null,
        currency: typeof currency === "string" && currency.length > 0 ? currency : null
      });
    }
  }
  return { items, cursor };
}

export function firstCustomerId(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const customers = (body as { customers?: unknown }).customers;
  if (!Array.isArray(customers)) return null;
  const first = customers[0];
  if (typeof first !== "object" || first === null) return null;
  const id = (first as { id?: unknown }).id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

export function parseCreatedCustomerId(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const customer = (body as { customer?: unknown }).customer;
  if (typeof customer !== "object" || customer === null) return null;
  const id = (customer as { id?: unknown }).id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

export function parsePaymentLink(
  body: unknown
): { id: string; url: string; orderId: string | null } | null {
  if (typeof body !== "object" || body === null) return null;
  const link = (body as { payment_link?: unknown }).payment_link;
  if (typeof link !== "object" || link === null) return null;
  const row = link as Record<string, unknown>;
  const id = typeof row.id === "string" ? row.id : "";
  const url = typeof row.url === "string" ? row.url : "";
  if (!id || !url) return null;
  const orderId = typeof row.order_id === "string" && row.order_id.length > 0 ? row.order_id : null;
  return { id, url, orderId };
}

export function customerSearchBody(field: "email_address" | "phone_number", value: string): {
  query: { filter: Record<string, { exact: string }> };
} {
  return { query: { filter: { [field]: { exact: value } } } };
}

export function customerCreateBody(input: {
  idempotencyKey: string;
  name: string;
  email: string;
  phone: string;
}): Record<string, unknown> {
  const { givenName, familyName } = splitPersonName(input.name);
  return {
    idempotency_key: input.idempotencyKey,
    given_name: givenName,
    ...(familyName ? { family_name: familyName } : {}),
    email_address: input.email,
    phone_number: input.phone
  };
}

export function paymentLinkBody(input: {
  idempotencyKey: string;
  locationId: string;
  customerId: string | null;
  amountCents: number;
  currency: string;
  title: string;
  kind: "full" | "deposit";
  catalogObjectId: string | null;
  redirectUrl: string;
  referenceId: string;
}): Record<string, unknown> {
  const line: Record<string, unknown> = {
    quantity: "1",
    base_price_money: {
      amount: input.amountCents,
      currency: squareCurrency(input.currency)
    }
  };
  if (input.catalogObjectId) {
    line.catalog_object_id = input.catalogObjectId;
  } else {
    line.name = input.kind === "deposit" ? `${input.title} deposit` : input.title;
  }
  return {
    idempotency_key: input.idempotencyKey,
    description: input.kind === "deposit" ? `Deposit for ${input.title}` : input.title,
    payment_note: "New Coworker booking", // pragma: allowlist secret
    checkout_options: {
      redirect_url: input.redirectUrl,
      ask_for_shipping_address: false
    },
    order: {
      location_id: input.locationId,
      ...(input.customerId ? { customer_id: input.customerId } : {}),
      reference_id: input.referenceId,
      line_items: [line],
      metadata: { ncw_payment_id: input.referenceId }
    }
  };
}

/** Square payment.updated (and payment.created) object, or null. */
export function parseSquarePaymentEvent(body: unknown): {
  type: string;
  merchantId: string;
  paymentId: string | null;
  orderId: string | null;
  referenceId: string | null;
  paymentStatus: string | null;
  refundStatus: string | null;
} | null {
  if (typeof body !== "object" || body === null) return null;
  const row = body as Record<string, unknown>;
  const type = typeof row.type === "string" ? row.type : "";
  const merchantId = typeof row.merchant_id === "string" ? row.merchant_id : "";
  if (!type || !merchantId) return null;
  const data = row.data;
  if (typeof data !== "object" || data === null) {
    return {
      type,
      merchantId,
      paymentId: null,
      orderId: null,
      referenceId: null,
      paymentStatus: null,
      refundStatus: null
    };
  }
  const object = (data as { object?: unknown }).object;
  if (typeof object !== "object" || object === null) {
    return {
      type,
      merchantId,
      paymentId: null,
      orderId: null,
      referenceId: null,
      paymentStatus: null,
      refundStatus: null
    };
  }
  const payment = (object as { payment?: unknown }).payment;
  const refund = (object as { refund?: unknown }).refund;
  const paymentRow = typeof payment === "object" && payment !== null ? (payment as Record<string, unknown>) : null;
  const refundRow = typeof refund === "object" && refund !== null ? (refund as Record<string, unknown>) : null;
  return {
    type,
    merchantId,
    paymentId:
      paymentRow && typeof paymentRow.id === "string"
        ? paymentRow.id
        : refundRow && typeof refundRow.payment_id === "string"
          ? refundRow.payment_id
          : null,
    orderId: paymentRow && typeof paymentRow.order_id === "string" ? paymentRow.order_id : null,
    referenceId:
      paymentRow && typeof paymentRow.reference_id === "string" ? paymentRow.reference_id : null,
    paymentStatus: paymentRow && typeof paymentRow.status === "string" ? paymentRow.status : null,
    refundStatus: refundRow && typeof refundRow.status === "string" ? refundRow.status : null
  };
}

export type SquarePaymentEventAction = "fulfill" | "fail" | "ignore";

/**
 * What a payment webhook should do given the row we already stored.
 *
 * A completed charge on a failed or canceled row still has to be booked
 * or refunded. The Square link stays payable after our hold ends, after
 * a failed payment event, and after disconnect cancels the row.
 */
export function paymentEventAction(currentStatus: string, squareStatus: string): SquarePaymentEventAction {
  if (
    currentStatus === "booked" ||
    currentStatus === "refunded" ||
    currentStatus === "needs_refund"
  ) {
    return "ignore";
  }
  if (squareStatus === "COMPLETED") return "fulfill";
  if (squareStatus === "FAILED" || squareStatus === "CANCELED") {
    return currentStatus === "pending" || currentStatus === "fulfilling" ? "fail" : "ignore";
  }
  return "ignore";
}

export type PublicPaymentPhase =
  | "pending"
  | "booked"
  | "expired"
  | "canceled"
  | "refunding"
  | "failed";

export function publicPaymentPhase(status: string, expiresAtMs: number, now: number): PublicPaymentPhase {
  if (status === "booked") return "booked";
  if (status === "needs_refund" || status === "refunded") return "refunding";
  if (status === "canceled") return "canceled";
  if (status === "failed") return "failed";
  if (status === "pending" || status === "fulfilling") {
    return expiresAtMs < now ? "expired" : "pending";
  }
  return "failed";
}

/** A pending checkout still blocks the slot. A fulfill in flight blocks it even past expiry. */
export function holdIsActive(status: string, expiresAtMs: number, now: number): boolean {
  if (status === "fulfilling") return true;
  if (status === "pending") return expiresAtMs > now;
  return false;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}
