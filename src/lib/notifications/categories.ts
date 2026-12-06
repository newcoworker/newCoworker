/**
 * Notification categories (BizBlasts-style per-event-type preferences).
 *
 * The channel toggles (sms_urgent / email_urgent / dashboard_alerts) say HOW
 * the owner wants to be reached; categories say WHICH events are worth
 * reaching them for. An alert is delivered only when both gates pass.
 * Generic urgent alerts ("general") are deliberately never category-gated,
 * they are the escalation path of last resort.
 */

import { ZOOM_ATTENDANCE_SCOPE_KIND } from "@/lib/bookings/attendance-core";

export type NotificationCategory = "leads" | "team" | "system" | "general";

/** Kind → category. Unknown/future kinds default to the ungated "general". */
export function resolveNotificationCategory(kind: string): NotificationCategory {
  switch (kind) {
    case "voice_capture":
    case "silent_inbound_call":
    case "link_click":
    case "agreed_callback":
    case "missed_callback_reminder":
      return "leads";
    case "voice_team_notify":
    case "sms_team_notify":
      return "team";
    case "byon_port":
    case "calendar_connection_broken":
    case "calendly_needs_reauth":
    case "connection_needs_reauth":
    case "meta_connection_broken":
    // A bounced email to a contact is a delivery fault, not a lead event: an
    // owner who muted "leads" to cut chatter (KYP has) still needs to hear
    // that the coworker could not reach someone. A do-not-contact request is
    // the same kind of fact: muting leads must not hide "please stop calling".
    case "contact_email_bounce":
    case "do_not_contact":
    // A carrier-dead number is the tenant's to act on (call another way,
    // fix the lead). Muting leads must not hide it.
    case "number_not_reachable":
    // A wrong number is the same kind of delivery fault: the owner has to
    // fix the contact's number. Muting leads must not hide it.
    case "wrong_number":
    case ZOOM_ATTENDANCE_SCOPE_KIND:
    // A stuck automation queue and a burst of calendar precheck failures
    // are operational faults. Muting leads must not hide them.
    case "aiflow_queue_stuck":
    case "aiflow_calendar_precheck_burst":
    // A missed SMS trigger is the same kind of operational fault: the
    // sweep pages only when an automation silently never started.
    case "aiflow_sms_trigger_missed":
      return "system";
    default:
      return "general";
  }
}

export type CategoryPreferenceFlags = {
  category_leads: boolean;
  category_team: boolean;
  category_system: boolean;
};

/** Whether the owner has this category switched on. "general" always is. */
export function notificationCategoryEnabled(
  category: NotificationCategory,
  prefs: CategoryPreferenceFlags
): boolean {
  switch (category) {
    case "leads":
      return prefs.category_leads;
    case "team":
      return prefs.category_team;
    case "system":
      return prefs.category_system;
    case "general":
      return true;
  }
}
