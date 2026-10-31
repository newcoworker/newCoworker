/**
 * Per-customer cross-channel detail endpoint (Phase 4).
 *
 * GET    /api/dashboard/customers/:e164?businessId=<uuid>
 *          → { memory, smsHistory, voiceTurnCount }
 *
 * PATCH  /api/dashboard/customers/:e164?businessId=<uuid>
 *          body: { displayName?, pinnedMd?, email?, type?, smsReplyMode?,
 *                  tags?, ownerEmployeeId? }
 *          → { ok: true }
 *
 * DELETE /api/dashboard/customers/:e164?businessId=<uuid>
 *          → { ok: true }
 *
 * Auth: getAuthUser + requireBusinessRole(businessId, "operate_messages"). Admins may bypass the
 * ownership check, matching the rest of the dashboard API. The
 * cascade-on-business-delete is enforced by the FK in
 * supabase/migrations/20260507000000_customer_memories.sql; this
 * route is the per-row delete affordance the customers page calls
 * when the owner removes someone explicitly.
 */

import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import {
  deleteCustomerMemory,
  EmailKeyedContactError,
  getCustomerMemory,
  listSmsHistoryForCustomer,
  setContactSmsReplyMode,
  updateCustomerOwnerFields
} from "@/lib/customer-memory/db";
import {
  CONTACT_TYPES,
  MAX_CONTACT_TAGS,
  MAX_CONTACT_TAG_LENGTH,
  SMS_REPLY_MODES,
  normalizeContactTags
} from "@/lib/customer-memory/types";
import { resolveImplicitContactOwner } from "@/lib/db/implicit-contact-owner";
import { getTeamMember } from "@/lib/db/employees";
import {
  fireOwnerAssignedEvent,
  fireTagChangeEvents
} from "@/lib/contacts/edit-events";
import { deleteContactLinkedDocuments } from "@/lib/documents/cleanup";
import { deleteNotesForContact } from "@/lib/notes/db";
import { deleteCustomTableRowsForContact } from "@/lib/custom-tables/db";
import { classifyContactKey } from "../../../../../../supabase/functions/_shared/contact_key";
import { dripQueuesForAddedTags } from "@/lib/ai-flows/drip-estimate";

export const dynamic = "force-dynamic";

const READ_RATE = { interval: 60 * 1000, maxRequests: 60 };
const WRITE_RATE = { interval: 60 * 1000, maxRequests: 20 };

// Any contact KEY: an E.164 number, a bare 3-8 digit short code
// (service/lead-source contacts, folded from the old overrides), or an
// `email:` key for a contact we only know by address. All three open a profile
// page, so all three must be editable, taggable, assignable and deletable.
const paramsSchema = z.object({
  customerE164: z.string().refine((v) => classifyContactKey(v) !== null, {
    message: "Not a contact key"
  })
});

const querySchema = z.object({
  businessId: z.string().uuid()
});

const patchBodySchema = z
  .object({
    displayName: z.string().trim().max(120).nullable().optional(),
    pinnedMd: z.string().trim().max(2000).nullable().optional(),
    email: z.string().trim().email("Enter a valid email").max(254).nullable().optional(),
    type: z.enum(CONTACT_TYPES).optional(),
    smsReplyMode: z.enum(SMS_REPLY_MODES).optional(),
    // Replace-the-set semantics; normalized (trim/de-dup/cap) before write.
    tags: z.array(z.string().max(MAX_CONTACT_TAG_LENGTH)).max(MAX_CONTACT_TAGS).optional(),
    // Assign (uuid, validated against the roster below) or clear (null).
    ownerEmployeeId: z.string().uuid().nullable().optional(),
    // Birth date ("YYYY-MM-DD") for the AiFlow birthday trigger; null clears.
    birthday: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
      .nullable()
      .optional()
  })
  .refine(
    (b) =>
      b.displayName !== undefined ||
      b.pinnedMd !== undefined ||
      b.email !== undefined ||
      b.type !== undefined ||
      b.smsReplyMode !== undefined ||
      b.tags !== undefined ||
      b.ownerEmployeeId !== undefined ||
      b.birthday !== undefined,
    {
      message:
        "Provide at least one of displayName, pinnedMd, email, type, smsReplyMode, tags, ownerEmployeeId, birthday"
    }
  );

