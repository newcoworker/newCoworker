/**
 * square_connections and square_booking_payments stores.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => defaultClientSpy())
}));
vi.mock("@/lib/integrations/secrets", () => ({
  encryptIntegrationSecret: vi.fn((v: string | null | undefined) => (v ? `enc(${v})` : null)),
  decryptIntegrationSecret: vi.fn((v: string | null | undefined) => {
    if (!v) return null;
    const match = /^enc\((.*)\)$/.exec(v);
    return match ? match[1] : null;
  })
}));

import {
  deleteSquareConnection,
  getActiveSquareConnection,
  getPublicSquareConnection,
  getSquareConnection,
  listActiveSquareConnections,
  listSquareConnectionsByMerchant,
  markSquareNeedsReauth,
  updateSquarePaymentsSyncState,
  updateSquareTokens,
  upsertSquareConnection
} from "@/lib/db/square-connections";
import {
  cancelOpenSquarePayments,
  claimSquarePaymentFulfillment,
  findSquarePaymentForWebhook,
  getSquarePaymentByResume,
  insertSquarePayment,
  listOpenSquarePaymentLinks,
  listPendingSquareHoldStarts,
  parseSquareBookingIntent,
  saveSquareCheckoutLink,
  setSquarePaymentStatus
} from "@/lib/db/square-payments";

const BIZ = "11111111-1111-4111-8111-111111111111";
const NOW = Date.parse("2026-01-05T16:00:00.000Z");

function chain(result: unknown) {
  const c: Record<string, unknown> = {};
  const self = () => c;
  for (const method of ["select", "insert", "update", "delete", "eq", "in", "gte", "lt"]) {
    c[method] = vi.fn(self);
  }
  c.single = vi.fn(async () => result);
  c.maybeSingle = vi.fn(async () => result);
  c.then = (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve);
  return c;
}

/** One Supabase client. Each from() takes the next result. */
function use(...results: unknown[]) {
  const chains = results.map((result) => chain(result));
  let i = 0;
  defaultClientSpy.mockResolvedValueOnce({
    from: () => chains[Math.min(i++, chains.length - 1)]
  });
  return chains;
}

const STORED = {
  id: "sq-1",
  business_id: BIZ,
  merchant_id: "M1",
  merchant_name: "Scar Fairy",
  location_id: "LOC",
  location_name: "Studio",
  currency: "USD",
  access_token_encrypted: "enc(at)",
  refresh_token_encrypted: "enc(rt)",
  token_expires_at: "2030-01-01T00:00:00.000Z",
  scopes: null,
  environment: "production",
  is_active: true,
  needs_reauth: false,
  payments_synced_at: null,
  payments_sync_cursor: null,
  payments_sync_error: null,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z"
};

const INTENT = {
  token: "ncb_" + "a".repeat(64),
  startIso: "2026-01-05T16:00:00.000Z",
  durationMinutes: 30,
  name: "Liz",
  email: "liz@example.com",
  phone: "+14805550100"
};

function payment(over: Record<string, unknown> = {}) {
  return {
    id: "pay-1",
    business_id: BIZ,
    resume_token: "resume",
    meeting_type_id: null,
    kind: "full",
    amount_cents: 5000,
    currency: "USD",
    status: "pending",
    start_at: "2026-01-05T16:00:00.000Z",
    start_local: null,
    attendee_email: "liz@example.com",
    square_payment_id: null,
    square_order_id: null,
    square_payment_link_id: "link-1",
    checkout_url: "https://pay",
    square_customer_id: null,
    catalog_object_id: null,
    intent: INTENT,
    expires_at: "2026-01-05T16:30:00.000Z",
    paid_at: null,
    booked_event_id: null,
    manage_link: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-05T16:00:00.000Z",
    ...over
  };
}

