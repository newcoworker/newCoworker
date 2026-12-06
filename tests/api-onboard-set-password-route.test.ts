import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/stripe/client", () => ({
  getStripe: vi.fn()
}));

vi.mock("@/lib/auth", () => ({
  findAuthUserIdByEmail: vi.fn()
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

// The route dispatches a real verification email on the happy path. Without
// this mock the suite calls the live Resend SDK, and when the test process
// inherits a real RESEND_API_KEY (e.g. a shell that sourced .env), it sends
// actual emails to the Stripe-fixture address paid@example.com.
vi.mock("@/lib/email/client", () => ({
  sendOwnerEmail: vi.fn().mockResolvedValue("email-id")
}));

// Token minting needs an HMAC secret from env (EMAIL_VERIFICATION_TOKEN_SECRET
// or SUPABASE_SERVICE_ROLE_KEY); mock it so the dispatch path is exercised
// deterministically regardless of the host environment.
vi.mock("@/lib/db/businesses", () => ({
  getBusiness: vi.fn()
}));
vi.mock("@/lib/marketing/hq-signed-up-tag", () => ({
  ensureHqSignedUpTag: vi.fn()
}));
vi.mock("@/lib/db/user-preferences", () => ({
  setUserUiLocale: vi.fn()
}));
vi.mock("@/lib/email/verification-token", () => ({
  createEmailVerificationToken: vi.fn(() => "test-verification-token")
}));

vi.mock("@/lib/rate-limit", async () => {
  const actual = await vi.importActual<typeof import("@/lib/rate-limit")>("@/lib/rate-limit");
  return {
    ...actual,
    rateLimitDurable: vi.fn()
  };
});

// The clickwrap ledger write is log-and-continue; mock it so the happy path
// is assertable and its failure mode testable.
vi.mock("@/lib/legal/acceptance", () => ({
  recordAcceptance: vi.fn()
}));

import { POST } from "@/app/api/onboard/set-password/route";
import { findAuthUserIdByEmail } from "@/lib/auth";
import { WEAK_PASSWORD_USER_MESSAGE } from "@/lib/auth-weak-password";
import { sendOwnerEmail } from "@/lib/email/client";
import { recordAcceptance } from "@/lib/legal/acceptance";
import { rateLimitDurable } from "@/lib/rate-limit";
import { getStripe } from "@/lib/stripe/client";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { getBusiness } from "@/lib/db/businesses";
import { ensureHqSignedUpTag } from "@/lib/marketing/hq-signed-up-tag";
import { setUserUiLocale } from "@/lib/db/user-preferences";

const VALID_PASSWORD = "Hunter2-strong";
const VALID_BUSINESS_ID = "11111111-1111-4111-8111-111111111111";
const VALID_EMAIL = "paid@example.com";
const VALID_SESSION_ID = "cs_test_owner";

type FakeAdmin = {
  createUser: ReturnType<typeof vi.fn>;
  // updateUserById is asserted-NOT-called across the suite to lock the
  // create-only contract. We still expose it on the fake so any
  // accidental call would surface as a real invocation rather than a
  // type error.
  updateUserById: ReturnType<typeof vi.fn>;
};

function fakeServiceClient(admin: Partial<FakeAdmin> = {}) {
  const defaults: FakeAdmin = {
    createUser: vi.fn(),
    updateUserById: vi.fn()
  };
  const merged: FakeAdmin = { ...defaults, ...admin };
  return {
    client: { auth: { admin: merged } } as never,
    admin: merged
  };
}

function mockStripeSession(overrides: Record<string, unknown> = {}) {
  vi.mocked(getStripe).mockReturnValue({
    checkout: {
      sessions: {
        retrieve: vi.fn().mockResolvedValue({
          status: "complete",
          payment_status: "paid",
          metadata: { businessId: VALID_BUSINESS_ID },
          customer_details: { email: VALID_EMAIL },
          ...overrides
        })
      }
    }
  } as never);
}

function makeRequest(body: Record<string, unknown>) {
  return new Request("http://localhost:3000/api/onboard/set-password", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // The clickwrap flag is schema-required; individual tests override it
    // to exercise the refusal path.
    body: JSON.stringify({ termsAccepted: true, ...body })
  });
}

describe("api/onboard/set-password route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStripeSession();
    vi.mocked(recordAcceptance).mockResolvedValue();
    vi.mocked(getBusiness).mockResolvedValue(null);
    vi.mocked(ensureHqSignedUpTag).mockResolvedValue(0);
    vi.mocked(rateLimitDurable).mockResolvedValue({
      success: true,
      limit: 10,
      remaining: 9,
      reset: Date.now() + 900000
    });
  });

  it("rejects a request without the clickwrap flag before touching Stripe or auth", async () => {
    const response = await POST(
      makeRequest({ sessionId: VALID_SESSION_ID, password: VALID_PASSWORD, termsAccepted: false })
    );
    expect(response.status).toBe(400);
    expect(vi.mocked(getStripe)).not.toHaveBeenCalled();
    expect(vi.mocked(createSupabaseServiceClient)).not.toHaveBeenCalled();
    expect(vi.mocked(recordAcceptance)).not.toHaveBeenCalled();
  });

  it("records the user-linked clickwrap row after minting the account", async () => {
    const { client } = fakeServiceClient({
      createUser: vi
        .fn()
        .mockResolvedValue({ data: { user: { id: "user-new" } }, error: null })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client);

    const response = await POST(
      makeRequest({ sessionId: VALID_SESSION_ID, password: VALID_PASSWORD })
    );

    expect(response.status).toBe(200);
    expect(vi.mocked(recordAcceptance)).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-new",
        email: VALID_EMAIL,
        businessId: VALID_BUSINESS_ID,
        source: "signup"
      })
    );
  });

  it("still returns 200 when the clickwrap write fails (the dashboard gate re-asks)", async () => {
    const { client } = fakeServiceClient({
      createUser: vi
        .fn()
        .mockResolvedValue({ data: { user: { id: "user-new" } }, error: null })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client);
    vi.mocked(recordAcceptance).mockRejectedValueOnce(new Error("ledger down"));

    const response = await POST(
      makeRequest({ sessionId: VALID_SESSION_ID, password: VALID_PASSWORD })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
  });

  it("returns 429 when the durable per-IP rate limit is exhausted (audit M3)", async () => {
    vi.mocked(rateLimitDurable).mockResolvedValue({
      success: false,
      limit: 10,
      remaining: 0,
      reset: Date.now() + 900000
    });

    const response = await POST(
      makeRequest({ sessionId: VALID_SESSION_ID, password: VALID_PASSWORD })
    );
    const body = await response.json();

    expect(response.status).toBe(429);
    expect(body.ok).toBe(false);
    expect(getStripe).not.toHaveBeenCalled();
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
    expect(rateLimitDurable).toHaveBeenCalledWith(
      expect.stringMatching(/^onboard-set-password:/),
      expect.objectContaining({ maxRequests: 10 })
    );
  });

  it("mints a brand-new auth user without ever calling updateUserById", async () => {
    const { client, admin } = fakeServiceClient({
      createUser: vi
        .fn()
        .mockResolvedValue({ data: { user: { id: "user-new" } }, error: null })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client);

    const response = await POST(
      makeRequest({ sessionId: VALID_SESSION_ID, password: VALID_PASSWORD })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(admin.createUser).toHaveBeenCalledWith(
      expect.objectContaining({
        email: VALID_EMAIL,
        password: VALID_PASSWORD,
        email_confirm: true,
        user_metadata: expect.objectContaining({
          business_id: VALID_BUSINESS_ID
        })
      })
    );
    // Pin the create-only contract: this route NEVER calls
    // updateUserById. Any future change that re-introduces an update
    // path on an existing account is a security regression, see the
    // route's docstring.
    expect(admin.updateUserById).not.toHaveBeenCalled();
    // findAuthUserIdByEmail is only consulted on the duplicate-email
    // failure path, never on the happy path.
    expect(vi.mocked(findAuthUserIdByEmail)).not.toHaveBeenCalled();
    expect(ensureHqSignedUpTag).toHaveBeenCalledWith({
      email: VALID_EMAIL,
      phone: null
    });
    // The post-mint verification email goes to the Stripe session's
    // verified email, through the (mocked) email client, never the
    // live Resend SDK.
    expect(vi.mocked(sendOwnerEmail)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendOwnerEmail)).toHaveBeenCalledWith(
      expect.any(String),
      VALID_EMAIL,
      "Confirm your NewCoworker email",
      expect.objectContaining({
        text: expect.stringContaining("test-verification-token"),
        html: expect.any(String)
      })
    );
  });

  it("seeds a Spanish dashboard for a Mexican signup (ui_locale + cookie + email locale)", async () => {
    const { client } = fakeServiceClient({
      createUser: vi
        .fn()
        .mockResolvedValue({ data: { user: { id: "user-mx" } }, error: null })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client);
    vi.mocked(getBusiness).mockResolvedValue({
      id: VALID_BUSINESS_ID,
      phone: "+525512345678",
      timezone: "America/Mexico_City"
    } as never);

    const response = await POST(
      makeRequest({ sessionId: VALID_SESSION_ID, password: VALID_PASSWORD })
    );
    expect(response.status).toBe(200);
    expect(vi.mocked(setUserUiLocale)).toHaveBeenCalledWith("user-mx", "es");
    expect(ensureHqSignedUpTag).toHaveBeenCalledWith({
      email: VALID_EMAIL,
      phone: "+525512345678"
    });
    // First dashboard paint is Spanish without waiting on a DB read.
    expect(response.headers.get("set-cookie") ?? "").toContain("NEXT_LOCALE=es");
    // The verification email follows the seeded locale (Spanish subject).
    expect(vi.mocked(sendOwnerEmail)).toHaveBeenCalledWith(
      expect.any(String),
      VALID_EMAIL,
      expect.stringContaining("Confirma"),
      expect.anything()
    );
  });

  it("never seeds Spanish for a US signup, and a seed failure stays non-fatal", async () => {
    const { client } = fakeServiceClient({
      createUser: vi
        .fn()
        .mockResolvedValue({ data: { user: { id: "user-us" } }, error: null })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client);
    vi.mocked(getBusiness).mockResolvedValue({
      id: VALID_BUSINESS_ID,
      phone: "+16025550122",
      timezone: "America/Phoenix"
    } as never);

    const usResponse = await POST(
      makeRequest({ sessionId: VALID_SESSION_ID, password: VALID_PASSWORD })
    );
    expect(usResponse.status).toBe(200);
    expect(vi.mocked(setUserUiLocale)).not.toHaveBeenCalled();
    expect(usResponse.headers.get("set-cookie") ?? "").not.toContain("NEXT_LOCALE=es");

    // A read blip during the seed must never fail the 200 (best-effort
    // contract, same as the verification email).
    vi.mocked(getBusiness).mockRejectedValueOnce(new Error("db down"));
    const blipResponse = await POST(
      makeRequest({ sessionId: VALID_SESSION_ID, password: VALID_PASSWORD })
    );
    expect(blipResponse.status).toBe(200);
  });

  it("still returns 200 when the verification email send fails (log-and-continue contract)", async () => {
    const { client } = fakeServiceClient({
      createUser: vi
        .fn()
        .mockResolvedValue({ data: { user: { id: "user-new" } }, error: null })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client);
    vi.mocked(sendOwnerEmail).mockRejectedValueOnce(new Error("resend down"));

    const response = await POST(
      makeRequest({ sessionId: VALID_SESSION_ID, password: VALID_PASSWORD })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.data.ownerEmail).toBe(VALID_EMAIL);
  });

  it("does NOT tag user_metadata.checkout_session_id (provenance-tag mechanism removed with the create-only refactor)", async () => {
    const { client, admin } = fakeServiceClient({
      createUser: vi
        .fn()
        .mockResolvedValue({ data: { user: { id: "user-new" } }, error: null })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client);

    await POST(makeRequest({ sessionId: VALID_SESSION_ID, password: VALID_PASSWORD }));

    const callArgs = admin.createUser.mock.calls[0]?.[0] as { user_metadata?: Record<string, unknown> };
    expect(callArgs?.user_metadata).toBeDefined();
    expect(callArgs?.user_metadata).not.toHaveProperty("checkout_session_id");
  });

  it("returns 409 CONFLICT when the email already has an auth user (TOCTOU defence-in-depth past the upstream /api/checkout gate)", async () => {
    // Reachable only when the upstream `authUserExistsByEmail` gate on
    // /api/checkout was bypassed by a TOCTOU window or when the
    // account is created by a parallel same-session call. The route
    // MUST refuse rather than overwriting the password.
    const { client, admin } = fakeServiceClient({
      createUser: vi.fn().mockResolvedValue({
        data: null,
        error: { message: "User already registered" }
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client);
    vi.mocked(findAuthUserIdByEmail).mockResolvedValue("existing-user");

    const response = await POST(
      makeRequest({ sessionId: VALID_SESSION_ID, password: VALID_PASSWORD })
    );
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("CONFLICT");
    expect(admin.updateUserById).not.toHaveBeenCalled();
    expect(ensureHqSignedUpTag).not.toHaveBeenCalled();
  });

  it("returns 409 CONFLICT on a same-session retry race (Call 1 succeeded, Call 2 finds the email taken)", async () => {
    // Network drop after a successful admin.createUser → client
    // retries with the same sessionId. The route must NOT silently
    // succeed (there's no provenance tag to verify against anymore)
    // and must NOT update. 409 sends the customer to /login, where
    // the password Call 1 set already works.
    const { client, admin } = fakeServiceClient({
      createUser: vi.fn().mockResolvedValue({
        data: null,
        error: { message: "User already registered" }
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client);
    vi.mocked(findAuthUserIdByEmail).mockResolvedValue("user-just-minted-by-call-1");

    const response = await POST(
      makeRequest({ sessionId: VALID_SESSION_ID, password: VALID_PASSWORD })
    );
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.error.code).toBe("CONFLICT");
    expect(admin.updateUserById).not.toHaveBeenCalled();
  });

  it("returns 400 VALIDATION_ERROR when Auth rejects a known-weak password (BA Fitness 422)", async () => {
    // Production log, 2026-09-18, BA Fitness LLC / redacted10@example.com:
    // POST /auth/v1/admin/users → 422
    // "Password is known to be weak and easy to guess, please choose a different one."
    // The JS SDK wraps that as AuthWeakPasswordError with code "weak_password".
    // The customer already passed our composition rules, so this must surface
    // as a 400 they can act on, not the generic 500 "Could not create your account".
    const { client, admin } = fakeServiceClient({
      createUser: vi.fn().mockResolvedValue({
        data: null,
        error: {
          name: "AuthWeakPasswordError",
          message: "Password is known to be weak and easy to guess, please choose a different one.",
          status: 422,
          code: "weak_password",
          reasons: ["pwned"]
        }
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client);
    vi.mocked(findAuthUserIdByEmail).mockResolvedValue(null);

    const response = await POST(
      makeRequest({ sessionId: VALID_SESSION_ID, password: VALID_PASSWORD })
    );
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("VALIDATION_ERROR");
    expect(body.error.message).toBe(WEAK_PASSWORD_USER_MESSAGE);
    expect(admin.updateUserById).not.toHaveBeenCalled();
    // Weak-password is a validation miss, not a duplicate-email collision.
    // Do not spend a user lookup or risk a 409 on this path.
    expect(vi.mocked(findAuthUserIdByEmail)).not.toHaveBeenCalled();
  });

  it("returns 400 when Auth only carries the HIBP message (no SDK code)", async () => {
    // The GoTrue log line for BA Fitness was the 422 string with no extra
    // fields. Message matching must still fire if the SDK shape is thinner.
    const { client, admin } = fakeServiceClient({
      createUser: vi.fn().mockResolvedValue({
        data: null,
        error: {
          message: "Password is known to be weak and easy to guess, please choose a different one."
        }
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client);
    vi.mocked(findAuthUserIdByEmail).mockResolvedValue(null);

    const response = await POST(
      makeRequest({ sessionId: VALID_SESSION_ID, password: VALID_PASSWORD })
    );
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error.code).toBe("VALIDATION_ERROR");
    expect(body.error.message).toBe(WEAK_PASSWORD_USER_MESSAGE);
    expect(admin.updateUserById).not.toHaveBeenCalled();
  });

  it("returns 500 when admin.createUser fails for a non-duplicate reason (no existing user found)", async () => {
    const { client } = fakeServiceClient({
      createUser: vi.fn().mockResolvedValue({
        data: null,
        error: { message: "Database is down" }
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client);
    vi.mocked(findAuthUserIdByEmail).mockResolvedValue(null);

    const response = await POST(
      makeRequest({ sessionId: VALID_SESSION_ID, password: VALID_PASSWORD })
    );
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.error.code).toBe("INTERNAL_SERVER_ERROR");
    expect(body.error.message).toMatch(/Could not create your account/i);
  });

  it("returns 500 when createUser fails with an unrelated 422 (not a weak password)", async () => {
    const { client } = fakeServiceClient({
      createUser: vi.fn().mockResolvedValue({
        data: null,
        error: {
          message: "Email address is invalid",
          status: 422,
          code: "email_address_invalid"
        }
      })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client);
    vi.mocked(findAuthUserIdByEmail).mockResolvedValue(null);

    const response = await POST(
      makeRequest({ sessionId: VALID_SESSION_ID, password: VALID_PASSWORD })
    );
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.error.code).toBe("INTERNAL_SERVER_ERROR");
  });

  it("rejects when the Stripe session is not complete", async () => {
    mockStripeSession({ status: "open" });

    const response = await POST(
      makeRequest({ sessionId: "cs_test_open", password: VALID_PASSWORD })
    );

    expect(response.status).toBe(403);
    expect(vi.mocked(createSupabaseServiceClient)).not.toHaveBeenCalled();
  });

  it("rejects when the Stripe session has not been paid", async () => {
    mockStripeSession({ payment_status: "unpaid" });

    const response = await POST(
      makeRequest({ sessionId: "cs_test_unpaid", password: VALID_PASSWORD })
    );

    expect(response.status).toBe(403);
  });

  it("rejects when the Stripe session is missing businessId or email", async () => {
    mockStripeSession({ metadata: {}, customer_details: null, customer_email: null });

    const response = await POST(
      makeRequest({ sessionId: "cs_test_orphan", password: VALID_PASSWORD })
    );

    expect(response.status).toBe(403);
  });

  it("rejects weak passwords without ever touching auth", async () => {
    const response = await POST(
      makeRequest({ sessionId: "cs_test_weak", password: "short" })
    );
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error.message).toMatch(/password/i);
    expect(vi.mocked(getStripe)).not.toHaveBeenCalled();
    expect(vi.mocked(createSupabaseServiceClient)).not.toHaveBeenCalled();
  });

  it("returns 403 when the Stripe session retrieve throws (bad/expired session id)", async () => {
    vi.mocked(getStripe).mockReturnValue({
      checkout: {
        sessions: {
          retrieve: vi.fn().mockRejectedValue(new Error("No such session"))
        }
      }
    } as never);

    const response = await POST(
      makeRequest({ sessionId: "cs_does_not_exist", password: VALID_PASSWORD })
    );

    expect(response.status).toBe(403);
  });

  it("validates request shape and rejects missing sessionId", async () => {
    const response = await POST(
      makeRequest({ password: VALID_PASSWORD })
    );

    expect(response.status).toBe(400);
  });

  it("falls back to session.customer_email when customer_details is absent", async () => {
    mockStripeSession({ customer_details: null, customer_email: VALID_EMAIL });
    const { client } = fakeServiceClient({
      createUser: vi
        .fn()
        .mockResolvedValue({ data: { user: { id: "user-fallback" } }, error: null })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client);

    const response = await POST(
      makeRequest({ sessionId: "cs_test_fallback_email", password: VALID_PASSWORD })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.ownerEmail).toBe(VALID_EMAIL);
  });

  it("copies a stored signup source onto the new auth user", async () => {
    const stored = {
      first: { at: "2026-10-01T00:00:00.000Z", utm_source: "facebook", fbclid: "IwAR1abc" },
      last: { at: "2026-10-02T00:00:00.000Z", utm_source: "facebook" },
      captured_at: "2026-10-01T00:00:00.000Z"
    };
    vi.mocked(getBusiness).mockResolvedValue({
      id: VALID_BUSINESS_ID,
      phone: "+16025551212",
      timezone: "America/Phoenix",
      signup_attribution: stored
    } as never);
    const { client, admin } = fakeServiceClient({
      createUser: vi
        .fn()
        .mockResolvedValue({ data: { user: { id: "user-attr" } }, error: null })
    });
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(client);

    const response = await POST(
      makeRequest({ sessionId: VALID_SESSION_ID, password: VALID_PASSWORD })
    );
    expect(response.status).toBe(200);
    expect(admin.createUser).toHaveBeenCalledWith(
      expect.objectContaining({
        user_metadata: expect.objectContaining({
          business_id: VALID_BUSINESS_ID,
          signup_attribution: stored
        })
      })
    );

    vi.mocked(getBusiness).mockResolvedValue({
      id: VALID_BUSINESS_ID,
      phone: "+16025551212",
      timezone: "America/Phoenix",
      signup_attribution: { nope: true }
    } as never);
    const junk = await POST(
      makeRequest({ sessionId: VALID_SESSION_ID, password: VALID_PASSWORD })
    );
    expect(junk.status).toBe(200);
    const meta = vi.mocked(admin.createUser).mock.calls.at(-1)?.[0] as {
      user_metadata?: Record<string, unknown>;
    };
    expect(meta.user_metadata?.signup_attribution).toBeUndefined();
  });
});