async function decodePathParam(raw: string): Promise<string> {
  // Next decodes path segments once; if upstream double-encodes the
  // second decode throws, so guard.
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export async function GET(
  request: Request,
  ctx: { params: Promise<{ customerE164: string }> }
) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

    const raw = (await ctx.params).customerE164;
    const decoded = await decodePathParam(raw);
    const { customerE164 } = paramsSchema.parse({ customerE164: decoded });

    const url = new URL(request.url);
    const { businessId } = querySchema.parse({
      businessId: url.searchParams.get("businessId") ?? ""
    });

    if (!user.isAdmin) await requireBusinessRole(businessId, "operate_messages");

    const limiter = rateLimit(`customer-detail:${businessId}:${customerE164}`, READ_RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many requests, slow down.", 429);
    }

    const memory = await getCustomerMemory(businessId, customerE164);
    if (!memory) return errorResponse("NOT_FOUND", "Customer not found");

    const smsHistory = await listSmsHistoryForCustomer(businessId, customerE164, { limit: 50 });

    // Same attribution the contact page shows: on a one-person team whose
    // only member is the owner, an unclaimed contact is already theirs.
    //
    // Reported in its OWN field. `ownerEmployeeId` stays the RAW stored
    // claim, because this response's shape mirrors the PATCH body below: a
    // caller that reads, edits one field and sends the object back would
    // otherwise persist an owner nobody assigned, fire `owner_assigned`, and
    // put the row out of reach of the claim path's compare-and-swap on a
    // null owner. Only read when the column is null, so a claimed contact
    // costs no extra query.
    const implicitOwner = memory.owner_employee_id
      ? null
      : await resolveImplicitContactOwner(businessId);

    return successResponse({
      memory: {
        customerE164: memory.customer_e164,
        type: memory.type,
        smsReplyMode: memory.sms_reply_mode,
        displayName: memory.display_name,
        email: memory.email,
        summaryMd: memory.summary_md,
        pinnedMd: memory.pinned_md,
        interactionCount: memory.interaction_count,
        totalInteractionCount: memory.total_interaction_count,
        lastInteractionAt: memory.last_interaction_at,
        lastSummarizedAt: memory.last_summarized_at,
        lastChannel: memory.last_channel,
        tags: memory.tags,
        ownerEmployeeId: memory.owner_employee_id,
        implicitOwnerEmployeeId: implicitOwner?.id ?? null,
        implicitOwnerName: implicitOwner?.name ?? null,
        birthday: memory.birthday,
        createdAt: memory.created_at,
        updatedAt: memory.updated_at
      },
      smsHistory
    });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function PATCH(
  request: Request,
  ctx: { params: Promise<{ customerE164: string }> }
) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

    const raw = (await ctx.params).customerE164;
    const decoded = await decodePathParam(raw);
    const { customerE164 } = paramsSchema.parse({ customerE164: decoded });

    const url = new URL(request.url);
    const { businessId } = querySchema.parse({
      businessId: url.searchParams.get("businessId") ?? ""
    });

    if (!user.isAdmin) await requireBusinessRole(businessId, "operate_messages");

    const limiter = rateLimit(`customer-write:${businessId}:${customerE164}`, WRITE_RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many edits, slow down.", 429);
    }

    const body = patchBodySchema.parse(await request.json());

    // Make sure the row exists before letting the owner edit it. The
    // alternative (silent update of zero rows) would let the UI think
    // a save succeeded after the row was deleted from another tab.
    // EXCEPTION: a reply-mode-only patch may target a number that has SMS
    // history but no contact row yet (the thread page offers the toggle for
    // any thread), setContactSmsReplyMode creates the minimal row.
    const existing = await getCustomerMemory(businessId, customerE164);
    if (!existing) {
      const onlyReplyMode =
        body.smsReplyMode !== undefined &&
        body.displayName === undefined &&
        body.pinnedMd === undefined &&
        body.email === undefined &&
        body.type === undefined &&
        body.tags === undefined &&
        body.ownerEmployeeId === undefined &&
        body.birthday === undefined;
      if (!onlyReplyMode) return errorResponse("NOT_FOUND", "Customer not found");
      await setContactSmsReplyMode(businessId, customerE164, body.smsReplyMode!);
      return successResponse({ ok: true });
    }

    // An assigned owner must be one of THIS business's roster members (active
    // or not, deactivating someone shouldn't block re-labeling history, and
    // routing already skips inactive members).
    if (body.ownerEmployeeId) {
      const member = await getTeamMember(businessId, body.ownerEmployeeId);
      if (!member) {
        return errorResponse("VALIDATION_ERROR", "That employee is not on this business's roster");
      }
    }

    // The URL segment may be a merged-away ALIAS; getCustomerMemory resolved
    // it alias-aware to the surviving row. Write (and fire goal events)
    // against that row's PRIMARY number, updateCustomerOwnerFields filters
    // on customer_e164 only, so the alias spelling would update nothing
    // while events fired anyway.
    const canonicalE164 = existing.customer_e164;

    await updateCustomerOwnerFields(businessId, canonicalE164, {
      // A non-empty name the owner types is a deliberate label → 'manual' (wins
      // over the derived owner/employee overlay). CLEARING the name (null/empty)
      // resets provenance to 'auto' so a later auto-capture isn't mistaken for an
      // owner override on the now-nameless row (a manual stamp on "no name" would
      // make record_customer_interaction's fill look manual).
      ...(body.displayName !== undefined
        ? {
            displayName: body.displayName,
            nameSource: body.displayName ? ("manual" as const) : ("auto" as const)
          }
        : {}),
      ...(body.pinnedMd !== undefined ? { pinnedMd: body.pinnedMd } : {}),
      ...(body.email !== undefined ? { email: body.email } : {}),
      ...(body.type !== undefined ? { type: body.type } : {}),
      ...(body.smsReplyMode !== undefined ? { smsReplyMode: body.smsReplyMode } : {}),
      ...(body.tags !== undefined ? { tags: body.tags } : {}),
      ...(body.ownerEmployeeId !== undefined ? { ownerEmployeeId: body.ownerEmployeeId } : {}),
      ...(body.birthday !== undefined ? { birthday: body.birthday } : {})
    });

    // Goal Events + tag_changed triggers: tags the edit ADDED or REMOVED (vs.
    // the pre-edit row) may fast-forward parked runs to a "tag added" goal
    // and/or start flows watching for the change. The diff-and-fire contract
    // lives in src/lib/contacts/edit-events.ts, SHARED with the bulk-action
    // path; best-effort inside both hooks, so a trigger failure never fails
    // the save.
    if (body.tags !== undefined) {
      await fireTagChangeEvents(businessId, {
        canonicalE164,
        aliasE164s: existing.alias_e164s ?? [],
        previousTags: existing.tags ?? [],
        nextTags: body.tags
      });
    }

    // owner_assigned triggers: a manual owner pick (not a clear) may start
    // flows, but only when the owner actually CHANGED to someone new (the
    // shared helper enforces both conditions).
    if (body.ownerEmployeeId !== undefined) {
      await fireOwnerAssignedEvent(businessId, {
        canonicalE164,
        previousOwnerEmployeeId: existing.owner_employee_id,
        ownerEmployeeId: body.ownerEmployeeId
      });
    }

    const beforeTags = new Set(
      normalizeContactTags(existing.tags ?? []).map((tag) => tag.toLowerCase())
    );
    const addedTags =
      body.tags === undefined
        ? []
        : normalizeContactTags(body.tags).filter((tag) => !beforeTags.has(tag.toLowerCase()));
    const dripQueues =
      addedTags.length > 0 ? await dripQueuesForAddedTags(businessId, addedTags) : [];
    return successResponse(dripQueues.length > 0 ? { ok: true, dripQueues } : { ok: true });
  } catch (err) {
    // Editing away the address an email-keyed contact IS: a refusal the owner
    // can act on, not a 500 from the underlying constraint.
    if (err instanceof EmailKeyedContactError) {
      return errorResponse("VALIDATION_ERROR", err.message);
    }
    return handleRouteError(err);
  }
}

