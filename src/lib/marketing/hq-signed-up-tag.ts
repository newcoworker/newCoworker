/**
 * Tag the matching HQ contact `Signed up` when someone finishes the
 * onboarding questionnaire or creates an account.
 *
 * The match is email and/or phone against contacts on the HQ business.
 * Every tier and billing period counts: the callers do not
 * filter on plan. A pending `@onboarding.local` address is the anonymous
 * placeholder, not a person, and is ignored.
 *
 * Adding the tag fires the ordinary tag_added goal event, so a nurture
 * run parked on a wait jumps to a goal that watches this tag and the
 * later follow-up in that run is skipped. Already tagged is a no-op
 * (the tag is kept, and the goal does not fire again).
 *
 * Never throws. A lookup or write failure must not block signup.
 */
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import { HQ_BUSINESS_ID } from "@/lib/vps/shared-hardware";
import { coerceOwnerPhoneToE164 } from "@/lib/phone/e164";
import { normalizeContactTags } from "@/lib/customer-memory/types";
import { fireTagChangeEvents } from "@/lib/contacts/edit-events";
import {
  emailContactKey,
  emailIlikePattern
} from "../../../supabase/functions/_shared/contact_key";

type SupabaseClient = Awaited<ReturnType<typeof createSupabaseServiceClient>>;

const SIGNED_UP_TAG = "Signed up";
const SIGNED_UP_KEY = SIGNED_UP_TAG.toLowerCase();

/** Staff rows are not leads. Tagging them would start a nurture on the roster. */
const SKIP_TYPES = new Set(["owner", "employee"]);

/** Bound on each lookup arm. A full page is logged, not silently treated as complete. */
const MATCH_LIMIT = 10;

const COLUMNS = "id, customer_e164, alias_e164s, tags, email, type";

type HqSignedUpInput = {
  email?: string | null;
  phone?: string | null;
};

type ContactRow = {
  id: string;
  customer_e164: string;
  alias_e164s: string[] | null;
  tags: string[] | null;
  email: string | null;
  type: string | null;
};

function usableEmail(email: string | null | undefined): string | null {
  const trimmed = (email ?? "").trim().toLowerCase();
  if (!trimmed.includes("@")) return null;
  if (trimmed.endsWith("@onboarding.local")) return null;
  return trimmed;
}

function hasSignedUp(tags: string[]): boolean {
  return tags.some((tag) => tag.toLowerCase() === SIGNED_UP_KEY);
}

function asRows(data: unknown): ContactRow[] {
  if (!Array.isArray(data)) return [];
  return data.filter(
    (row): row is ContactRow =>
      typeof row?.id === "string" &&
      row.id.length > 0 &&
      typeof row.customer_e164 === "string" &&
      row.customer_e164.length > 0
  );
}

async function readArm(
  db: SupabaseClient,
  run: (db: SupabaseClient) => PromiseLike<{ data: unknown; error: { message: string } | null }>,
  label: string
): Promise<ContactRow[]> {
  try {
    const { data, error } = await run(db);
    if (error) {
      logger.warn("hq signed up tag: contact lookup failed", { label, error: error.message });
      return [];
    }
    const rows = asRows(data);
    if (rows.length >= MATCH_LIMIT) {
      logger.warn("hq signed up tag: contact lookup hit its page cap", { label, limit: MATCH_LIMIT });
    }
    return rows;
  } catch (err) {
    logger.warn("hq signed up tag: contact lookup failed", {
      label,
      error: err instanceof Error ? err.message : String(err)
    });
    return [];
  }
}

