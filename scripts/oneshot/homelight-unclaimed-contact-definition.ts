/**
 * Pure builder: the HomeLight "still not claimed" owner notice carries the
 * lead's full name and contact details.
 *
 * ASK, 2026-12-08 (Amy Laidlaw). When a HomeLight referral is still not
 * claimed, Amy gets a text with only the alert's original facts (first
 * name, city, price, street). She wants the first name, last name, phone,
 * email, address, and price on it, the way the claimed alert already does.
 *
 * ROOT CAUSE. Two things, both fixed:
 *   - The two owner notices `notify_unclaimed` and `notify_unclaimed_ai`
 *     never printed phone or email, and printed only the first name. This
 *     one-shot rewrites their message.
 *   - The platform could not fill those fields: the run sits parked on its
 *     offer while the contact email lands, and the reveal ladder sits after
 *     the route step. The worker now re-reads the referral email before each
 *     reminder round and the owner handover, and keeps the lead's whole name
 *     from the contact email subject as `lead_full_name` (seeded from the
 *     portal's "First L." label until then).
 *
 * The headline keeps the exact wording "HomeLight referral: ..." and the
 * "Not claimed, full details in the portal" line of the current notice.
 * PR #2496 adds Amy's FOLLOW-UP header in code at send time and recognises
 * this notice by that wording, so the flow message itself adds no header.
 *
 * Ships dark: merge does not apply it. Apply after the worker deploy:
 *   npx tsx scripts/oneshot/homelight-unclaimed-contact.ts --apply
 *
 * Pure: no I/O. The applier reads, validates, writes, and records the ledger.
 */

export type Step = Record<string, unknown>;
export type Definition = { steps?: Step[] } & Record<string, unknown>;

/** The owner notices that say a HomeLight referral is still not claimed. */
export const UNCLAIMED_NOTICE_IDS = ["notify_unclaimed", "notify_unclaimed_ai"] as const;

/** Banner kept from the current notice so Amy's eye still catches it. */
export const UNCLAIMED_BANNER = "\u203C\uFE0F\u203C\uFE0F\u203C\uFE0F\u203C\uFE0F\u203C\uFE0F";

export const UNCLAIMED_NOTICE_MESSAGE = [
  UNCLAIMED_BANNER,
  "HomeLight referral: {{vars.lead_full_name}} ({{vars.lead_type}} in {{vars.city}}).",
  "Phone: {{vars.lead_phone}}",
  "Email: {{vars.lead_email}}",
  "Address: {{vars.lead_address}}",
  "Price: {{vars.price}}",
  "Claim status: {{vars.claim_state}}.",
  "Not claimed, full details in the portal: {{vars.leadUrl}}",
  "Outcome: {{vars.actions_taken}}."
].join("\n");

function walk(steps: unknown, visit: (step: Step) => void): void {
  if (!Array.isArray(steps)) return;
  for (const raw of steps) {
    if (!raw || typeof raw !== "object") continue;
    const step = raw as Step;
    visit(step);
    const branches = step.branches;
    if (Array.isArray(branches)) {
      for (const arm of branches) walk((arm as { steps?: unknown })?.steps, visit);
    }
    walk(step.else, visit);
  }
}

/** Every step with this id, wherever it nests (the notices repeat inside nested branch copies). */
export function findStepsById(def: Definition, id: string): Step[] {
  const found: Step[] = [];
  walk(def.steps, (step) => {
    if (step.id === id) found.push(step);
  });
  return found;
}

/**
 * Rewrite both unclaimed notices in place. Returns the ids it changed, empty
 * when the definition already carries the new message (idempotent).
 */
export function patchDefinition(def: Definition): string[] {
  const changed: string[] = [];
  for (const id of UNCLAIMED_NOTICE_IDS) {
    for (const step of findStepsById(def, id)) {
      if (step.type !== "notify_owner") continue;
      if (step.message === UNCLAIMED_NOTICE_MESSAGE) continue;
      step.message = UNCLAIMED_NOTICE_MESSAGE;
      if (!changed.includes(id)) changed.push(id);
    }
  }
  return changed;
}