const NEW_PAYMENT = {
  businessId: BIZ,
  meetingTypeId: null,
  kind: "deposit" as const,
  amountCents: 2500,
  currency: "usd",
  startAt: "2026-01-05T16:00:00.000Z",
  startLocal: "9:00 AM",
  attendeeEmail: " Liz@Example.com ",
  catalogObjectId: null,
  intent: INTENT,
  expiresAt: new Date("2026-01-05T16:30:00.000Z")
};

beforeEach(() => {
  defaultClientSpy.mockReset();
});

describe("square connections", () => {
  it("decrypts a token pair and refuses a broken one", async () => {
    use({ data: null, error: null });
    await expect(getSquareConnection(BIZ)).resolves.toBeNull();
    use({ data: null, error: { message: "down" } });
    await expect(getSquareConnection(BIZ)).rejects.toThrow(/getSquareConnection: down/);

    use({ data: { ...STORED, access_token_encrypted: "", refresh_token_encrypted: "" }, error: null });
    await expect(getSquareConnection(BIZ)).resolves.toMatchObject({ accessToken: "", locationId: "LOC" });

    use({ data: { ...STORED, location_id: null, access_token_encrypted: "", refresh_token_encrypted: "" }, error: null });
    await expect(getSquareConnection(BIZ)).resolves.toMatchObject({ locationId: "" });

    use({ data: { ...STORED, refresh_token_encrypted: "" }, error: null });
    await expect(getSquareConnection(BIZ)).rejects.toThrow(/no stored token pair/);

    use({ data: { ...STORED, access_token_encrypted: "garbage" }, error: null });
    await expect(getSquareConnection(BIZ)).rejects.toThrow(/no stored token pair/);

    use({ data: STORED, error: null });
    await expect(getSquareConnection(BIZ)).resolves.toMatchObject({ accessToken: "at", refreshToken: "rt" });

    use({ data: { ...STORED, location_id: null }, error: null });
    await expect(getSquareConnection(BIZ)).resolves.toMatchObject({ accessToken: "at", locationId: "" });
  });

  it("treats inactive, reauth, and empty grants as not collectable", async () => {
    use({ data: null, error: null });
    await expect(getActiveSquareConnection(BIZ)).resolves.toBeNull();
    use({ data: { ...STORED, is_active: false }, error: null });
    await expect(getActiveSquareConnection(BIZ)).resolves.toBeNull();
    use({ data: { ...STORED, needs_reauth: true }, error: null });
    await expect(getActiveSquareConnection(BIZ)).resolves.toBeNull();
    use({ data: { ...STORED, access_token_encrypted: "", refresh_token_encrypted: "" }, error: null });
    await expect(getActiveSquareConnection(BIZ)).resolves.toBeNull();
    use({ data: STORED, error: null });
    await expect(getActiveSquareConnection(BIZ)).resolves.toMatchObject({ accessToken: "at" });
  });

  it("projects a public row without ciphertext", async () => {
    use({ data: null, error: { message: "down" } });
    await expect(getPublicSquareConnection(BIZ)).rejects.toThrow(/getPublicSquareConnection/);
    use({ data: null, error: null });
    await expect(getPublicSquareConnection(BIZ)).resolves.toBeNull();
    use({ data: STORED, error: null });
    await expect(getPublicSquareConnection(BIZ)).resolves.toMatchObject({ has_tokens: true });
    use({ data: { ...STORED, access_token_encrypted: "" }, error: null });
    const pub = await getPublicSquareConnection(BIZ);
    expect(pub?.has_tokens).toBe(false);
    expect(pub).not.toHaveProperty("access_token_encrypted");
  });

  it("updates an existing connection and inserts a new one", async () => {
    const [read, write] = use({ data: { id: "sq-1" }, error: null }, { data: STORED, error: null });
    await expect(
      upsertSquareConnection({
        businessId: BIZ,
        merchantId: "M1",
        merchantName: "Scar Fairy",
        locationId: "LOC",
        locationName: "Studio",
        currency: "USD",
        accessToken: "at",
        refreshToken: "rt",
        expiresAt: new Date("2030-01-01T00:00:00.000Z"),
        environment: "production"
      })
    ).resolves.toMatchObject({ has_tokens: true });
    expect(write.update).toHaveBeenCalled();
    expect(read.insert).not.toHaveBeenCalled();

    const [, inserted] = use({ data: null, error: null }, { data: STORED, error: null });
    await upsertSquareConnection({
      businessId: BIZ,
      merchantId: "M1",
      merchantName: null,
      locationId: "LOC",
      locationName: null,
      currency: "USD",
      accessToken: "at",
      refreshToken: "rt",
      expiresAt: new Date("2030-01-01T00:00:00.000Z"),
      environment: "sandbox"
    });
    expect(inserted.insert).toHaveBeenCalled();

    use({ data: null, error: { message: "read" } });
    await expect(
      upsertSquareConnection({
        businessId: BIZ,
        merchantId: "M1",
        merchantName: null,
        locationId: "LOC",
        locationName: null,
        currency: "USD",
        accessToken: "at",
        refreshToken: "rt",
        expiresAt: new Date(),
        environment: "production"
      })
    ).rejects.toThrow(/read/);

    use({ data: { id: "sq-1" }, error: null }, { data: null, error: { message: "write" } });
    await expect(
      upsertSquareConnection({
        businessId: BIZ,
        merchantId: "M1",
        merchantName: null,
        locationId: "LOC",
        locationName: null,
        currency: "USD",
        accessToken: "at",
        refreshToken: "rt",
        expiresAt: new Date(),
        environment: "production"
      })
    ).rejects.toThrow(/write/);

    use({ data: null, error: null }, { data: null, error: { message: "insert" } });
    await expect(
      upsertSquareConnection({
        businessId: BIZ,
        merchantId: "M1",
        merchantName: null,
        locationId: "LOC",
        locationName: null,
        currency: "USD",
        accessToken: "at",
        refreshToken: "rt",
        expiresAt: new Date(),
        environment: "production"
      })
    ).rejects.toThrow(/insert/);
  });

  it("updates tokens, marks reauth, lists a merchant, and deletes", async () => {
    use({ error: { message: "tok" } });
    await expect(
      updateSquareTokens(BIZ, { accessToken: "a", refreshToken: "r", expiresAt: new Date() })
    ).rejects.toThrow(/updateSquareTokens/);
    use({ error: null });
    await expect(
      updateSquareTokens(BIZ, { accessToken: "a", refreshToken: "r", expiresAt: new Date() })
    ).resolves.toBeUndefined();

    use({ error: { message: "re" } });
    await expect(markSquareNeedsReauth(BIZ)).rejects.toThrow(/markSquareNeedsReauth/);
    const [wiped] = use({ error: null });
    await markSquareNeedsReauth(BIZ);
    expect(wiped.update).toHaveBeenCalledWith(expect.objectContaining({ needs_reauth: true, access_token_encrypted: "" }));

    use({ data: null, error: { message: "list" } });
    await expect(listSquareConnectionsByMerchant("M1")).rejects.toThrow(/listSquareConnectionsByMerchant/);
    use({ data: null, error: null });
    await expect(listSquareConnectionsByMerchant("M1")).resolves.toEqual([]);
    use({ data: [STORED], error: null });
    await expect(listSquareConnectionsByMerchant("M1")).resolves.toEqual([
      expect.objectContaining({ accessToken: "at" })
    ]);

    use({ error: { message: "del" } });
    await expect(deleteSquareConnection(BIZ)).rejects.toThrow(/deleteSquareConnection/);
    use({ error: null });
    await expect(deleteSquareConnection(BIZ)).resolves.toBeUndefined();
  });

  it("lists active connections for the payments sync, skipping wiped pairs", async () => {
    use({ data: null, error: { message: "down" } });
    await expect(listActiveSquareConnections()).rejects.toThrow(/listActiveSquareConnections: down/);
    use({ data: null, error: null });
    await expect(listActiveSquareConnections()).resolves.toEqual([]);
    use({
      data: [
        STORED,
        { ...STORED, id: "sq-2", access_token_encrypted: "", refresh_token_encrypted: "" }
      ],
      error: null
    });
    const rows = await listActiveSquareConnections();
    expect(rows.map((r) => r.id)).toEqual(["sq-1"]);
  });

  it("updates only the named payments-sync state fields", async () => {
    const chains = use({ error: null });
    await updateSquarePaymentsSyncState(BIZ, {
      syncedAt: "2026-12-21T11:17:00.000Z",
      cursor: null,
      error: null
    });
    expect(chains[0].update).toHaveBeenCalledWith(
      expect.objectContaining({
        payments_synced_at: "2026-12-21T11:17:00.000Z",
        payments_sync_cursor: null,
        payments_sync_error: null
      })
    );
    const errorOnly = use({ error: null });
    await updateSquarePaymentsSyncState(BIZ, { error: "insufficient_scopes" });
    const updateArg = (errorOnly[0].update as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(updateArg).toMatchObject({ payments_sync_error: "insufficient_scopes" });
    expect(updateArg).not.toHaveProperty("payments_synced_at");
    use({ error: null });
    await updateSquarePaymentsSyncState(BIZ, { syncedAt: null });
    use({ error: { message: "down" } });
    await expect(updateSquarePaymentsSyncState(BIZ, { error: null })).rejects.toThrow(
      /updateSquarePaymentsSyncState: down/
    );
  });
});

describe("square payments", () => {
  it("parses a booking intent", () => {
    expect(parseSquareBookingIntent(null)).toBeNull();
    expect(parseSquareBookingIntent({ token: "" })).toBeNull();
    expect(parseSquareBookingIntent({ token: "t", startIso: "" })).toBeNull();
    expect(parseSquareBookingIntent({ token: "t", startIso: "s", durationMinutes: 1.5 })).toBeNull();
    expect(parseSquareBookingIntent({
      token: "t",
      startIso: "s",
      durationMinutes: 30,
      name: "n",
      email: 1,
      phone: "p"
    })).toBeNull();
    expect(parseSquareBookingIntent(INTENT)).toMatchObject({ email: "liz@example.com" });
    expect(parseSquareBookingIntent({
      ...INTENT,
      note: "hi",
      intakeAnswers: { a: 1 },
      notifyEarlier: true,
      visitorTimeZone: null,
      locale: "es",
      meetingTypeSlug: "facial"
    })).toMatchObject({ note: "hi", locale: "es", visitorTimeZone: null });
    expect(parseSquareBookingIntent({ ...INTENT, visitorTimeZone: 1, locale: 1 })).not.toHaveProperty(
      "visitorTimeZone"
    );
    // Campaign attribution rides the intent so fulfillment can stamp it.
    expect(
      parseSquareBookingIntent({
        ...INTENT,
        bookingRef: "spring-promo",
        bookingLinkCode: "abc123"
      })
    ).toMatchObject({ bookingRef: "spring-promo", bookingLinkCode: "abc123" });
    expect(
      parseSquareBookingIntent({ ...INTENT, bookingRef: 1, bookingLinkCode: 1 })
    ).not.toHaveProperty("bookingRef");
  });

  it("inserts a checkout and reuses the open row on a slot collision", async () => {
    const [inserted] = use({ data: payment(), error: null });
    const created = await insertSquarePayment(NEW_PAYMENT);
    expect(created.reused).toBe(false);
    expect(inserted.insert).toHaveBeenCalledWith(expect.objectContaining({ attendee_email: "liz@example.com" }));

    use(
      { data: null, error: { message: "dup", code: "23505" } },
      { data: payment({ expires_at: "2099-01-01T00:00:00.000Z" }), error: null }
    );
    await expect(insertSquarePayment(NEW_PAYMENT)).resolves.toMatchObject({ reused: true });

    const expired = payment({ expires_at: "2020-01-01T00:00:00.000Z" });
    const fresh = payment({
      id: "pay-2",
      checkout_url: null,
      expires_at: "2099-01-01T00:00:00.000Z"
    });
    const [, , retired] = use(
      { data: null, error: { message: "dup", code: "23505" } },
      { data: expired, error: null },
      { data: { id: "pay-1" }, error: null },
      { data: fresh, error: null }
    );
    await expect(insertSquarePayment(NEW_PAYMENT)).resolves.toMatchObject({
      reused: false,
      row: { id: "pay-2" }
    });
    expect(retired.update).toHaveBeenCalledWith(expect.objectContaining({ status: "canceled" }));

    use(
      { data: null, error: { message: "dup", code: "23505" } },
      { data: payment({ status: "fulfilling", expires_at: "2020-01-01T00:00:00.000Z" }), error: null }
    );
    await expect(insertSquarePayment(NEW_PAYMENT)).resolves.toMatchObject({
      reused: true,
      row: { status: "fulfilling" }
    });

    use(
      { data: null, error: { message: "dup", code: "23505" } },
      { data: expired, error: null },
      { data: null, error: null },
      { data: payment({ id: "pay-3", expires_at: "2099-01-01T00:00:00.000Z" }), error: null }
    );
    await expect(insertSquarePayment(NEW_PAYMENT)).resolves.toMatchObject({
      reused: true,
      row: { id: "pay-3" }
    });

    use(
      { data: null, error: { message: "dup", code: "23505" } },
      { data: expired, error: null },
      { data: null, error: null },
      { data: null, error: null },
      { data: fresh, error: null }
    );
    await expect(insertSquarePayment(NEW_PAYMENT)).resolves.toMatchObject({
      reused: false,
      row: { id: "pay-2" }
    });

    use(
      { data: null, error: { message: "dup", code: "23505" } },
      { data: expired, error: null },
      { data: null, error: null },
      { data: expired, error: null }
    );
    await expect(insertSquarePayment(NEW_PAYMENT)).rejects.toThrow(/could not be retired/);

    use(
      { data: null, error: { message: "dup", code: "23505" } },
      { data: expired, error: null },
      { data: { id: "pay-1" }, error: null },
      { data: null, error: { message: "dup", code: "23505" } },
      { data: expired, error: null }
    );
    await expect(insertSquarePayment(NEW_PAYMENT)).rejects.toThrow(/could not be retired/);

    use(
      { data: null, error: { message: "dup", code: "23505" } },
      { data: expired, error: null },
      { data: null, error: { message: "cancel" } }
    );
    await expect(insertSquarePayment(NEW_PAYMENT)).rejects.toThrow(/retireExpiredPendingSquarePayment/);

    use({ data: null, error: { message: "dup", code: "23505" } }, { data: null, error: null });
    await expect(insertSquarePayment(NEW_PAYMENT)).rejects.toThrow(/not readable/);

    use({ data: null, error: { message: "boom" } });
    await expect(insertSquarePayment(NEW_PAYMENT)).rejects.toThrow(/boom/);

    use({ data: null, error: { message: "dup", code: "23505" } }, { data: null, error: { message: "find" } });
    await expect(insertSquarePayment(NEW_PAYMENT)).rejects.toThrow(/find/);
  });

  it("reused pending checkout takes the later visit's attribution", async () => {
    const dup = { data: null, error: { message: "dup", code: "23505" } };
    const open = (intent: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
      data: payment({ intent, expires_at: "2099-01-01T00:00:00.000Z", ...over }),
      error: null
    });
    const tagged = {
      ...NEW_PAYMENT,
      intent: { ...INTENT, bookingRef: "spring-promo", bookingLinkCode: "abc123" }
    };

    // Later tagged visit overwrites the untagged pending row's intent.
    const updated = payment({
      intent: { ...INTENT, bookingRef: "spring-promo", bookingLinkCode: "abc123" },
      expires_at: "2099-01-01T00:00:00.000Z"
    });
    const [, , updateChain] = use(dup, open(INTENT), { data: updated, error: null });
    const reused = await insertSquarePayment(tagged);
    expect(reused).toMatchObject({
      reused: true,
      row: { intent: { bookingRef: "spring-promo", bookingLinkCode: "abc123" } }
    });
    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({
        intent: expect.objectContaining({ bookingRef: "spring-promo", bookingLinkCode: "abc123" })
      })
    );
    expect(updateChain.eq).toHaveBeenCalledWith("id", "pay-1");
    expect(updateChain.eq).toHaveBeenCalledWith("status", "pending");
    // Regression: the attribution-only update must not rewrite
    // updated_at. Fulfillment claims the row with a compare-and-swap on
    // updated_at and a missed claim is treated as "wait" (webhook still
    // returns 200, Square never retries), so bumping it here could
    // strand a payment that lands during reuse.
    const updateMock = updateChain.update as unknown as { mock: { calls: unknown[][] } };
    const updatePayload = updateMock.mock.calls[0][0] as Record<string, unknown>;
    expect(updatePayload).not.toHaveProperty("updated_at");

    // A field the later visit omits keeps the stored value, either way.
    use(
      dup,
      open({ ...INTENT, bookingRef: "old-ref" }),
      { data: payment({ intent: { ...INTENT, bookingRef: "old-ref", bookingLinkCode: "abc123" } }), error: null }
    );
    await expect(
      insertSquarePayment({ ...NEW_PAYMENT, intent: { ...INTENT, bookingLinkCode: "abc123" } })
    ).resolves.toMatchObject({
      row: { intent: { bookingRef: "old-ref", bookingLinkCode: "abc123" } }
    });
    use(
      dup,
      open({ ...INTENT, bookingLinkCode: "old-code" }),
      { data: payment({ intent: { ...INTENT, bookingRef: "spring-promo", bookingLinkCode: "old-code" } }), error: null }
    );
    await expect(
      insertSquarePayment({ ...NEW_PAYMENT, intent: { ...INTENT, bookingRef: "spring-promo" } })
    ).resolves.toMatchObject({
      row: { intent: { bookingRef: "spring-promo", bookingLinkCode: "old-code" } }
    });

    // Same attribution (or a later visit with none) reuses without writing.
    const sameChains = use(
      dup,
      open({ ...INTENT, bookingRef: "spring-promo", bookingLinkCode: "abc123" })
    );
    await expect(insertSquarePayment(tagged)).resolves.toMatchObject({ reused: true });
    expect(sameChains[1].update).not.toHaveBeenCalled();
    const untaggedChains = use(
      dup,
      open({ ...INTENT, bookingRef: "spring-promo", bookingLinkCode: "abc123" })
    );
    await expect(
      insertSquarePayment({
        ...NEW_PAYMENT,
        intent: { ...INTENT, bookingRef: null, bookingLinkCode: null }
      })
    ).resolves.toMatchObject({
      row: { intent: { bookingRef: "spring-promo", bookingLinkCode: "abc123" } }
    });
    expect(untaggedChains[1].update).not.toHaveBeenCalled();

    // A fulfilling row is never rewritten.
    const fulfillingChains = use(dup, open(INTENT, { status: "fulfilling" }));
    await expect(insertSquarePayment(tagged)).resolves.toMatchObject({
      reused: true,
      row: { status: "fulfilling" }
    });
    expect(fulfillingChains[1].update).not.toHaveBeenCalled();

    // A failed or raced attribution update still reuses the checkout.
    use(dup, open(INTENT), { data: null, error: { message: "write" } });
    await expect(insertSquarePayment(tagged)).resolves.toMatchObject({
      reused: true,
      row: { id: "pay-1" }
    });
    use(dup, open(INTENT), { data: null, error: null });
    await expect(insertSquarePayment(tagged)).resolves.toMatchObject({
      reused: true,
      row: { id: "pay-1" }
    });
  });

  it("loads a row by resume token, id, and webhook keys", async () => {
    use({ data: null, error: { message: "r" } });
    await expect(getSquarePaymentByResume("tok")).rejects.toThrow(/getSquarePaymentByResume/);
    use({ data: null, error: null });
    await expect(getSquarePaymentByResume("tok")).resolves.toBeNull();
    use({ data: payment({ intent: { nope: true } }), error: null });
    await expect(getSquarePaymentByResume("tok")).rejects.toThrow(/unreadable/);

    use({ data: null, error: { message: "id" } });
    await expect(
      findSquarePaymentForWebhook({ referenceId: BIZ, orderId: null, paymentId: null })
    ).rejects.toThrow(/getSquarePaymentById/);

    use({ data: payment(), error: null });
    await expect(
      findSquarePaymentForWebhook({ referenceId: BIZ, orderId: null, paymentId: null })
    ).resolves.toMatchObject({ id: "pay-1" });

    use({ data: null, error: { message: "ord" } });
    await expect(
      findSquarePaymentForWebhook({ referenceId: "not-uuid", orderId: "O", paymentId: "P" })
    ).rejects.toThrow(/ord/);

    use({ data: payment(), error: null });
    await expect(
      findSquarePaymentForWebhook({ referenceId: null, orderId: "O", paymentId: null })
    ).resolves.toMatchObject({ id: "pay-1" });

    use({ data: null, error: { message: "pay" } });
    await expect(
      findSquarePaymentForWebhook({ referenceId: null, orderId: null, paymentId: "P" })
    ).rejects.toThrow(/pay/);

    use({ data: null, error: null });
    await expect(
      findSquarePaymentForWebhook({ referenceId: null, orderId: null, paymentId: "P" })
    ).resolves.toBeNull();
    await expect(
      findSquarePaymentForWebhook({ referenceId: null, orderId: null, paymentId: null })
    ).resolves.toBeNull();

    use({ data: null, error: null });
    use({ data: null, error: null }, { data: payment(), error: null });
    await expect(
      findSquarePaymentForWebhook({ referenceId: BIZ, orderId: "O", paymentId: "P" })
    ).resolves.toMatchObject({ id: "pay-1" });
  });

  it("saves a link and writes status extras only when they are set", async () => {
    use({ error: { message: "link" } });
    await expect(
      saveSquareCheckoutLink("pay-1", { url: "https://pay", linkId: "L", orderId: null, customerId: null })
    ).rejects.toThrow(/saveSquareCheckoutLink/);
    const [saved] = use({ error: null });
    await saveSquareCheckoutLink("pay-1", { url: "https://pay", linkId: "L", orderId: "O", customerId: "C" });
    expect(saved.update).toHaveBeenCalledWith(expect.objectContaining({ square_order_id: "O" }));

    use({ error: { message: "st" } });
    await expect(setSquarePaymentStatus("pay-1", "failed")).rejects.toThrow(/setSquarePaymentStatus/);
    const [bare] = use({ error: null });
    await setSquarePaymentStatus("pay-1", "pending");
    const bareUpdate = bare.update as ReturnType<typeof vi.fn>;
    expect(bareUpdate.mock.calls[0][0]).not.toHaveProperty("square_payment_id");
    const [full] = use({ error: null });
    await setSquarePaymentStatus("pay-1", "booked", {
      squarePaymentId: "P",
      paidAt: "2026-01-05T16:00:00.000Z",
      bookedEventId: null,
      manageLink: "/book/manage/t"
    });
    expect(full.update).toHaveBeenCalledWith(
      expect.objectContaining({ square_payment_id: "P", manage_link: "/book/manage/t" })
    );
  });

  it("claims fulfillment once", async () => {
    use({ data: null, error: null });
    await expect(claimSquarePaymentFulfillment("missing", NOW)).resolves.toEqual({
      decision: "ignore",
      row: null
    });
    for (const status of ["booked", "refunded", "needs_refund"]) {
      use({ data: payment({ status }), error: null });
      await expect(claimSquarePaymentFulfillment("pay-1", NOW)).resolves.toMatchObject({ decision: "already" });
    }
    use({ data: payment({ status: "fulfilling", updated_at: new Date(NOW).toISOString() }), error: null });
    await expect(claimSquarePaymentFulfillment("pay-1", NOW)).resolves.toMatchObject({ decision: "wait" });
    use({ data: payment({ status: "failed" }), error: null });
    use({ data: payment({ status: "fulfilling" }), error: null });
    await expect(claimSquarePaymentFulfillment("pay-1", NOW)).resolves.toMatchObject({ decision: "claim" });
    use({ data: payment({ status: "canceled" }), error: null });
    use({ data: payment({ status: "fulfilling" }), error: null });
    await expect(claimSquarePaymentFulfillment("pay-1", NOW)).resolves.toMatchObject({ decision: "claim" });

    use({
      data: payment({ status: "fulfilling", updated_at: new Date(NOW - 2 * 60 * 1000).toISOString() }),
      error: null
    });
    use({ data: payment({ status: "fulfilling" }), error: null });
    await expect(claimSquarePaymentFulfillment("pay-1", NOW)).resolves.toMatchObject({ decision: "claim" });

    use({ data: payment(), error: null });
    use({ data: null, error: { message: "claim" } });
    await expect(claimSquarePaymentFulfillment("pay-1", NOW)).rejects.toThrow(/claim/);

    use({ data: payment(), error: null });
    use({ data: null, error: null });
    await expect(claimSquarePaymentFulfillment("pay-1", NOW)).resolves.toMatchObject({ decision: "wait" });
  });

  it("lists holds and open links, and cancels open checkouts", async () => {
    use({ data: null, error: { message: "holds" } });
    await expect(listPendingSquareHoldStarts(BIZ, "a", "b")).rejects.toThrow(/holds/);
    use({ data: null, error: null });
    await expect(listPendingSquareHoldStarts(BIZ, "a", "b", undefined, NOW)).resolves.toEqual([]);
    use({
      data: [
        { id: "keep", start_at: "2026-01-05T17:00:00.000Z", status: "pending", expires_at: "2026-01-05T18:00:00.000Z" },
        { id: "old", start_at: "2026-01-05T17:00:00.000Z", status: "pending", expires_at: "2026-01-05T15:00:00.000Z" },
        { id: "busy", start_at: "2026-01-05T18:00:00.000Z", status: "fulfilling", expires_at: "2026-01-05T15:00:00.000Z" },
        { id: "self", start_at: "2026-01-05T19:00:00.000Z", status: "pending", expires_at: "2026-01-05T18:00:00.000Z" }
      ],
      error: null
    });
    const holds = await listPendingSquareHoldStarts(BIZ, "a", "b", "self", NOW);
    expect(holds.map((d) => d.toISOString())).toEqual([
      "2026-01-05T17:00:00.000Z",
      "2026-01-05T18:00:00.000Z"
    ]);

    use({ data: null, error: { message: "links" } });
    await expect(listOpenSquarePaymentLinks(BIZ)).rejects.toThrow(/links/);
    use({
      data: [
        { id: "1", square_payment_link_id: "L" },
        { id: "2", square_payment_link_id: "" },
        { id: "3", square_payment_link_id: null }
      ],
      error: null
    });
    await expect(listOpenSquarePaymentLinks(BIZ)).resolves.toEqual([{ id: "1", linkId: "L" }]);
    use({ data: null, error: null });
    await expect(listOpenSquarePaymentLinks(BIZ)).resolves.toEqual([]);

    use({ error: { message: "cancel" } });
    await expect(cancelOpenSquarePayments(BIZ)).rejects.toThrow(/cancel/);
    use({ error: null });
    await expect(cancelOpenSquarePayments(BIZ)).resolves.toBeUndefined();
  });
});
