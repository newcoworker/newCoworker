import { describe, expect, it } from "vitest";
import {
  notificationCategoryEnabled,
  resolveNotificationCategory
} from "@/lib/notifications/categories";

describe("resolveNotificationCategory", () => {
  it("maps lead-capture kinds to leads", () => {
    expect(resolveNotificationCategory("voice_capture")).toBe("leads");
    expect(resolveNotificationCategory("silent_inbound_call")).toBe("leads");
    expect(resolveNotificationCategory("link_click")).toBe("leads");
    // An agreed callback is a lead event: an owner who muted "leads"
    // must not be paged for the owner alert (the to-do is still created).
    expect(resolveNotificationCategory("agreed_callback")).toBe("leads");
    // The missed-callback reminder is the same kind of lead event: an
    // owner who muted "leads" must not be paged for it either.
    expect(resolveNotificationCategory("missed_callback_reminder")).toBe("leads");
  });

  it("maps team-notify kinds to team", () => {
    expect(resolveNotificationCategory("voice_team_notify")).toBe("team");
    expect(resolveNotificationCategory("sms_team_notify")).toBe("team");
  });

    it("maps platform events to system", () => {
    expect(resolveNotificationCategory("byon_port")).toBe("system");
    expect(resolveNotificationCategory("calendar_connection_broken")).toBe("system");
    expect(resolveNotificationCategory("calendly_needs_reauth")).toBe("system");
    expect(resolveNotificationCategory("connection_needs_reauth")).toBe("system");
    // A bounced email to a contact is a delivery fault, not a lead event: an
    // owner who muted "leads" to cut chatter still needs to hear that the
    // coworker could not reach someone (KYP has leads off, system on).
    expect(resolveNotificationCategory("contact_email_bounce")).toBe("system");
    expect(resolveNotificationCategory("do_not_contact")).toBe("system");
    expect(resolveNotificationCategory("number_not_reachable")).toBe("system");
    // A wrong number is the same kind of delivery fault: the owner has to
    // fix the contact's number, and muting leads must not hide it.
    expect(resolveNotificationCategory("wrong_number")).toBe("system");
    expect(resolveNotificationCategory("zoom_attendance_scope")).toBe("system");
    expect(resolveNotificationCategory("aiflow_queue_stuck")).toBe("system");
    expect(resolveNotificationCategory("aiflow_calendar_precheck_burst")).toBe("system");
    expect(resolveNotificationCategory("aiflow_sms_trigger_missed")).toBe("system");
  });

  it("aiflow health and ops alert kinds never fall through to the ungated general category", () => {
    // Parity: every notification kind the aiflow health and ops sweep code
    // emits must map to "system", so an owner who muted system alerts is
    // not paged for them. The kinds are emitted by
    // src/lib/ai-flows/queue-health.ts (aiflow_queue_stuck,
    // aiflow_calendar_precheck_burst) and
    // src/lib/ai-flows/sms-trigger-health.ts (aiflow_sms_trigger_missed).
    // When a new aiflow health or ops alert kind is added, add it here;
    // a kind that falls through to "general" is ungated by design, so this
    // test is the only thing that stops the next new kind from paging
    // owners who turned system alerts off.
    for (const kind of [
      "aiflow_queue_stuck",
      "aiflow_calendar_precheck_burst",
      "aiflow_sms_trigger_missed"
    ]) {
      expect(resolveNotificationCategory(kind)).toBe("system");
    }
  });

  it("defaults unknown/future kinds to the ungated general category", () => {
    expect(resolveNotificationCategory("urgent_alert")).toBe("general");
    expect(resolveNotificationCategory("digest")).toBe("general");
    expect(resolveNotificationCategory("some_future_kind")).toBe("general");
    // Both booking alerts are deliberately ungated: an appointment nobody is
    // on the hook for is the escalation path, not a lead-marketing event.
    expect(resolveNotificationCategory("unassigned_booking")).toBe("general");
    expect(resolveNotificationCategory("assigned_booking")).toBe("general");
  });
});

describe("notificationCategoryEnabled", () => {
  const allOn = { category_leads: true, category_team: true, category_system: true };
  const allOff = { category_leads: false, category_team: false, category_system: false };

  it("reads the matching flag per category", () => {
    expect(notificationCategoryEnabled("leads", allOn)).toBe(true);
    expect(notificationCategoryEnabled("leads", allOff)).toBe(false);
    expect(notificationCategoryEnabled("team", allOn)).toBe(true);
    expect(notificationCategoryEnabled("team", allOff)).toBe(false);
    expect(notificationCategoryEnabled("system", allOn)).toBe(true);
    expect(notificationCategoryEnabled("system", allOff)).toBe(false);
  });

  it("general is always enabled, the escalation path can't be muted by category", () => {
    expect(notificationCategoryEnabled("general", allOff)).toBe(true);
  });
});
