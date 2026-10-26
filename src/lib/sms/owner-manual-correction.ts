/**
 * Side effect of an owner-written text that corrects the coworker.
 *
 * The send itself already landed. This saves the correction on the contact
 * and asks the owner, on their normal alert channel, to add it to business
 * memory if it should apply to every lead. A failure here never fails the send.
 */

import { appendCustomerPinnedNote } from "@/lib/customer-tools/handlers";
import { getCustomerMemory } from "@/lib/customer-memory/db";
import { dispatchUrgentNotification } from "@/lib/notifications/dispatch";
import { isOwnerCorrection } from "../../../supabase/functions/_shared/owner_manual_context";

export type OwnerCorrectionDeps = {
  getMemory?: typeof getCustomerMemory;
  appendNote?: typeof appendCustomerPinnedNote;
  dispatch?: typeof dispatchUrgentNotification;
};

export async function applyOwnerCorrectionEffects(
  args: { businessId: string; toE164: string; text: string },
  deps: OwnerCorrectionDeps = {}
): Promise<{ noted: boolean; proposed: boolean }> {
  try {
    const text = args.text.trim();
    if (!isOwnerCorrection(text)) return { noted: false, proposed: false };
    /* c8 ignore next 3 -- production defaults; tests inject */
    const getMemory = deps.getMemory ?? getCustomerMemory;
    const appendNote = deps.appendNote ?? appendCustomerPinnedNote;
    const notify = deps.dispatch ?? dispatchUrgentNotification;

    const existing = await getMemory(args.businessId, args.toE164);
    if ((existing?.pinned_md ?? "").includes(text)) {
      return { noted: false, proposed: false };
    }
    const appended = await appendNote(
      args.businessId,
      args.toE164,
      `Owner correction (sent by text): ${text}`,
      "sms",
      "owner text"
    );
    if (!appended.ok) return { noted: false, proposed: false };

    try {
      await notify({
        businessId: args.businessId,
        kind: "urgent_alert",
        summary: "A text you sent may need a memory update",
        emailSubject: "Update business memory?",
        emailHeading: "Update business memory?",
        emailBody:
          `You sent this correction by text:\n\n${text}\n\n` +
          "It is saved on that contact. If it should apply to every lead, add it under Dashboard, Memory.",
        smsBody:
          "A text you sent may need a memory update. Add it under Dashboard, Memory if it should apply to every lead.",
        ctaPath: "/dashboard/memory"
      });
      return { noted: true, proposed: true };
    } catch {
      return { noted: true, proposed: false };
    }
  } catch {
    return { noted: false, proposed: false };
  }
}