async function findMatches(
  db: SupabaseClient,
  email: string | null,
  phone: string | null
): Promise<ContactRow[]> {
  const found = new Map<string, ContactRow>();
  const add = (rows: ContactRow[]) => {
    for (const row of rows) found.set(row.id, row);
  };

  if (phone) {
    // E.164 is digits and `+`, safe in the filter. The alias arm is how a
    // merged-away number still finds the surviving row.
    add(
      await readArm(
        db,
        (client) =>
          client
            .from("contacts")
            .select(COLUMNS)
            .eq("business_id", HQ_BUSINESS_ID)
            .or(`customer_e164.eq.${phone},alias_e164s.cs.{${phone}}`)
            .limit(MATCH_LIMIT),
        "phone"
      )
    );
  }

  if (email) {
    add(
      await readArm(
        db,
        (client) =>
          client
            .from("contacts")
            .select(COLUMNS)
            .eq("business_id", HQ_BUSINESS_ID)
            .ilike("email", emailIlikePattern(email))
            .limit(MATCH_LIMIT),
        "email"
      )
    );
    const key = emailContactKey(email);
    if (key) {
      add(
        await readArm(
          db,
          (client) =>
            client
              .from("contacts")
              .select(COLUMNS)
              .eq("business_id", HQ_BUSINESS_ID)
              .eq("customer_e164", key)
              .limit(MATCH_LIMIT),
          "email-key"
        )
      );
    }
  }

  return [...found.values()];
}

async function writeSignedUp(db: SupabaseClient, row: ContactRow): Promise<boolean> {
  const storedType = (row.type ?? "").trim().toLowerCase();
  if (SKIP_TYPES.has(storedType)) return false;

  const previous = normalizeContactTags(
    (Array.isArray(row.tags) ? row.tags : []).filter((tag): tag is string => typeof tag === "string")
  );
  if (hasSignedUp(previous)) return false;

  const next = normalizeContactTags([...previous, SIGNED_UP_TAG]);
  if (!hasSignedUp(next)) {
    logger.warn("hq signed up tag: tag cap blocked the write", { contactId: row.id });
    return false;
  }

  try {
    const { data, error } = await db
      .from("contacts")
      .update({ tags: next, updated_at: new Date().toISOString() })
      .eq("id", row.id)
      .eq("business_id", HQ_BUSINESS_ID)
      .select("id");
    if (error) {
      logger.warn("hq signed up tag: tag write failed", { contactId: row.id, error: error.message });
      return false;
    }
    // A no-match update returns no error and an empty page. Confirm a row
    // came back before firing the goal, or a missing contact looks tagged.
    if (!Array.isArray(data) || data.length === 0) {
      logger.warn("hq signed up tag: tag write matched no row", { contactId: row.id });
      return false;
    }
  } catch (err) {
    logger.warn("hq signed up tag: tag write failed", {
      contactId: row.id,
      error: err instanceof Error ? err.message : String(err)
    });
    return false;
  }

  const aliases = (Array.isArray(row.alias_e164s) ? row.alias_e164s : []).filter(
    (alias): alias is string => typeof alias === "string" && alias.length > 0
  );
  try {
    await fireTagChangeEvents(HQ_BUSINESS_ID, {
      canonicalE164: row.customer_e164,
      aliasE164s: aliases,
      previousTags: previous,
      nextTags: next
    });
  } catch (err) {
    logger.warn("hq signed up tag: tag event failed", {
      contactId: row.id,
      error: err instanceof Error ? err.message : String(err)
    });
  }
  return true;
}

/**
 * Find HQ contacts matching this email and/or phone and add `Signed up`
 * where it is missing. Returns how many rows were newly tagged.
 */
export async function ensureHqSignedUpTag(
  input: HqSignedUpInput,
  client?: SupabaseClient
): Promise<number> {
  const email = usableEmail(input.email);
  const phone = coerceOwnerPhoneToE164(input.phone);
  if (!email && !phone) return 0;

  try {
    const db = client ?? (await createSupabaseServiceClient());
    const rows = await findMatches(db, email, phone);
    let tagged = 0;
    for (const row of rows) {
      if (await writeSignedUp(db, row)) tagged += 1;
    }
    return tagged;
  } catch (err) {
    logger.warn("hq signed up tag: unexpected failure", {
      error: err instanceof Error ? err.message : String(err)
    });
    return 0;
  }
}
