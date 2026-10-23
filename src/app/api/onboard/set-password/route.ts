import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { findAuthUserIdByEmail } from "@/lib/auth";
import { isWeakPasswordAuthError, WEAK_PASSWORD_USER_MESSAGE } from "@/lib/auth-weak-password";
import { sendOwnerEmail } from "@/lib/email/client";
import { buildEmailVerificationMessage } from "@/lib/email/templates/email-verification";
import { cookies } from "next/headers";
import { LOCALE_COOKIE } from "@/i18n/routing";
import { resolveUiLocale } from "@/lib/i18n/resolve-locale";
import { setUserUiLocale } from "@/lib/db/user-preferences";
import { getBusiness } from "@/lib/db/businesses";
import { parseStoredAttribution } from "@/lib/marketing/signup-attribution";
import { ensureHqSignedUpTag } from "@/lib/marketing/hq-signed-up-tag";
import { resolveBusinessCountry } from "@/lib/plans/business-country";
import { createEmailVerificationToken } from "@/lib/email/verification-token";
import { logger } from "@/lib/logger";
import { getPasswordValidationError } from "@/lib/password";
import { recordAcceptance } from "@/lib/legal/acceptance";
import { rateLimitDurable, rateLimitIdentifierFromRequest } from "@/lib/rate-limit";
import { getStripe } from "@/lib/stripe/client";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { z } from "zod";

const schema = z.object({
  sessionId: z.string().min(1),
  password: z.string().min(1),
  // Clickwrap: the create-password form's checkbox, enforced server-side so
  // a degraded client cannot mint an account without the agreement.
  termsAccepted: z.literal(true)
});

// Durable (cross-isolate) per-IP limit: every call costs a Stripe session
// retrieve and can mint an auth user, so the quota must bind fleet-wide
// rather than per Vercel isolate (audit 2026-07, finding M3). Generous
// enough for legitimate retries after a network drop.
const SET_PASSWORD_RATE = { interval: 15 * 60 * 1000, maxRequests: 10 };

/**
 * Mint the auth user for a paid Stripe Checkout session.
 *
 * This is the "Step 4 after payment" half of the Stripe-first onboarding
 * flow:
 *
 *   /onboard/questionnaire Step 3 (anon) → /api/business/create (anon,
 *     mints onboardingToken) → /api/checkout (anon, onboardingToken-gated,
 *     refuses any email that already has a Supabase auth user, see the
 *     `authUserExistsByEmail` gate in that route)
 *   → Stripe Checkout → /onboard/success?session_id=...
 *   → /api/onboard/finalize-signup (verifies paid session, lifts pending
 *     owner_email)
 *   → /api/onboard/set-password (THIS endpoint)
 *
 * Critically, we DO NOT use `supabase.auth.signUp()` here, because that
 * unconditionally triggers an email-confirmation roundtrip. The user
 * clicking the confirmation link sends a request to `/api/auth/callback`
 * carrying every accumulated `sb-*-auth-token.N` chunk in their cookie
 * jar, which on Vercel routinely overflows the ~32KB edge header limit
 * and surfaces as a 494 REQUEST_HEADER_TOO_LARGE the user has no path
 * to recover from. Instead we use the service-role admin API to mint
 * the user with `email_confirm: true` so they can immediately
 * `signInWithPassword` on the client without any email hop.
 *
 * CONTRACT, this route ONLY creates accounts. It never updates them.
 * -------------------------------------------------------------------
 * Account creation and password reset are deliberately separate flows:
 *
 *   - "Account creation", this route. `admin.createUser` only.
 *     The pre-existence of any auth user for the email it's asked to
 *     mint is a hard 409 CONFLICT. The route never calls
 *     `admin.updateUserById`. Ever.
 *
 *   - "Password reset", Supabase's `resetPasswordForEmail`, surfaced
 *     on /login. That flow requires control of the user's real mailbox
 *     (the reset link is delivered there) and is the ONLY path by
 *     which an existing account's password may be changed without
 *     proving the current password.
 *
 * Why the separation matters: Stripe's `customer_email` only PRE-FILLS
 * the Checkout form (the customer can edit it) and the client controls
 * `body.ownerEmail` on `/api/checkout`. "This Stripe session was paid
 * with email X" does NOT prove the caller controls the mailbox at X.
 * If this route ever updated an existing account's password based on
 * a paid session id, an attacker could pay any victim's email and take
 * over the victim's existing account (and, because app authz is
 * email-keyed, every business the victim already owns). Refusing the
 * update here, combined with the upstream uniqueness gate at
 * `/api/checkout`, closes that surface entirely.
 *
 * Reachability: in practice the upstream gate at `/api/checkout`
 * already refuses a checkout for any email that has an auth user, so
 * the 409 path below should never fire on a well-behaved client. It
 * exists as belt-and-suspenders defence-in-depth against:
 *   - a TOCTOU window in which the email becomes claimed between the
 *     `/api/checkout` gate and this route, and
 *   - same-session retry races (network drop after admin.createUser
 *     succeeded; client retries; second call sees the email taken).
 * In both cases the customer's correct recovery is /login with the
 * password they just typed (the legitimate first call set it).
 */
