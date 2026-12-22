/**
 * `customer_set_birthday` voice tool.
 *
 * The caller volunteers their birthday on a call ("my birthday is
 * March 5"); we persist it on the contacts row so birthday automations
 * can fire. Month/day alone is enough (placeholder year server-side).
 * Never overwrites a different birthday already on file, that refusal
 * lives in the shared core (src/lib/customer-tools/handlers.ts).
 *
 * Scoping: the write is ALWAYS bound to envelope.callerE164, the number
 * actually on the call. A `phone` arg is accepted for declaration
 * symmetry with the sibling tools and deliberately IGNORED, so a caller
 * cannot set (or probe) another contact's birthday by naming a number.
 */

import { z } from "zod";
import {
  agentToolDisabledResponse,
  gatewayBusinessGuard,
  parseVoiceToolRequest,
  voiceToolResponse,
  voiceToolValidationError
} from "@/lib/voice-tools/common";
import { setCustomerBirthday } from "@/lib/customer-tools/handlers";
import { logger } from "@/lib/logger";

const argsSchema = z.object({
  /** Free-text birthday as heard, e.g. "March 5" or "1990-03-05". */
  birthday: z.string().min(1).max(64),
  /** Accepted and ignored: the caller number always wins (see header). */
  phone: z.string().max(64).optional()
});

export async function POST(request: Request) {
  let envelope;
  try {
    envelope = await parseVoiceToolRequest(request);
  } catch (err) {
    return voiceToolValidationError(
      err instanceof z.ZodError ? err.issues[0]?.message ?? "invalid envelope" : "invalid body"
    );
  }

  const bindGuard = await gatewayBusinessGuard(request, envelope.businessId);
  if (bindGuard) return bindGuard;

  const disabled = await agentToolDisabledResponse(
    envelope.businessId,
    "voice",
    "customer_set_birthday"
  );
  if (disabled) return disabled;

  const parsed = argsSchema.safeParse(envelope.args);
  if (!parsed.success) {
    return voiceToolValidationError(parsed.error.issues[0]?.message ?? "invalid args");
  }
  const phone = envelope.callerE164;
  if (!phone || !/^\+[1-9]\d{6,15}$/.test(phone)) {
    return voiceToolValidationError("missing or invalid caller phone");
  }

  try {
    return voiceToolResponse(
      await setCustomerBirthday(envelope.businessId, phone, parsed.data.birthday, "voice")
    );
  } catch (err) {
    logger.warn("voice-tools/customer-set-birthday failed", {
      businessId: envelope.businessId,
      phone,
      error: err instanceof Error ? err.message : String(err)
    });
    return voiceToolResponse({ ok: false, detail: "internal_error" }, 500);
  }
}
