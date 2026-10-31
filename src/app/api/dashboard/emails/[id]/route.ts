/**
 * Single-email body + attachments endpoint.
 *
 * GET /api/dashboard/emails/:id?businessId=<uuid>
 *   → { body_preview, body_full, attachments: [{ filename, mime_type, size_bytes, url }] }
 *
 * The Emails list deliberately omits the full body + attachments (it loads up to
 * 200 rows and only needs the preview). The reading pane fetches them here when a
 * message is opened. Attachment storage paths never reach the client, they're
 * resolved to short-lived signed download URLs server-side. Scoped by businessId
 * + requireBusinessRole so one tenant can never read another's mail; admins bypass.
 *
 * DELETE /api/dashboard/emails/:id?businessId=<uuid> → { ok: true }
 *   Removes the email from the owner's view. Soft delete under the hood
 *   (admin-restorable via /api/admin/deleted-items) but behaves like a hard
 *   delete here: idempotent, and the row never surfaces again.
 */

import { z } from "zod";
import { getAuthUser, requireBusinessRole } from "@/lib/auth";
import { errorResponse, handleRouteError, successResponse } from "@/lib/api-response";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { getEmailBody, softDeleteEmailLogEntry } from "@/lib/db/email-log";
import {
  AIFLOW_SCREENSHOT_BUCKET,
  listStoredFileNames
} from "@/lib/ai-flows/screenshot-retention";
import { organizeMessage } from "@/lib/email/organize";
import { rateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

// Default bucket for inbound attachments. Each stored attachment may name its
// own bucket (outbound flow screenshots live in `aiflow-screenshots`); rows
// without one predate that and fall back here.
const DEFAULT_ATTACHMENTS_BUCKET = "email-attachments";
// Signed-URL lifetime: long enough for the owner to click download, short
// enough that a leaked URL expires quickly.
const SIGNED_URL_TTL_S = 300;

const paramsSchema = z.object({ id: z.string().uuid() });
const querySchema = z.object({ businessId: z.string().uuid() });

const DELETE_RATE = { interval: 60 * 1000, maxRequests: 30 };
const PATCH_RATE = { interval: 60 * 1000, maxRequests: 60 };

const organizeBodySchema = z.object({
  businessId: z.string().uuid(),
  markRead: z.boolean().optional(),
  markUnread: z.boolean().optional(),
  archive: z.boolean().optional(),
  unarchive: z.boolean().optional(),
  addLabels: z.array(z.string().min(1).max(120)).max(20).optional(),
  removeLabels: z.array(z.string().min(1).max(120)).max(20).optional(),
  moveToFolder: z.string().max(120).nullable().optional()
});

export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

    const { id } = paramsSchema.parse(await ctx.params);
    const url = new URL(request.url);
    const { businessId } = querySchema.parse({
      businessId: url.searchParams.get("businessId") ?? ""
    });

    if (!user.isAdmin) await requireBusinessRole(businessId, "operate_messages");

    const db = await createSupabaseServiceClient();
    const body = await getEmailBody(businessId, id, db);
    if (!body) return errorResponse("NOT_FOUND", "Email not found");

    const attachments = await Promise.all(
      body.attachments.map(async (a) => {
        const bucket = a.bucket ?? DEFAULT_ATTACHMENTS_BUCKET;
        // A retained email can outlive its browse capture. Signing does not
        // check that the object is still there, so a missing screenshot would
        // be a link that 404s. The pane already shows "Unavailable" for a null
        // url. Other buckets are unchanged.
        if (bucket === AIFLOW_SCREENSHOT_BUCKET) {
          const slash = a.storage_path.lastIndexOf("/");
          if (slash > 0) {
            const names = await listStoredFileNames(async (prefix, options) => {
              const { data, error } = await db.storage.from(bucket).list(prefix, options);
              if (error) return { data: null, error };
              return { data, error: null };
            }, a.storage_path.slice(0, slash));
            if (names && !names.has(a.storage_path.slice(slash + 1))) {
              return {
                filename: a.filename,
                mime_type: a.mime_type,
                size_bytes: a.size_bytes,
                url: null
              };
            }
          }
        }
        const { data } = await db.storage
          .from(bucket)
          .createSignedUrl(a.storage_path, SIGNED_URL_TTL_S, { download: a.filename });
        return {
          filename: a.filename,
          mime_type: a.mime_type,
          size_bytes: a.size_bytes,
          url: data?.signedUrl ?? null
        };
      })
    );

    return successResponse({
      body_preview: body.body_preview,
      body_full: body.body_full,
      body_html: body.body_html,
      attachments
    });
  } catch (err) {
    return handleRouteError(err);
  }
}

/**
 * PATCH /api/dashboard/emails/:id
 *   Body: { businessId, markRead?, markUnread?, archive?, unarchive?,
 *           addLabels?, removeLabels?, moveToFolder? }
 *   In-app organization for AI-mailbox (and any email_log) rows.
 */
export async function PATCH(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

    const { id } = paramsSchema.parse(await ctx.params);
    const body = organizeBodySchema.parse(await request.json());
    if (!user.isAdmin) await requireBusinessRole(body.businessId, "operate_messages");

    const limiter = rateLimit(`email-organize:${body.businessId}`, PATCH_RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many updates, slow down.", 429);
    }

    const result = await organizeMessage({
      businessId: body.businessId,
      emailLogId: id,
      actions: {
        markRead: body.markRead,
        markUnread: body.markUnread,
        archive: body.archive,
        unarchive: body.unarchive,
        addLabels: body.addLabels,
        removeLabels: body.removeLabels,
        moveToFolder: body.moveToFolder
      }
    });
    if (!result.ok) {
      return errorResponse("VALIDATION_ERROR", result.detail, 400);
    }
    return successResponse({ ok: true, provider: result.provider });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function DELETE(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await getAuthUser();
    if (!user) return errorResponse("UNAUTHORIZED", "Authentication required");

    const { id } = paramsSchema.parse(await ctx.params);
    const url = new URL(request.url);
    const { businessId } = querySchema.parse({
      businessId: url.searchParams.get("businessId") ?? ""
    });

    if (!user.isAdmin) await requireBusinessRole(businessId, "operate_messages");

    const limiter = rateLimit(`email-delete:${businessId}`, DELETE_RATE);
    if (!limiter.success) {
      return errorResponse("CONFLICT", "Too many deletes, slow down.", 429);
    }

    // Delete-if-exists semantics: ok even when the row is already gone so
    // flaky-network retries never surface an error for a completed delete.
    await softDeleteEmailLogEntry(businessId, id, user.userId);
    return successResponse({ ok: true });
  } catch (err) {
    return handleRouteError(err);
  }
}
