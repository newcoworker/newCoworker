/**
 * Cross-channel customer list (Phase 4 of the customer memory plan).
 *
 * GET /api/dashboard/customers?businessId=<uuid>&search=<optional>
 *   → { customers: CustomerMemorySummary[] }
 *
 * Returns the per-(business, customer) memory rows keyed by E.164,
 * sorted by last_interaction_at desc. Each row carries enough info
 * for the listing page to show name + last channel + last seen +
 * interaction count without an N+1 lookup; the per-customer detail
 * route returns the full summary_md/pinned_md plus channel history.
 *
 * Auth: getAuthUser + requireBusinessRole(businessId, "operate_messages"). Admins (per existing
 * dashboard convention) may query any businessId without the
 * ownership check.
 */

import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { normalizeContactNumber } from "@/lib/telnyx/format";
import {
  createCustomerMemory,
  CustomerExistsError,
  ensureEmailContact,
  listCustomerMemories,
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT
} from "@/lib/customer-memory/db";
import { CONTACT_TYPES, type CustomerMemoryRow } from "@/lib/customer-memory/types";
import { fireContactEvent } from "@/lib/ai-flows/contact-event-hooks";
import { loadContactDirectoryPage } from "@/lib/dashboard/contact-directory";
import { segmentFiltersSchema } from "@/lib/segments/core";
import { parseBirthdayInput } from "../../../../../supabase/functions/_shared/birthday_input";

export const dynamic = "force-dynamic";

const RATE = { interval: 60 * 1000, maxRequests: 60 };
const WRITE_RATE = { interval: 60 * 1000, maxRequests: 20 };

const querySchema = z.object({
  businessId: z.string().uuid(),
  search: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIST_LIMIT).optional()
});

// Accept whatever the owner typed and coerce to E.164 or a short code (service
// contacts / lead sources text from short codes). Mirrors the contacts label API.
const contactNumberField = z.string().transform((val, ctx) => {
  const result = normalizeContactNumber(val);
  if (!result.ok) {
    ctx.addIssue({ code: "custom", message: result.reason });
    return z.NEVER;
  }
  return result.value;
});

// A contact is identified by a phone number OR an email address. Both together
// is the normal case (the number is the key, the address links to it); neither
// is not a contact at all. `customerE164` becomes optional rather than being
// replaced, so every existing caller and the whole phone-keyed world is
// untouched.
const createSchema = z
  .object({
    businessId: z.string().uuid(),
    customerE164: contactNumberField.optional(),
    displayName: z.string().trim().min(1).max(120).optional(),
    email: z.string().trim().email("Enter a valid email").max(254).optional(),
    pinnedMd: z.string().trim().max(4000).optional(),
    type: z.enum(CONTACT_TYPES).optional(),
    // Birth date for the AiFlow birthday trigger; placeholder year allowed.
    birthday: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
      .refine((v) => parseBirthdayInput(v).ok, "Enter a real birth date that is not in the future")
      .optional()
  })
  .refine((v) => Boolean(v.customerE164 || v.email), {
    message: "Enter a phone number or an email address",
    path: ["customerE164"]
  });

export type CustomerListItem = {
  /** contacts row id, the stable key AiFlow contact refs point at. */
  id: string;
  customerE164: string;
  type: CustomerMemoryRow["type"];
  displayName: string | null;
  email: string | null;
  lastChannel: CustomerMemoryRow["last_channel"];
  lastInteractionAt: string | null;
  totalInteractionCount: number;
  hasPinnedNotes: boolean;
  hasSummary: boolean;
};

function summarize(row: CustomerMemoryRow): CustomerListItem {
  return {
    id: row.id,
    customerE164: row.customer_e164,
    type: row.type,
    displayName: row.display_name,
    email: row.email ?? null,
    lastChannel: row.last_channel,
    lastInteractionAt: row.last_interaction_at,
    totalInteractionCount: row.total_interaction_count,
    hasPinnedNotes: !!row.pinned_md?.trim(),
    hasSummary: !!row.summary_md?.trim()
  };
}

