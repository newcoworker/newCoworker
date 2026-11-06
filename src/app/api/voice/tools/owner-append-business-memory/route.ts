/**
 * `owner_append_business_memory`, persist business-wide rules from **owner
 * Dashboard chat** into `business_configs.memory_md` (Rowboat vault
 * `memory.md`), then fire-and-forget VPS vault sync.
 *
 * The dedupe/append/truncate semantics live in the shared helper
 * (src/lib/dashboard-chat/memory-append.ts), also used directly by the
 * platform-inline chat turn's rule capture; this route remains the
 * gateway-authed adapter the VPS chat-worker calls.
 *
 * Security (primary): this tool is registered **only** on the Rowboat agent
 * `OwnerCoworker`. SMS uses `Coworker`, which does not list this tool, so
 * customers cannot invoke it even if the model hallucinated a call.
 *
 * Defense in depth: **refuse when `callerE164` is present** on the tool
 * envelope (voice/SMS-style tool calls that attribute a customer line).
 *
 * Removal confirmation: interactive calls (the dashboard agent, and any
 * voice/tool caller that posts model args) opt into the removal gate.
 * An append that would move lines out of active memory writes nothing
 * and returns the exact removed lines with a `needs_confirmation`
 * detail; the agent shows those lines to the owner and only calls again
 * with `confirm_removal: true` after a clear yes. Pure adds never need
 * confirmation.
 *
 * Silent background capture is the exception, and it is not a model
 * argument. The VPS chat-worker sets envelope `silentCapture: true`
 * (see `buildSilentOwnerAppendBody`). That flag is ignored when it
 * arrives inside `args`, so the agent cannot turn the gate off. Silent
 * capture cannot ask anyone. Lines it retires or overflows move to the
 * archive, the same way platform inline capture does by leaving the
 * gate off. A customer `callerE164` is still refused.
 */

import { z } from "zod";
import {
  agentToolDisabledResponse,
  gatewayBusinessGuard,
  voiceToolEnvelopeSchema,
  voiceToolResponse,
  voiceToolValidationError,
  type VoiceToolEnvelope
} from "@/lib/voice-tools/common";
import {
  BULLETS_MAX_CHARS,
  appendOwnerMemoryBullets,
  normalizeBulletLines
} from "@/lib/dashboard-chat/memory-append";
import { scheduleGraphIngest } from "@/lib/memory/schedule-graph-ingest";
import { logger } from "@/lib/logger";

// The vault re-seed (scheduleVaultSync → after()) runs post-response and SSHes
// into the tenant VPS. after() shares this single invocation budget, and
// syncVaultToVps alone allows a 60s SSH timeout plus Hostinger IP lookup + DB
// reads beforehand, so 60s would race the re-seed on a cold VPS. Budget well
// above the sync's own ceiling.
export const runtime = "nodejs";
export const maxDuration = 120;

const argsSchema = z.object({
  bullets: z.string().min(1).max(BULLETS_MAX_CHARS),
  // Only on the second call, after the owner said yes to the exact
  // removed lines returned by a needs_confirmation response. Never
  // invent a yes: without it, a removal append writes nothing.
  confirm_removal: z.boolean().optional()
});

/**
 * True only for the chat-worker's background capture. The flag has to sit
 * on the envelope. A copy inside `args` is model-controlled and must not
 * count, including the string `"true"`.
 */
function isSilentMemoryCapture(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  return (raw as { silentCapture?: unknown }).silentCapture === true;
}

export async function POST(request: Request) {
  let envelope: VoiceToolEnvelope;
  let silentCapture = false;
  try {
    const raw = await request.json().catch(() => ({}));
    envelope = voiceToolEnvelopeSchema.parse(raw);
    silentCapture = isSilentMemoryCapture(raw);
  } catch (err) {
    return voiceToolValidationError(
      err instanceof z.ZodError ? err.issues[0]?.message ?? "invalid envelope" : "invalid body"
    );
  }

  const bindGuard = await gatewayBusinessGuard(request, envelope.businessId);
  if (bindGuard) return bindGuard;

  if ((envelope.callerE164 ?? "").trim() !== "") {
    return voiceToolResponse({ ok: false, detail: "owner_dashboard_only" });
  }

  // Settings → Coworker tools: owners can turn off automatic business-memory
  // capture for dashboard chat. Enforced here (the platform chokepoint every
  // capture write goes through) so a worker that predates the toggle can't
  // persist rules the owner opted out of.
  const disabled = await agentToolDisabledResponse(
    envelope.businessId,
    "dashboard",
    "memory_capture"
  );
  if (disabled) return disabled;

  const parsed = argsSchema.safeParse(envelope.args);
  if (!parsed.success) {
    return voiceToolValidationError(parsed.error.issues[0]?.message ?? "invalid args");
  }

  if (normalizeBulletLines(parsed.data.bullets).length === 0) {
    return voiceToolValidationError("bullets must contain at least one non-empty line");
  }

  try {
    const result = await appendOwnerMemoryBullets(envelope.businessId, parsed.data.bullets, {
      // Interactive callers ask before a line leaves active memory.
      // Silent capture leaves the gate off: it cannot ask, and the
      // removed lines are archived rather than destroyed.
      requireRemovalConfirmation: !silentCapture,
      ...(parsed.data.confirm_removal !== undefined
        ? { confirmRemoval: parsed.data.confirm_removal }
        : {})
    });

    // Gated, unconfirmed removal: nothing was written, and the agent
    // must show the owner result.message verbatim and ask before
    // calling again with confirm_removal: true.
    if (result.needsConfirmation) {
      logger.info("voice-tools/owner-append-business-memory: needs_confirmation", {
        businessId: envelope.businessId,
        removedLines: result.removedLines
      });
      return voiceToolResponse({
        ok: false,
        detail: "needs_confirmation",
        message: result.message,
        data: {
          appended: false,
          needsConfirmation: true,
          removedLines: result.removedLines,
          savedBullets: [],
          skippedDuplicates: result.skippedDuplicates,
          memoryChars: result.memoryChars,
          truncated: false,
          archivedChars: result.archivedChars
        }
      });
    }

    // Knowledge-graph ingestion (mode-gated, off by default) runs after the
    // response like the vault sync, a graph failure can never break or slow
    // the capture, and the ingest never throws.
    if (result.savedBullets.length > 0) {
      scheduleGraphIngest(envelope.businessId, result.savedBullets);
    }

    logger.info(
      result.appended
        ? "voice-tools/owner-append-business-memory: appended"
        : "voice-tools/owner-append-business-memory: all duplicates, skipped",
      {
        businessId: envelope.businessId,
        bulletCount: result.savedBullets.length,
        skippedDuplicates: result.skippedDuplicates,
        memoryChars: result.memoryChars,
        truncated: result.truncated,
        archivedChars: result.archivedChars
      }
    );

    return voiceToolResponse({
      ok: true,
      data: {
        appended: result.appended,
        bulletCount: result.savedBullets.length,
        savedBullets: result.savedBullets,
        skippedDuplicates: result.skippedDuplicates,
        memoryChars: result.memoryChars,
        truncated: result.truncated,
        archivedChars: result.archivedChars
      }
    });
  } catch (err) {
    logger.warn("voice-tools/owner-append-business-memory failed", {
      businessId: envelope.businessId,
      error: err instanceof Error ? err.message : String(err)
    });
    return voiceToolResponse({ ok: false, detail: "internal_error" }, 500);
  }
}