export async function POST(request: Request) {
  try {
    const limiter = await rateLimitDurable(
      `onboard-set-password:${rateLimitIdentifierFromRequest(request)}`,
      SET_PASSWORD_RATE
    );
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many attempts. Please wait a few minutes and try again.", 429);
    }

    const body = schema.parse(await request.json());

    // Mirror the client-side rule check so a degraded client
    // (e.g. JS disabled, manual fetch, replay) can't slip a weak
    // password past Supabase's defaults, and so the server-side
    // contract for password strength is explicit and testable.
    const passwordError = getPasswordValidationError(body.password);
    if (passwordError) {
      return errorResponse("VALIDATION_ERROR", passwordError, 400);
    }

    // Re-fetch the Stripe session server-side. Never trust a client-
    // supplied email or businessId here: the only tamper-proof source
    // of "this email paid for this business" is the Stripe session
    // itself, which is signed by Stripe and only retrievable with the
    // service-role secret. A request that lands here with a session id
    // someone else owns will fail the email lookup against
    // `customer_details.email` because Stripe binds the email at
    // checkout time.
    const stripe = getStripe();
    let session;
    try {
      session = await stripe.checkout.sessions.retrieve(body.sessionId);
    } catch (err) {
      logger.warn("set-password: stripe checkout session retrieve failed", {
        sessionId: body.sessionId,
        error: err instanceof Error ? err.message : String(err)
      });
      return errorResponse("FORBIDDEN", "Could not verify your payment. Please retry.", 403);
    }

    if (session.status !== "complete") {
      return errorResponse("FORBIDDEN", "Checkout session is not complete", 403);
    }
    if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") {
      return errorResponse("FORBIDDEN", "Payment has not succeeded", 403);
    }

    const businessId = session.metadata?.businessId ?? null;
    const ownerEmail = session.customer_details?.email ?? session.customer_email ?? null;

    if (!businessId || !ownerEmail) {
      return errorResponse(
        "FORBIDDEN",
        "Checkout session is missing verified customer details",
        403
      );
    }

    const db = await createSupabaseServiceClient();

    // Read before createUser so the attribution snapshot can ride
    // user_metadata. This route must not update an existing user, so the
    // snapshot has to be on the insert. A read failure must not block
    // account creation.
    let bizRow: Awaited<ReturnType<typeof getBusiness>> = null;
    try {
      bizRow = await getBusiness(businessId);
    } catch (readErr) {
      logger.warn("set-password: business read failed (non-fatal)", {
        businessId,
        error: readErr instanceof Error ? readErr.message : String(readErr)
      });
    }
    const signupAttribution = parseStoredAttribution(bizRow?.signup_attribution);

    // Pure create-only path. This is the ENTIRE behaviour of this route
    // for the happy case: mint a brand-new auth user with the password
    // the customer just typed and `email_confirm: true` so they can
    // immediately `signInWithPassword` on the client without an email
    // confirmation hop. The route never updates an existing user, see
    // the docstring above for why "account creation" and "password
    // reset" are kept as separate flows.
    const { data: created, error: createErr } = await db.auth.admin.createUser({
      email: ownerEmail,
      password: body.password,
      email_confirm: true,
      user_metadata: {
        business_id: businessId,
        ...(signupAttribution ? { signup_attribution: signupAttribution } : {})
      }
    });

    if (created?.user) {
      logger.info("set-password: auth user minted post-payment", {
        sessionId: body.sessionId,
        businessId,
        userId: created.user.id
      });

      // The account now exists. Match the HQ contact by the Stripe email
      // and the business phone and add `Signed up`. Never throws.
      await ensureHqSignedUpTag({
        email: ownerEmail,
        phone: bizRow?.phone ?? null
      });

      // Clickwrap ledger row for the account-creation form: the checkbox is
      // schema-enforced above, so this is the definitive user-linked record
      // for every paid signup. Log-and-continue on failure: the dashboard
      // acceptance gate keys off the ABSENCE of a current row, so a missed
      // write here re-asks on first dashboard load instead of blocking
      // account creation.
      try {
        await recordAcceptance({
          userId: created.user.id,
          email: ownerEmail,
          businessId,
          source: "signup",
          ip: rateLimitIdentifierFromRequest(request),
          userAgent: request.headers.get("user-agent")
        });
      } catch (acceptErr) {
        logger.warn("set-password: acceptance record failed (gate will re-ask)", {
          sessionId: body.sessionId,
          businessId,
          userId: created.user.id,
          error: acceptErr instanceof Error ? acceptErr.message : String(acceptErr)
        });
      }

      // The onboarding session's explicit locale cookie (a just-minted
      // auth user can't have a saved ui_locale yet). Read once for both the
      // Spanish-default seed and the verification email below. cookies()
      // throws outside a request scope; treat that as no explicit choice.
      let cookieLocale: string | null = null;
      try {
        cookieLocale = (await cookies()).get(LOCALE_COOKIE)?.value ?? null;
      } catch {
        cookieLocale = null;
      }

      // Mexican signups land in a Spanish dashboard: seed the new user's
      // ui_locale from the business's country resolution UNLESS the
      // onboarding session explicitly chose English via the switcher (the
      // cookie). Best-effort like the rest of this branch; the Settings
      // language card is the corrective either way.
      let seededSpanishUi = false;
      try {
        const mexican =
          bizRow !== null &&
          resolveBusinessCountry({
            phone: bizRow.phone ?? null,
            timezone: bizRow.timezone ?? null
          }) === "MX";
        if (mexican && cookieLocale !== "en") {
          await setUserUiLocale(created.user.id, "es");
          seededSpanishUi = true;
        }
      } catch (localeErr) {
        logger.warn("set-password: Spanish ui_locale seed failed (non-fatal)", {
          businessId,
          userId: created.user.id,
          error: localeErr instanceof Error ? localeErr.message : String(localeErr)
        });
      }

      // Best-effort post-mint email verification dispatch. We deliberately
      // mint the auth user with `email_confirm: true` (above) so the
      // immediate `signInWithPassword` on the client doesn't get gated on
      // a Supabase confirmation hop, that hop was the original 494
      // REQUEST_HEADER_TOO_LARGE failure surface for chunked sb-* cookies.
      // But "Supabase considers this email valid for sign-in" is NOT the
      // same as "the human pressed a confirmation link in their inbox",
      // so we send our own HMAC-token verification email here. The
      // dashboard's `UnverifiedEmailBanner` displays + offers a Resend
      // button while `customer_profiles.email_verified_at` is still null,
      // so a Resend hiccup is recoverable from the user's side without
      // ever blocking account creation. Hence: log-and-continue, never
      // fail this 200.
      try {
        const baseUrl = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";
        const siteUrl = baseUrl.replace(/\/$/, "");
        const verificationToken = createEmailVerificationToken(ownerEmail);
        const verificationUrl =
          `${siteUrl}/verify-email?token=${encodeURIComponent(verificationToken)}`;
        const { subject, text, html } = buildEmailVerificationMessage({
          verificationUrl,
          siteUrl,
          recipientEmail: ownerEmail,
          // The Spanish-default seed above wins when it fired; else the
          // session's explicit cookie choice, else English.
          locale: seededSpanishUi ? "es" : resolveUiLocale({ cookieLocale })
        });
        await sendOwnerEmail(process.env.RESEND_API_KEY ?? "", ownerEmail, subject, { text, html });
        logger.info("set-password: verification email dispatched", {
          sessionId: body.sessionId,
          businessId,
          userId: created.user.id
        });
      } catch (emailErr) {
        logger.warn("set-password: verification email send failed (non-fatal)", {
          sessionId: body.sessionId,
          businessId,
          userId: created.user.id,
          error: emailErr instanceof Error ? emailErr.message : String(emailErr)
        });
      }

      const response = successResponse({ ownerEmail, businessId });
      if (seededSpanishUi) {
        // Same cookie /api/account/locale sets, so the first dashboard
        // paint is Spanish without waiting on a user_preferences read.
        response.cookies.set(LOCALE_COOKIE, "es", {
          path: "/",
          sameSite: "lax",
          maxAge: 60 * 60 * 24 * 365
        });
      }
      return response;
    }

    // createUser failed. Disambiguate the cause:
    //
    //   - A weak / HIBP / "known password" rejection (GoTrue 422
    //     `weak_password`, including "Password is known to be weak and
    //     easy to guess") is the customer's password, not an internal
    //     fault. 400 so /onboard/success can show the reason: that page
    //     already renders `error.message`. Do not look up the email:
    //     the create did not succeed, so this is not a duplicate.
    //
    //   - An existing user for `ownerEmail` means we hit a duplicate-
    //     email collision. In a well-behaved flow this is unreachable
    //     (the upstream `authUserExistsByEmail` gate on /api/checkout
    //     refuses checkouts for already-claimed emails), so reaching
    //     here implies either (a) a TOCTOU narrowed by the gate, or
    //     (b) a same-session retry race after a successful first
    //     create whose response was lost. Either way the right answer
    //     is 409 + "sign in to continue", NEVER an admin-side
    //     password update.
    //
    //   - No existing user means the create truly failed (DB transient,
    //     bad request, etc.). 500 lets the client retry.
    if (isWeakPasswordAuthError(createErr)) {
      logger.warn("set-password: auth rejected a weak or known password", {
        sessionId: body.sessionId,
        businessId,
        error: createErr?.message ?? "unknown"
      });
      return errorResponse("VALIDATION_ERROR", WEAK_PASSWORD_USER_MESSAGE, 400);
    }

    const existingId = await findAuthUserIdByEmail(ownerEmail);
    if (!existingId) {
      logger.error("set-password: admin.createUser failed without a duplicate-email cause", {
        sessionId: body.sessionId,
        businessId,
        error: createErr?.message ?? "unknown"
      });
      return errorResponse(
        "INTERNAL_SERVER_ERROR",
        "Could not create your account. Please retry or contact support.",
        500
      );
    }

    logger.warn("set-password: refusing to update an account that already exists for this email", {
      sessionId: body.sessionId,
      businessId,
      userId: existingId
    });
    return errorResponse(
      "CONFLICT",
      "An account with this email already exists. Please sign in to continue.",
      409
    );
  } catch (err) {
    if (err instanceof z.ZodError) {
      return errorResponse("VALIDATION_ERROR", err.issues[0].message);
    }
    return handleRouteError(err);
  }
}