export async function DELETE(
  request: Request,
  ctx: { params: Promise<{ customerE164: string }> }
) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

    const raw = (await ctx.params).customerE164;
    const decoded = await decodePathParam(raw);
    const { customerE164 } = paramsSchema.parse({ customerE164: decoded });

    const url = new URL(request.url);
    const { businessId } = querySchema.parse({
      businessId: url.searchParams.get("businessId") ?? ""
    });

    if (!user.isAdmin) await requireBusinessRole(businessId, "operate_messages");

    const limiter = rateLimit(`customer-delete:${businessId}`, WRITE_RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many deletes, slow down.", 429);
    }

    // Delete-if-exists semantics: 204 even if the row is already gone
    // (idempotent retries from a flaky network shouldn't 404). The
    // SMS/voice history rows are NOT cascaded, those are facts about
    // what was sent/said, retained for the channel-specific dashboards.
    // Only the rollup memory is removed, plus the person's linked record
    // documents (policies/contracts), which must not silently become
    // unlinked knowledge-library docs via the FK's SET NULL (that would
    // leak their data into the library AND mint library docs past the tier
    // cap). Signed documents are retained legal evidence and unlink
    // instead. Cleanup failure aborts the delete so nothing orphans.
    const existing = await getCustomerMemory(businessId, customerE164);
    if (existing) {
      await deleteContactLinkedDocuments(businessId, existing.id);
      // The person's authored notes go with the profile: the FK's SET NULL
      // would otherwise leave unreachable orphan rows (soft-deleted ones
      // included), same reasoning as the documents cleanup above.
      await deleteNotesForContact(businessId, existing.id);
      // And their rows in the owner's own tables (policies, vehicles,
      // memberships). Same reasoning again: SET NULL would leave a deleted
      // person's record sitting in a list the owner reads as "everyone
      // else". This also clears the history snapshots that deleting those
      // rows just wrote, which would otherwise copy the data rather than
      // remove it.
      await deleteCustomTableRowsForContact(businessId, existing.id);
    }
    // The URL segment may be a merged-away ALIAS; getCustomerMemory resolved
    // it alias-aware to the surviving row. Delete by that row's PRIMARY
    // number, deleting by the alias spelling would remove nothing while
    // the documents cleanup above already ran.
    await deleteCustomerMemory(businessId, existing?.customer_e164 ?? customerE164);
    return successResponse({ ok: true });
  } catch (err) {
    return handleRouteError(err);
  }
}
