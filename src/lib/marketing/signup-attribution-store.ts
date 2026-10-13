/**
 * Persist signup attribution on the business and match it to an HQ Meta
 * lead form when the owner's email or phone is the same.
 *
 * Never throws. A lookup or write failure must not block signup or checkout.
 * The returned object is what Stripe metadata is built from, even when the
 * row write itself failed.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import { HQ_BUSINESS_ID } from "@/lib/vps/shared-hardware";
import {
  attributionEqual,
  attributionFromCookieHeader,
  mergeStoredAttribution,
  parseStoredAttribution,
  type SignupAttribution,
  type SignupMetaLead
} from "@/lib/marketing/signup-attribution";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

const LEADGEN_RE = /^\d{10,20}$/;
const PHONE_RE = /^\+[1-9]\d{7,14}$/;

type BusinessAttributionRow = {
  signup_attribution: unknown;
  phone: string | null;
  owner_email: string | null;
};

function usableSignupEmail(email: string | null | undefined): string | null {
  const trimmed = (email ?? "").trim().toLowerCase();
  if (!trimmed.includes("@")) return null;
  if (trimmed.endsWith("@onboarding.local")) return null;
  return trimmed;
}

function usableSignupPhone(phone: string | null | undefined): string | null {
  const trimmed = phone?.trim() ?? "";
  return PHONE_RE.test(trimmed) ? trimmed : null;
}

async function findLead(
  db: SupabaseClient,
  column: "email" | "phone_e164",
  value: string
): Promise<{ leadgen_id: string; submission_id: string } | null> {
  const { data, error } = await db
    .from("lead_submissions")
    .select("id, leadgen_id")
    .eq("business_id", HQ_BUSINESS_ID)
    .eq(column, value)
    .not("leadgen_id", "is", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const row = data as { id?: unknown; leadgen_id?: unknown } | null;
  const leadgenId = typeof row?.leadgen_id === "string" ? row.leadgen_id.trim() : "";
  const submissionId = typeof row?.id === "string" ? row.id.trim() : "";
  if (!LEADGEN_RE.test(leadgenId) || !submissionId) return null;
  return { leadgen_id: leadgenId, submission_id: submissionId };
}

async function lookupMetaLead(
  db: SupabaseClient,
  email: string | null,
  phone: string | null
): Promise<SignupMetaLead | null> {
  if (email) {
    try {
      const hit = await findLead(db, "email", email);
      if (hit) return { ...hit, matched_on: "email" };
    } catch (err) {
      logger.warn("signup attribution: meta lead email lookup failed", {
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }
  if (phone) {
    try {
      const hit = await findLead(db, "phone_e164", phone);
      if (hit) return { ...hit, matched_on: "phone" };
    } catch (err) {
      logger.warn("signup attribution: meta lead phone lookup failed", {
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }
  return null;
}

async function readBusinessRow(db: SupabaseClient, businessId: string) {
  const { data, error } = await db
    .from("businesses")
    .select("signup_attribution, phone, owner_email")
    .eq("id", businessId)
    .maybeSingle();
  if (error) return { data: null, error };
  return { data: (data as BusinessAttributionRow | null) ?? null, error: null };
}

async function applySignupAttribution(
  db: SupabaseClient,
  input: {
    businessId: string;
    email?: string | null;
    phone?: string | null;
    cookieHeader?: string | null;
  },
  read: { data: BusinessAttributionRow | null; error: { message: string } | null }
): Promise<SignupAttribution | null> {
  if (read.error) {
    logger.warn("signup attribution: business read failed", {
      businessId: input.businessId,
      error: read.error.message
    });
    return null;
  }
  if (!read.data) return null;
  const row = read.data;
  const existing = parseStoredAttribution(row.signup_attribution);
  const fromCookie = attributionFromCookieHeader(input.cookieHeader);
  const email = usableSignupEmail(input.email) ?? usableSignupEmail(row.owner_email);
  const phone = usableSignupPhone(input.phone) ?? usableSignupPhone(row.phone);
  const metaLead =
    input.businessId === HQ_BUSINESS_ID || existing?.meta_lead
      ? null
      : await lookupMetaLead(db, email, phone);
  const next = mergeStoredAttribution(existing, fromCookie, metaLead, new Date().toISOString());
  if (!next || attributionEqual(existing, next)) return existing;
  const { error: writeErr } = await db
    .from("businesses")
    .update({ signup_attribution: next })
    .eq("id", input.businessId);
  if (writeErr) {
    logger.warn("signup attribution: write failed", {
      businessId: input.businessId,
      error: writeErr.message
    });
  }
  return next;
}

function stampSignupAttribution(
  input: {
    businessId: string;
    email?: string | null;
    phone?: string | null;
    cookieHeader?: string | null;
  },
  client?: SupabaseClient
): Promise<SignupAttribution | null> {
  const dbReady = client ? Promise.resolve(client) : createSupabaseServiceClient();
  return dbReady.then((db) =>
    readBusinessRow(db, input.businessId).then((read) => applySignupAttribution(db, input, read))
  );
}

export function ensureSignupAttribution(
  input: {
    businessId: string;
    email?: string | null;
    phone?: string | null;
    cookieHeader?: string | null;
  },
  client?: SupabaseClient
): Promise<SignupAttribution | null> {
  return stampSignupAttribution(input, client).catch((err: unknown) => {
    logger.warn("signup attribution: unexpected failure", {
      businessId: input.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  });
}
