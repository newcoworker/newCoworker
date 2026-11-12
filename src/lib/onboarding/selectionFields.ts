import { z } from "zod";
import { normalizePersistedBusinessType } from "@/lib/onboarding/businessTypes";
import { normalizePersistedCrm } from "@/lib/onboarding/intakeOptions";

/** Cap shared by signup, admin create, and Settings → Business profile. */
export const BUSINESS_TYPE_MAX_LENGTH = 120;

/**
 * Business type as stored: trimmed, with the "other" sentinel collision
 * already resolved. No length cap, so in-progress drafts and chat can
 * still accept a value the bounded writers would refuse.
 */
export const persistedBusinessTypeString = z
  .string()
  .transform((val) => normalizePersistedBusinessType(val));

/** CRM answer as stored. Same trim rules as the client save boundary. */
export const persistedCrmString = z.string().transform((val) => normalizePersistedCrm(val));

/**
 * Bounded business type for writers that already rejected anything over
 * 120 characters after trim (signup, admin create, settings).
 */
export function boundedBusinessTypeField(message = "Industry is too long") {
  return z.string().transform((val, ctx) => {
    const normalized = normalizePersistedBusinessType(val);
    if (normalized.length > BUSINESS_TYPE_MAX_LENGTH) {
      ctx.addIssue({ code: "custom", message });
      return z.NEVER;
    }
    return normalized;
  });
}