export async function GET(request: Request) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

    const url = new URL(request.url);
    if (url.searchParams.get("paged") === "1") {
      const paged = z
        .object({
          businessId: z.string().uuid(),
          cursor: z.string().max(500).optional(),
          sort: z
            .enum(["lastInteractionAt", "name", "type", "createdAt", "updatedAt"])
            .optional(),
          dir: z.enum(["asc", "desc"]).optional(),
          q: z.string().max(200).optional(),
          tag: z.string().max(80).optional(),
          owner: z.string().max(80).optional(),
          segment: z.string().max(4000).optional()
        })
        .parse({
          businessId: url.searchParams.get("businessId") ?? "",
          cursor: url.searchParams.get("cursor") ?? undefined,
          sort: url.searchParams.get("sort") ?? undefined,
          dir: url.searchParams.get("dir") ?? undefined,
          q: url.searchParams.get("q") ?? undefined,
          tag: url.searchParams.get("tag") ?? undefined,
          owner: url.searchParams.get("owner") ?? undefined,
          segment: url.searchParams.get("segment") ?? undefined
        });
      if (!user.isAdmin) await requireBusinessRole(paged.businessId, "operate_messages");
      const limiter = rateLimit(`customers-page:${paged.businessId}`, RATE);
      if (!limiter.success) {
        return errorResponse("CONFLICT", "Too many requests, slow down.", 429);
      }
      const segment = paged.segment
        ? segmentFiltersSchema.parse(JSON.parse(paged.segment))
        : null;
      const page = await loadContactDirectoryPage(paged.businessId, {
        cursor: paged.cursor ?? null,
        sort: paged.sort,
        dir: paged.dir,
        search: paged.q ?? null,
        tag: paged.tag ?? null,
        ownerEmployeeId: paged.owner ?? null,
        segment
      });
      return successResponse({ rows: page.rows, nextCursor: page.nextCursor });
    }

    const parsed = querySchema.parse({
      businessId: url.searchParams.get("businessId") ?? "",
      search: url.searchParams.get("search") ?? undefined,
      limit: url.searchParams.get("limit") ?? undefined
    });

    if (!user.isAdmin) await requireBusinessRole(parsed.businessId, "operate_messages");

    const limiter = rateLimit(`customers-list:${parsed.businessId}`, RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many requests, slow down.", 429);
    }

    const rows = await listCustomerMemories(parsed.businessId, {
      search: parsed.search,
      limit: parsed.limit ?? DEFAULT_LIST_LIMIT
    });

    return successResponse({ customers: rows.map(summarize) });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function POST(request: Request) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

    const url = new URL(request.url);
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = createSchema.parse({
      businessId: url.searchParams.get("businessId") ?? body.businessId ?? "",
      customerE164: body.customerE164 === "" ? undefined : body.customerE164,
      displayName: body.displayName === "" ? undefined : body.displayName,
      email: body.email === "" ? undefined : body.email,
      pinnedMd: body.pinnedMd === "" ? undefined : body.pinnedMd,
      type: body.type === "" ? undefined : body.type,
      birthday: body.birthday === "" ? undefined : body.birthday
    });

    if (!user.isAdmin) await requireBusinessRole(parsed.businessId, "operate_messages");

    const limiter = rateLimit(`customers-create:${parsed.businessId}`, WRITE_RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many requests, slow down.", 429);
    }

    // Email-only add: the row is keyed by the address instead of a number.
    // ensureEmailContact reuses an existing contact that already carries this
    // address (usually a phone-keyed one), so adding an email a customer
    // already gave us resolves to THEM rather than splitting them in two. A
    // reuse is not a create, so it surfaces as the same 409 a duplicate number
    // gets: nothing was added, and the owner is told which contact it hit.
    let row: CustomerMemoryRow;
    if (parsed.customerE164) {
      row = await createCustomerMemory(parsed.businessId, {
        customerE164: parsed.customerE164,
        displayName: parsed.displayName ?? null,
        email: parsed.email ?? null,
        pinnedMd: parsed.pinnedMd ?? null,
        ...(parsed.type ? { type: parsed.type } : {}),
        ...(parsed.birthday ? { birthday: parsed.birthday } : {})
      });
    } else {
      const ensured = await ensureEmailContact(parsed.businessId, parsed.email as string, {
        displayName: parsed.displayName ?? null,
        pinnedMd: parsed.pinnedMd ?? null,
        ...(parsed.type ? { type: parsed.type } : {}),
        ...(parsed.birthday ? { birthday: parsed.birthday } : {})
      });
      // Zod already accepted the address, so a null here would mean the two
      // validators disagree. Refuse rather than pretend something saved.
      if (!ensured) return errorResponse("VALIDATION_ERROR", "Enter a valid email address");
      if (!ensured.created) {
        throw new CustomerExistsError(ensured.row.email ?? ensured.row.customer_e164);
      }
      row = ensured.row;
    }

    // contact_created triggers: a manual add may start flows watching for
    // new contacts. Best-effort inside fireContactEvent; never fails the add.
    await fireContactEvent(parsed.businessId, {
      kind: "contact_created",
      contact: {
        e164: row.customer_e164,
        ...(row.display_name ? { name: row.display_name } : {}),
        ...(row.email ? { email: row.email } : {})
      },
      // Timestamped: the (flow, dedupe_key) index never expires, and a
      // deleted-then-re-added contact is a NEW creation that must refire.
      // One HTTP request = one creation, so uniqueness per event holds.
      dedupeKey: `ce:created:${row.customer_e164}:${Date.now()}`
    });

    return successResponse({ customer: summarize(row) }, 201);
  } catch (err) {
    if (err instanceof CustomerExistsError) {
      return errorResponse("CONFLICT", err.message);
    }
    return handleRouteError(err);
  }
}
