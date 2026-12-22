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

/** Every customer id in a /v2/customers/search response. */
export function parseCustomerIds(body: unknown): string[] {
  if (typeof body !== "object" || body === null) return [];
  const customers = (body as { customers?: unknown }).customers;
  if (!Array.isArray(customers)) return [];
  const ids: string[] = [];
  for (const customer of customers) {
    if (typeof customer !== "object" || customer === null) continue;
    const id = (customer as { id?: unknown }).id;
    if (typeof id === "string" && id.length > 0) ids.push(id);
  }
  return ids;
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

/**
 * One Square Payment, reduced to the revenue-ledger fields. Amounts are
 * Square's own split: amountCents excludes tip, gross is amount + tip,
 * refundedCents is refunded_money so far.
 */
export type SquarePaymentRecord = {
  id: string;
  orderId: string | null;
  locationId: string | null;
  status: string;
  sourceType: string | null;
  amountCents: number;
  tipCents: number;
  refundedCents: number;
  currency: string;
  customerId: string | null;
  buyerEmail: string | null;
  createdAt: string;
  updatedAt: string | null;
};

function moneyField(row: Record<string, unknown>, key: string): { amount: number; currency: string | null } {
  const money = row[key];
  if (typeof money !== "object" || money === null) return { amount: 0, currency: null };
  const amount = (money as { amount?: unknown }).amount;
  const currency = (money as { currency?: unknown }).currency;
  return {
    amount: typeof amount === "number" && Number.isInteger(amount) && amount > 0 ? amount : 0,
    currency: typeof currency === "string" && currency.length > 0 ? currency : null
  };
}

function stringField(row: Record<string, unknown>, key: string): string | null {
  const value = row[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** A Square Payment object, or null when it cannot key a ledger row. */
export function parseSquarePayment(raw: unknown): SquarePaymentRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const row = raw as Record<string, unknown>;
  const id = stringField(row, "id");
  const status = stringField(row, "status");
  const createdAt = stringField(row, "created_at");
  if (!id || !status || !createdAt || Number.isNaN(Date.parse(createdAt))) return null;
  const amount = moneyField(row, "amount_money");
  const tip = moneyField(row, "tip_money");
  const refunded = moneyField(row, "refunded_money");
  const buyerEmail = stringField(row, "buyer_email_address");
  return {
    id,
    orderId: stringField(row, "order_id"),
    locationId: stringField(row, "location_id"),
    status,
    sourceType: stringField(row, "source_type"),
    amountCents: amount.amount,
    tipCents: tip.amount,
    refundedCents: refunded.amount,
    currency: squareCurrency(amount.currency ?? tip.currency ?? refunded.currency ?? "USD"),
    customerId: stringField(row, "customer_id"),
    buyerEmail: buyerEmail ? buyerEmail.trim().toLowerCase() : null,
    createdAt,
    updatedAt: stringField(row, "updated_at")
  };
}

/** GET /v2/payments page: the parseable payments plus the next cursor. */
export function parseSquarePaymentsList(body: unknown): {
  payments: SquarePaymentRecord[];
  cursor: string | null;
} {
  if (typeof body !== "object" || body === null) return { payments: [], cursor: null };
  const row = body as { payments?: unknown; cursor?: unknown };
  const cursor = typeof row.cursor === "string" && row.cursor.length > 0 ? row.cursor : null;
  if (!Array.isArray(row.payments)) return { payments: [], cursor };
  const payments: SquarePaymentRecord[] = [];
  for (const raw of row.payments) {
    const payment = parseSquarePayment(raw);
    if (payment) payments.push(payment);
  }
  return { payments, cursor };
}

/**
 * A Square customer phone as E.164, or null. Square stores whatever the
 * merchant typed; contacts key on E.164, so a bare 10-digit number is
 * read as US and an 11-digit 1-prefixed number loses the trunk digit
 * into the country code. Anything else keeps its leading + or fails.
 */
function normalizeSquarePhone(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("+")) return digits.length >= 7 ? `+${digits}` : null;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

/** GET /v2/customers/{id}: the contact channels POS attribution matches on. */
export function parseSquareCustomerContact(body: unknown): {
  email: string | null;
  phone: string | null;
} {
  if (typeof body !== "object" || body === null) return { email: null, phone: null };
  const customer = (body as { customer?: unknown }).customer;
  if (typeof customer !== "object" || customer === null) return { email: null, phone: null };
  const row = customer as Record<string, unknown>;
  const email = stringField(row, "email_address");
  return {
    email: email ? email.trim().toLowerCase() : null,
    phone: normalizeSquarePhone(stringField(row, "phone_number"))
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
  /** The full Payment object when the event carries a parseable one. */
  payment: SquarePaymentRecord | null;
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
      refundStatus: null,
      payment: null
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
      refundStatus: null,
      payment: null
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
    refundStatus: refundRow && typeof refundRow.status === "string" ? refundRow.status : null,
    payment: parseSquarePayment(payment)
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
