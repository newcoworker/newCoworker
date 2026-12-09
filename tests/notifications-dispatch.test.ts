import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/businesses", () => ({
  getBusiness: vi.fn()
}));

vi.mock("@/lib/db/notification-preferences", () => ({
  getOrCreateNotificationPreferences: vi.fn()
}));

vi.mock("@/lib/db/notifications", () => ({
  insertNotification: vi.fn(async () => ({ id: "x" })),
  listRecentAlertsAbout: vi.fn(async () => ({ events: 0, summaries: [] }))
}));

vi.mock("@/lib/email/client", () => ({
  sendOwnerEmail: vi.fn()
}));

vi.mock("@/lib/whatsapp/deliver", () => ({
  deliverWhatsApp: vi.fn()
}));

vi.mock("@/lib/db/whatsapp-connections", () => ({
  getPublicWhatsAppConnection: vi.fn()
}));

// The Slack delivery core has its own suite (slack-deliver); mocking it keeps
// this one about what the DISPATCHER does with the outcome. Defaults to a
// never-connected tenant so every pre-Slack expectation is unchanged.
vi.mock("@/lib/slack/deliver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/slack/deliver")>();
  return {
    buildSlackAlertBlocks: actual.buildSlackAlertBlocks,
    deliverSlackAlert: vi.fn(),
    slackAlertTargetState: vi.fn(async () => ({
      connected: false,
      deliverable: false,
      alertChannelName: null
    }))
  };
});

vi.mock("@/lib/teams/deliver", () => ({
  deliverTeamsAlert: vi.fn(),
  teamsAlertTargetState: vi.fn(async () => ({ connected: false, hasTarget: false }))
}));

vi.mock("@/lib/google-chat/deliver", () => ({
  deliverGoogleChatAlert: vi.fn(),
  googleChatConnectedState: vi.fn(async () => false)
}));

vi.mock("@/lib/telegram/deliver", () => ({
  deliverTelegramAlert: vi.fn(),
  telegramAlertTargetState: vi.fn(async () => ({ connected: false, hasTarget: false }))
}));

/**
 * Push defaults to NEVER-SUBSCRIBED, exactly as the Slack, Telegram and Teams
 * mocks default to disconnected, and for the same reason: pushTargetState
 * fails TOWARD connected on a read error, so without this every one of the
 * thousands of expectations below would gain a push row and every
 * toHaveLength would break. The push describe block opts in explicitly.
 */
vi.mock("@/lib/push/db", () => ({
  pushTargetState: vi.fn(async () => ({ connected: false, deliverable: false }))
}));

vi.mock("@/lib/push/send", () => ({ deliverPush: vi.fn() }));

vi.mock("@/lib/telnyx/messaging", () => ({
  sendTelnyxSms: vi.fn(),
  getTelnyxMessagingForBusiness: vi.fn(async () => ({
    apiKey: "k",
    messagingProfileId: "mp"
  }))
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

// The locale resolver has its own suite; mocking it lets this one assert what
// the dispatcher DOES with a non-English owner. Defaults to "en" so every
// existing expectation is unchanged.
vi.mock("@/lib/i18n/owner-locale", () => ({
  resolveOwnerUiLocaleForEmail: vi.fn(async () => "en")
}));

// The contact-owner resolver has its own suite (notification-contact-owner);
// mocking it keeps this one about what the DISPATCHER does with the verdict.
const resolveContactOwnerTarget = vi.fn();
vi.mock("../supabase/functions/_shared/contact_owner_target.ts", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../supabase/functions/_shared/contact_owner_target")
  >();
  return {
    ...actual,
    resolveContactOwnerTarget: (...args: unknown[]) => resolveContactOwnerTarget(...args)
  };
});

vi.mock("@/lib/db/system-logs", () => ({ recordSystemLog: vi.fn() }));
vi.mock("@/lib/db/email-log", () => ({ recordNotificationEmail: vi.fn() }));

import { recordSystemLog } from "@/lib/db/system-logs";
import {
  alertSummarySimilarity,
  dispatchUrgentNotification,
  ownerAlertSentence,
  reportFailedChannels,
  resolveNotificationTargets,
  URGENT_ALERT_COOLDOWN_MAX,
  URGENT_ALERT_DUPLICATE_SIMILARITY
} from "@/lib/notifications/dispatch";
import { getBusiness } from "@/lib/db/businesses";
import { resolveOwnerUiLocaleForEmail } from "@/lib/i18n/owner-locale";
import { buildBookingOwnerAlert } from "@/lib/email/templates/booking-owner-alert";
import { getOrCreateNotificationPreferences } from "@/lib/db/notification-preferences";
import { listRecentAlertsAbout, insertNotification } from "@/lib/db/notifications";
import { sendOwnerEmail } from "@/lib/email/client";
import { recordNotificationEmail } from "@/lib/db/email-log";
import { sendTelnyxSms, getTelnyxMessagingForBusiness } from "@/lib/telnyx/messaging";
import { deliverWhatsApp } from "@/lib/whatsapp/deliver";
import { getPublicWhatsAppConnection } from "@/lib/db/whatsapp-connections";
import { deliverSlackAlert, slackAlertTargetState } from "@/lib/slack/deliver";
import { pushTargetState } from "@/lib/push/db";
import { deliverPush } from "@/lib/push/send";
import { deliverTelegramAlert, telegramAlertTargetState } from "@/lib/telegram/deliver";
import { deliverTeamsAlert, teamsAlertTargetState } from "@/lib/teams/deliver";
import {
  deliverGoogleChatAlert,
  googleChatConnectedState
} from "@/lib/google-chat/deliver";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { reviewDoNotContact } from "@/lib/do-not-contact/review";

const BIZ = "11111111-1111-4111-8111-111111111111";

const PREFS_ON = {
  business_id: BIZ,
  sms_urgent: true,
  email_urgent: true,
  email_digest: true,
  dashboard_alerts: true,
  alert_email: null,
  phone_number: null,
  unsubscribed_at: null,
  updated_at: "2026-01-01T00:00:00Z"
};

const BUSINESS = { id: BIZ, owner_email: "redacted16@example.com" };

/** Dave Lane, the roster member who claimed the lead. */
const DAVE_PHONE = "+16025245719";
const LEAD_PHONE = "+16026160662";
const TO_BUSINESS_OWNER = {
  target: "business_owner",
  emailTarget: "business_owner",
  memberId: null,
  memberName: null,
  phone: null,
  email: null,
  matchedBy: null,
  reason: "contact_unowned"
};
const GABBY_PHONE = "+14807202013";
/** Nobody owns this lead, so the seller-tagged pair is alerted instead. */
const TO_TEAM = {
  target: "team_broadcast",
  emailTarget: "business_owner",
  memberId: null,
  memberName: null,
  phone: null,
  email: null,
  matchedBy: null,
  reason: "contact_unowned",
  team: [
    { id: "m1", name: "Dave Lane", phone: DAVE_PHONE },
    { id: "m2", name: "Gabrielle Mota", phone: GABBY_PHONE }
  ]
};
const TO_DAVE = {
  target: "contact_owner",
  emailTarget: "business_owner",
  memberId: "m1",
  memberName: "Dave Lane",
  phone: DAVE_PHONE,
  email: null,
  matchedBy: "phone",
  reason: "employee_no_email"
};

describe("notifications/dispatch", () => {
  const original = process.env;
  let outboundLogInsert: ReturnType<typeof vi.fn>;
  let alertInsert: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.clearAllMocks();
    process.env = {
      ...original,
      ADMIN_EMAIL: "admin@example.com",
      TELNYX_OWNER_PHONE: "+15555550100",
      RESEND_API_KEY: "re_test",
      NEXT_PUBLIC_APP_URL: "https://app.example.com"
    };
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue(PREFS_ON as never);
    vi.mocked(getBusiness).mockResolvedValue(BUSINESS as never);
    // Re-pin the cooldown counter default: clearAllMocks keeps implementations,
    // so a suite that raised it (the cooldown tests) must not leak into the
    // next one now that suites run in more than one order-sensitive spot.
    vi.mocked(listRecentAlertsAbout).mockResolvedValue({ events: 0, summaries: [] } as never);
    vi.mocked(deliverWhatsApp).mockResolvedValue({
      ok: true,
      via: "text",
      messageId: "wamid-1"
    } as never);
    // Default: WhatsApp IS connected, so the channel is applicable and the
    // existing per-branch expectations below still hold. The never-connected
    // case is asserted on its own further down.
    vi.mocked(getPublicWhatsAppConnection).mockResolvedValue({
      business_id: BIZ,
      phone_number_id: "pn-1",
      is_active: true
    } as never);
    // Service client used ONLY for the best-effort owner_alert outbound-log
    // row after a successful SMS send.
    outboundLogInsert = vi.fn(async () => ({ error: null }));
    // Two tables come through this client now: the best-effort owner_alert
    // outbound-log row, and the claimable-alert record written after a team
    // broadcast. The latter chains .select().maybeSingle(), so it needs a
    // builder rather than a bare insert.
    alertInsert = vi.fn(() => ({
      select: () => ({ maybeSingle: async () => ({ data: { id: "alert1" }, error: null }) })
    }));
    vi.mocked(createSupabaseServiceClient).mockResolvedValue({
      from: vi.fn((table: string) =>
        table === "unowned_lead_alerts"
          ? { insert: alertInsert }
          : { insert: outboundLogInsert }
      )
    } as never);
    // Default success shape ({ id, channel }), the dispatcher destructures
    // the result to stamp telnyx_message_id on the outbound-log row.
    vi.mocked(sendTelnyxSms).mockResolvedValue({ id: "sms_id", channel: "sms" } as never);
    // Default: Slack NOT connected, so the pre-Slack expectations (four
    // channel fan-outs) hold; the slack-channel suite opts in per test.
    vi.mocked(slackAlertTargetState).mockResolvedValue({
      connected: false,
      deliverable: false,
      alertChannelName: null
    });
    vi.mocked(deliverSlackAlert).mockResolvedValue({ ok: false, reason: "not_connected" });
    // Default: no device has ever subscribed, same never-connected rule.
    vi.mocked(pushTargetState).mockResolvedValue({ connected: false, deliverable: false });
    vi.mocked(deliverPush).mockResolvedValue({ ok: false, reason: "not_connected" });
    // Default: Telegram NOT connected either, same reason as Slack above.
    // A never-connected channel records NOTHING, so the existing fan-out
    // counts keep meaning what they meant.
    vi.mocked(telegramAlertTargetState).mockResolvedValue({
      connected: false,
      hasTarget: false
    });
    vi.mocked(deliverTelegramAlert).mockResolvedValue({ ok: false, reason: "not_connected" });
    // Default: Teams NOT connected either, same never-connected rule.
    vi.mocked(teamsAlertTargetState).mockResolvedValue({ connected: false, hasTarget: false });
    vi.mocked(deliverTeamsAlert).mockResolvedValue({ ok: false, reason: "not_connected" });
    // Default: Google Chat NOT connected either, same never-connected rule.
    vi.mocked(googleChatConnectedState).mockResolvedValue(false);
    vi.mocked(deliverGoogleChatAlert).mockResolvedValue({ ok: false, reason: "not_connected" });
    // Default: no contact supplied, so nothing redirects.
    resolveContactOwnerTarget.mockResolvedValue(TO_BUSINESS_OWNER);
    // English unless a test says otherwise: clearAllMocks clears calls, not
    // implementations, so a locale set by one test would leak into the next.
    vi.mocked(resolveOwnerUiLocaleForEmail).mockResolvedValue("en" as never);
  });
  afterEach(() => {
    process.env = original;
  });

  it("resolveNotificationTargets prefers per-business prefs over owner_email and env", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...PREFS_ON,
      alert_email: "biz-alert@example.com",
      phone_number: "+15555550199"
    } as never);
    const t = await resolveNotificationTargets(BIZ);
    expect(t.email).toBe("biz-alert@example.com");
    expect(t.emails).toEqual(["biz-alert@example.com"]);
    expect(t.phone).toBe("+15555550199");
  });

  it("delivers an urgent alert to every address on the alert list", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...PREFS_ON,
      alert_email: ["amy@blshealing.net", "Amy@BlsHealing.net", "redacted01@example.com"]
    } as never);
    vi.mocked(sendOwnerEmail).mockResolvedValue("email_id" as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT call",
      kind: "urgent_alert"
    });
    const recipients = vi.mocked(sendOwnerEmail).mock.calls.map((call) => call[1]);
    expect(recipients).toEqual(["amy@blshealing.net", "redacted01@example.com"]);
  });

  it("keeps email and the dashboard when the alert is email-and-dashboard only", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue(PREFS_ON as never);
    vi.mocked(sendOwnerEmail).mockResolvedValue("email_id" as never);
    const result = await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "A queued automation is stuck",
      kind: "aiflow_queue_stuck",
      emailAndDashboardOnly: true
    });
    expect(sendOwnerEmail).toHaveBeenCalled();
    expect(sendTelnyxSms).not.toHaveBeenCalled();
    expect(deliverWhatsApp).not.toHaveBeenCalled();
    expect(result.results.some((row) => row.channel === "sms" && row.status === "skipped")).toBe(
      true
    );
  });

  it("resolveNotificationTargets coerces a stored bare 10-digit phone to E.164 at read time (pre-validation rows must still deliver, Amy's '6025550122', July 2026)", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...PREFS_ON,
      phone_number: "6025550122"
    } as never);
    const t = await resolveNotificationTargets(BIZ);
    expect(t.phone).toBe("+16025550122");
  });

  it("resolveNotificationTargets treats an uncoercible stored phone as no phone (falls back to the operator env number instead of failing at Telnyx)", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...PREFS_ON,
      phone_number: "555-1234"
    } as never);
    const t = await resolveNotificationTargets(BIZ);
    expect(t.phone).toBe("+15555550100");
  });

  it("resolveNotificationTargets falls back to owner_email when prefs.alert_email is null", async () => {
    const t = await resolveNotificationTargets(BIZ);
    expect(t.email).toBe("redacted16@example.com");
    expect(t.phone).toBe("+15555550100"); // env fallback for phone
  });

  it("resolveNotificationTargets falls back to ADMIN_EMAIL when no prefs/business email", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...PREFS_ON,
      alert_email: null
    } as never);
    vi.mocked(getBusiness).mockResolvedValue(null as never);
    const t = await resolveNotificationTargets(BIZ);
    expect(t.email).toBe("admin@example.com");
  });

  it("routes an international alert phone through the alpha profile when configured", async () => {
    process.env.TELNYX_INTL_ALPHA_PROFILE_ID = "alpha-prof";
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...PREFS_ON,
      phone_number: "+85261234567"
    } as never);
    vi.mocked(sendOwnerEmail).mockResolvedValue("email_id" as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT call",
      kind: "urgent_alert"
    });
    expect(sendTelnyxSms).toHaveBeenCalledTimes(1);
    const [config, to, text] = vi.mocked(sendTelnyxSms).mock.calls[0] as unknown as [
      { messagingProfileId: string; fromE164?: string; rcsAgentId?: string | null },
      string,
      string
    ];
    expect(to).toBe("+85261234567");
    expect(config.messagingProfileId).toBe("alpha-prof");
    // The profile's alpha identity is the sender: no from-number, and the
    // branded RCS agent must never ride an alpha-routed alert.
    expect(config.fromE164).toBeUndefined();
    expect(config.rcsAgentId).toBeNull();
    // One-way sender: the alert must say replies are not received.
    expect(text).toMatch(/Replies to this text are not received/);
  });

  it("keeps the tenant profile for a domestic alert phone even with the alpha profile configured", async () => {
    process.env.TELNYX_INTL_ALPHA_PROFILE_ID = "alpha-prof";
    vi.mocked(sendOwnerEmail).mockResolvedValue("email_id" as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT call",
      kind: "urgent_alert"
    });
    const [config, , text] = vi.mocked(sendTelnyxSms).mock.calls[0] as unknown as [
      { messagingProfileId: string },
      string,
      string
    ];
    expect(config.messagingProfileId).not.toBe("alpha-prof");
    expect(text).not.toMatch(/Replies to this text are not received/);
  });

  it("stays dormant for an international phone while the alpha env is unset", async () => {
    delete process.env.TELNYX_INTL_ALPHA_PROFILE_ID;
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...PREFS_ON,
      phone_number: "+85261234567"
    } as never);
    vi.mocked(sendOwnerEmail).mockResolvedValue("email_id" as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT call",
      kind: "urgent_alert"
    });
    const [config, , text] = vi.mocked(sendTelnyxSms).mock.calls[0] as unknown as [
      { messagingProfileId: string },
      string,
      string
    ];
    expect(config.messagingProfileId).not.toBe("alpha-prof");
    expect(text).not.toMatch(/Replies to this text are not received/);
  });

  it("dispatchUrgentNotification writes 3 sent rows and calls senders when toggles on", async () => {
    vi.mocked(sendOwnerEmail).mockResolvedValue("email_id" as never);
    const result = await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT call",
      kind: "urgent_alert"
    });

    expect(sendOwnerEmail).toHaveBeenCalledTimes(1);
    expect(sendTelnyxSms).toHaveBeenCalledTimes(1);
    const inserts = vi.mocked(insertNotification).mock.calls.map((c) => c[0] as Record<string, unknown>);
    const channelStatus = inserts.map((r) => `${r.delivery_channel}:${r.status}`);
    expect(channelStatus).toEqual(
      expect.arrayContaining(["dashboard:sent", "email:sent", "sms:sent"])
    );
    expect(result.results.find((r) => r.channel === "email")?.status).toBe("sent");
  });

  it("logs the alert email with the id a delivery receipt needs", async () => {
    // The notifications row says we DECIDED to alert and that the send call
    // returned. Neither is a claim that the mail arrived, and without the
    // provider id no receipt could ever correct it: that gap is why a tenant
    // whose owner had stopped receiving mail still looked healthy.
    vi.mocked(sendOwnerEmail).mockResolvedValue("re_abc" as never);
    delete process.env.MAILER_EMAIL;
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT call",
      kind: "urgent_alert"
    });
    expect(recordNotificationEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        toEmail: "redacted16@example.com",
        providerMessageId: "re_abc",
        fromEmail: null
      })
    );
  });

  it("stamps MAILER_EMAIL on the alert log when it is set", async () => {
    process.env.MAILER_EMAIL = "alerts@example.com";
    vi.mocked(sendOwnerEmail).mockResolvedValue("re_abc" as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT call",
      kind: "urgent_alert"
    });
    expect(recordNotificationEmail).toHaveBeenCalledWith(
      expect.objectContaining({ fromEmail: "alerts@example.com" })
    );
  });

  it("still logs the alert when the provider returned no id", async () => {
    vi.mocked(sendOwnerEmail).mockResolvedValue(null as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT call",
      kind: "urgent_alert"
    });
    expect(recordNotificationEmail).toHaveBeenCalledWith(
      expect.objectContaining({ providerMessageId: null })
    );
  });

  it("does not log a row for an email that never went out", async () => {
    vi.mocked(sendOwnerEmail).mockRejectedValue(new Error("resend down"));
    const result = await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT call",
      kind: "urgent_alert"
    });
    expect(recordNotificationEmail).not.toHaveBeenCalled();
    expect(result.results.find((r) => r.channel === "email")?.status).toBe("failed");
  });

  it("stores one identical summary on every channel row of a dispatch", async () => {
    // The four rows of one logical event must never drift apart: the UI list
    // title, the Detail fallback, and the deep-link grouping all assume it.
    vi.mocked(sendOwnerEmail).mockResolvedValue("email_id" as never);
    const summary = "Texter follow-up needed: call Kolton back about the East Valley search…";
    await dispatchUrgentNotification({ businessId: BIZ, summary, kind: "sms_team_notify" });
    const inserts = vi
      .mocked(insertNotification)
      .mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(inserts.length).toBeGreaterThanOrEqual(4);
    for (const row of inserts) {
      expect(row.summary).toBe(summary);
      expect((row.payload as Record<string, unknown>).summary).toBe(summary);
    }
  });

  it("trims trailing periods from the summary in the fallback SMS template", async () => {
    vi.mocked(sendOwnerEmail).mockResolvedValue("email_id" as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "A contact texted back. Reply from Messages on your dashboard.",
      kind: "urgent_alert"
    });
    const text = vi.mocked(sendTelnyxSms).mock.calls[0]?.[2] as string;
    expect(text).toBe(
      "New Coworker Alert: A contact texted back. Reply from Messages on your dashboard. Details: https://app.example.com/dashboard"
    );
    expect(text).not.toContain("..");
  });

  it("skips email when email_urgent toggle is off", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...PREFS_ON,
      email_urgent: false
    } as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT",
      kind: "urgent_alert"
    });
    expect(sendOwnerEmail).not.toHaveBeenCalled();
    const emailRow = vi
      .mocked(insertNotification)
      .mock.calls.map((c) => c[0] as Record<string, unknown>)
      .find((r) => r.delivery_channel === "email");
    expect(emailRow?.status).toBe("skipped");
    expect((emailRow?.payload as Record<string, unknown>).reason).toBe("email_urgent_disabled");
  });

  it("skips SMS when sms_urgent toggle is off", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...REACHABLE_PREFS,
      sms_urgent: false
    } as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT",
      kind: "urgent_alert"
    });
    expect(sendTelnyxSms).not.toHaveBeenCalled();
    const smsRow = vi
      .mocked(insertNotification)
      .mock.calls.map((c) => c[0] as Record<string, unknown>)
      .find((r) => r.delivery_channel === "sms");
    expect(smsRow?.status).toBe("skipped");
  });

  it("skips dashboard channel when dashboard_alerts is off", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...REACHABLE_PREFS,
      dashboard_alerts: false
    } as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT",
      kind: "urgent_alert"
    });
    const dashRow = vi
      .mocked(insertNotification)
      .mock.calls.map((c) => c[0] as Record<string, unknown>)
      .find((r) => r.delivery_channel === "dashboard");
    expect(dashRow?.status).toBe("skipped");
    expect((dashRow?.payload as Record<string, unknown>).reason).toBe("dashboard_alerts_disabled");
  });

  it("sends a dashboard-only alert when the dashboard is on, and no other channel", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...REACHABLE_PREFS
    } as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "Which is right?",
      kind: "knowledge_conflict",
      dashboardOnly: true // pragma: allowlist secret
    });
    expect(sendOwnerEmail).not.toHaveBeenCalled();
    expect(sendTelnyxSms).not.toHaveBeenCalled();
    const rows = vi.mocked(insertNotification).mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.delivery_channel).toBe("dashboard");
    expect(rows[0]?.status).toBe("sent");
  });

  it("rejects a dashboard-only alert when the dashboard is off, so the sweep does not stamp it sent", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...REACHABLE_PREFS,
      dashboard_alerts: false
    } as never);
    await expect(
      dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Which is right?",
        kind: "knowledge_conflict",
        dashboardOnly: true // pragma: allowlist secret
      })
    ).rejects.toThrow("dashboard_only_not_delivered:dashboard_alerts_disabled");
    const dashRow = vi
      .mocked(insertNotification)
      .mock.calls.map((c) => c[0] as Record<string, unknown>)
      .find((r) => r.delivery_channel === "dashboard");
    expect(dashRow?.status).toBe("skipped");
    expect(sendTelnyxSms).not.toHaveBeenCalled();
  });

  it("rejects a dashboard-only alert when the owner unsubscribed", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...REACHABLE_PREFS,
      unsubscribed_at: "2026-05-01T00:00:00Z"
    } as never);
    await expect(
      dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Which is right?",
        kind: "knowledge_conflict",
        dashboardOnly: true // pragma: allowlist secret
      })
    ).rejects.toThrow("dashboard_only_not_delivered:unsubscribed");
  });

  it("hard-skips ALL channels when unsubscribed_at is set, even if toggles are on", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...PREFS_ON,
      unsubscribed_at: "2026-05-01T00:00:00Z"
    } as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT",
      kind: "urgent_alert"
    });
    expect(sendOwnerEmail).not.toHaveBeenCalled();
    expect(sendTelnyxSms).not.toHaveBeenCalled();
    const rows = vi.mocked(insertNotification).mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(rows.every((r) => r.status === "skipped")).toBe(true);
    expect(rows.every((r) => (r.payload as Record<string, unknown>).reason === "unsubscribed")).toBe(
      true
    );
  });

  it("records failed status when email send throws", async () => {
    vi.mocked(sendOwnerEmail).mockRejectedValue(new Error("resend down"));
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT",
      kind: "urgent_alert"
    });
    const emailRow = vi
      .mocked(insertNotification)
      .mock.calls.map((c) => c[0] as Record<string, unknown>)
      .find((r) => r.delivery_channel === "email");
    expect(emailRow?.status).toBe("failed");
    expect((emailRow?.payload as Record<string, unknown>).reason).toContain("resend down");
  });

  it("records failed status when SMS send throws", async () => {
    vi.mocked(sendTelnyxSms).mockRejectedValue(new Error("telnyx down"));
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT",
      kind: "urgent_alert"
    });
    const smsRow = vi
      .mocked(insertNotification)
      .mock.calls.map((c) => c[0] as Record<string, unknown>)
      .find((r) => r.delivery_channel === "sms");
    expect(smsRow?.status).toBe("failed");
  });

  describe("monthly SMS cap (Nov 6 2026 hard-stop)", () => {
    const capRows = (channel: string) =>
      vi
        .mocked(insertNotification)
        .mock.calls.map((c) => c[0] as Record<string, unknown>)
        .filter((r) => r.delivery_channel === channel);

    it("records skipped:monthly_sms_limit (not failed) when the cap refuses the SMS leg", async () => {
      // Pin the email mock: the previous test rejects it, and clearAllMocks
      // keeps implementations, so without this the email leg fails here.
      vi.mocked(sendOwnerEmail).mockResolvedValue("email_id" as never);
      vi.mocked(sendTelnyxSms).mockRejectedValue(new Error("Monthly SMS limit reached"));
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      const smsRows = capRows("sms");
      expect(smsRows).toHaveLength(1);
      expect(smsRows[0]?.status).toBe("skipped");
      expect((smsRows[0]?.payload as Record<string, unknown>).reason).toBe("monthly_sms_limit");
      // A skipped channel is a decision, not a fault: no System Errors card.
      expect(recordSystemLog).not.toHaveBeenCalled();
      // The SMS leg reserves a slot (no meterMode override) and the other
      // channels still deliver.
      expect(vi.mocked(sendTelnyxSms).mock.calls[0][3]).not.toHaveProperty("meterMode");
      expect(capRows("email")[0]?.status).toBe("sent");
      expect(capRows("dashboard")[0]?.status).toBe("sent");
    });

    it("force-enables the email fallback once for an SMS-only owner, with the cap note", async () => {
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        email_urgent: false
      } as never);
      vi.mocked(sendOwnerEmail).mockResolvedValue("email_id" as never);
      vi.mocked(sendTelnyxSms).mockRejectedValue(new Error("Monthly SMS limit reached"));
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      const smsRows = capRows("sms");
      expect(smsRows[0]?.status).toBe("skipped");
      expect((smsRows[0]?.payload as Record<string, unknown>).reason).toBe("monthly_sms_limit");
      expect(sendOwnerEmail).toHaveBeenCalledTimes(1);
      const opts = vi.mocked(sendOwnerEmail).mock.calls[0][3] as { text?: string; html?: string };
      expect(opts.text).toContain(
        "This came by email because your monthly SMS limit has been reached. Buy an SMS pack from Billing to resume text alerts."
      );
      expect(opts.html).toContain("monthly SMS limit has been reached");
      expect(capRows("email").some((r) => r.status === "sent")).toBe(true);
    });

    it("does not force-enable email when the owner is unsubscribed", async () => {
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        email_urgent: false,
        unsubscribed_at: "2026-05-01T00:00:00Z"
      } as never);
      vi.mocked(sendTelnyxSms).mockRejectedValue(new Error("Monthly SMS limit reached"));
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect(sendOwnerEmail).not.toHaveBeenCalled();
      expect(capRows("sms")[0]?.status).toBe("skipped");
    });

    it("sends the fallback email once for a team broadcast capped on every phone", async () => {
      resolveContactOwnerTarget.mockResolvedValue(TO_TEAM);
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        email_urgent: false
      } as never);
      vi.mocked(sendOwnerEmail).mockResolvedValue("email_id" as never);
      vi.mocked(sendTelnyxSms).mockRejectedValue(new Error("Monthly SMS limit reached"));
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Richard",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      const smsRows = capRows("sms");
      expect(smsRows).toHaveLength(2);
      expect(smsRows.every((r) => r.status === "skipped")).toBe(true);
      expect(
        smsRows.every((r) => (r.payload as Record<string, unknown>).reason === "monthly_sms_limit")
      ).toBe(true);
      expect(sendOwnerEmail).toHaveBeenCalledTimes(1);
    });
  });

  it("records skipped:no_email when no email recipient resolvable", async () => {
    delete process.env.ADMIN_EMAIL;
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...PREFS_ON,
      alert_email: null
    } as never);
    vi.mocked(getBusiness).mockResolvedValue(null as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT",
      kind: "urgent_alert"
    });
    const emailRow = vi
      .mocked(insertNotification)
      .mock.calls.map((c) => c[0] as Record<string, unknown>)
      .find((r) => r.delivery_channel === "email");
    expect(emailRow?.status).toBe("skipped");
    expect((emailRow?.payload as Record<string, unknown>).reason).toBe("no_email");
  });

  it("records skipped:no_phone when phone unresolvable", async () => {
    delete process.env.TELNYX_OWNER_PHONE;
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT",
      kind: "urgent_alert"
    });
    const smsRow = vi
      .mocked(insertNotification)
      .mock.calls.map((c) => c[0] as Record<string, unknown>)
      .find((r) => r.delivery_channel === "sms");
    expect(smsRow?.status).toBe("skipped");
    expect((smsRow?.payload as Record<string, unknown>).reason).toBe("no_phone");
  });

  it("passes unsubscribe URL anchored at the app origin with bid=<uuid>", async () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://app.example.com";
    vi.mocked(sendOwnerEmail).mockResolvedValue("ok" as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT",
      kind: "urgent_alert"
    });
    const call = vi.mocked(sendOwnerEmail).mock.calls[0];
    const opts = call[3] as { unsubscribeUrl?: string | null; text?: string; html?: string };
    expect(opts.unsubscribeUrl).toBe(
      `https://app.example.com/api/notifications/unsubscribe?bid=${encodeURIComponent(BIZ)}`
    );
    // Must NOT live under /dashboard (regression for the original bot finding).
    expect(opts.unsubscribeUrl).not.toContain("/dashboard/api/");
    expect(opts.html).toContain("https://app.example.com/dashboard");
    expect(opts.html).not.toContain("//dashboard");
  });

  describe("per-alert heading, CTA, and locale-aware copy", () => {
    it("emailHeading replaces the H1 so the subject is not repeated as a heading", async () => {
      vi.mocked(sendOwnerEmail).mockResolvedValue("ok" as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert",
        emailSubject: "A very long subject line that should not become the heading",
        emailHeading: "Short heading"
      });
      const opts = vi.mocked(sendOwnerEmail).mock.calls[0][3] as { html?: string };
      const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(opts.html ?? "")?.[1] ?? "";
      expect(h1).toContain("Short heading");
      // The subject still belongs in <title>; what must not repeat is the H1.
      expect(h1).not.toContain("A very long subject line");
    });

    it("without emailHeading the subject stays the heading, as before", async () => {
      vi.mocked(sendOwnerEmail).mockResolvedValue("ok" as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert",
        emailSubject: "Still the heading"
      });
      const opts = vi.mocked(sendOwnerEmail).mock.calls[0][3] as { html?: string };
      expect(opts.html).toContain("Still the heading");
    });

    it("ctaPath moves the button, the fallback link, and the SMS link together", async () => {
      vi.mocked(sendOwnerEmail).mockResolvedValue("ok" as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert",
        ctaPath: "/dashboard/customers/%2B12185550101",
        ctaLabel: "Assign this contact"
      });
      const opts = vi.mocked(sendOwnerEmail).mock.calls[0][3] as { html?: string };
      expect(opts.html).toContain("https://app.example.com/dashboard/customers/%2B12185550101");
      expect(opts.html).toContain("Assign this contact");
      // A button pointing one place and a text link pointing another is the
      // bug this guards: all three must agree.
      const smsBody = vi.mocked(sendTelnyxSms).mock.calls[0][2] as string;
      expect(smsBody).toContain("https://app.example.com/dashboard/customers/%2B12185550101");
    });

    it("defaults stay the bare dashboard and the localized Open dashboard label", async () => {
      vi.mocked(sendOwnerEmail).mockResolvedValue("ok" as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      const opts = vi.mocked(sendOwnerEmail).mock.calls[0][3] as { html?: string };
      expect(opts.html).toContain("https://app.example.com/dashboard");
      expect(opts.html).toContain("Open dashboard");
    });

    it("emailTemplate is handed the resolved locale and supplies every piece of copy", async () => {
      vi.mocked(sendOwnerEmail).mockResolvedValue("ok" as never);
      const seenLocales: string[] = [];
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert",
        emailTemplate: (locale) => {
          seenLocales.push(locale);
          return {
            subject: "Templated subject",
            heading: "Templated heading",
            body: "First block.\n\nSecond block.",
            ctaLabel: "Templated CTA",
            ctaPath: "/dashboard/bookings"
          };
        }
      });
      // English is the hard default; the resolver is keyed on the recipient.
      expect(seenLocales).toEqual(["en"]);
      const call = vi.mocked(sendOwnerEmail).mock.calls[0];
      expect(call[2]).toBe("Templated subject");
      const opts = call[3] as { html?: string; text?: string };
      expect(opts.html).toContain("Templated heading");
      expect(opts.html).toContain("Templated CTA");
      expect(opts.html).toContain("https://app.example.com/dashboard/bookings");
      expect(opts.text).toContain("First block.");
      expect(opts.text).toContain("Second block.");
    });

    it("a Spanish owner actually RECEIVES the Spanish copy, not just a Spanish-capable callback", async () => {
      // The bug this pins: supplying both an explicit emailSubject/emailBody
      // and a template meant the explicit English always won, so locale
      // resolution ran and its result was thrown away. Asserting the callback
      // returns Spanish is not enough; assert the SENT message.
      vi.mocked(resolveOwnerUiLocaleForEmail).mockResolvedValue("es" as never);
      vi.mocked(sendOwnerEmail).mockResolvedValue("ok" as never);

      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "assigned_booking",
        emailTemplate: (locale) => {
          const copy = buildBookingOwnerAlert({
            state: "unowned",
            attendeeName: "Brett Douglas",
            attendeePhone: "+12185550101",
            startLocal: "viernes, 14 de agosto de 2026",
            summary: "Discovery Call",
            surface: "booking_page",
            locale
          });
          return {
            subject: copy.subject,
            heading: copy.heading,
            body: copy.body,
            ctaLabel: copy.ctaLabel,
            ctaPath: copy.ctaPath
          };
        }
      });

      const call = vi.mocked(sendOwnerEmail).mock.calls[0];
      expect(call[2]).toContain("necesita responsable");
      const opts = call[3] as { html?: string; text?: string };
      expect(opts.text).toContain("agendó");
      expect(opts.html).toContain("Asignar este contacto");
      expect(opts.text).not.toContain("needs an owner");
    });

    it("an explicit emailSubject still wins over the template, so callers can override", async () => {
      vi.mocked(sendOwnerEmail).mockResolvedValue("ok" as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert",
        emailSubject: "Explicit wins",
        emailTemplate: () => ({
          subject: "Templated subject",
          heading: "Templated heading",
          body: "Body.",
          ctaLabel: "CTA",
          ctaPath: "/dashboard"
        })
      });
      expect(vi.mocked(sendOwnerEmail).mock.calls[0][2]).toBe("Explicit wins");
    });
  });

  it("does not crash when prefs lookup throws, falls through to env defaults", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockRejectedValue(new Error("db blip"));
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT",
      kind: "urgent_alert"
    });
    // env has phone + admin/owner email; defaults are toggles-on
    expect(sendOwnerEmail).toHaveBeenCalled();
    expect(sendTelnyxSms).toHaveBeenCalled();
  });

  it("does not crash when business lookup throws", async () => {
    vi.mocked(getBusiness).mockRejectedValue(new Error("biz blip"));
    const t = await resolveNotificationTargets(BIZ);
    // owner_email lookup failed → falls back to ADMIN_EMAIL
    expect(t.email).toBe("admin@example.com");
  });

  it("swallows insertNotification failures (best-effort history)", async () => {
    vi.mocked(insertNotification).mockRejectedValue(new Error("db gone"));
    // Should not throw even though every history-row write fails.
    await expect(
      dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      })
    ).resolves.toBeDefined();
  });

  it("swallows non-Error insert failures (e.g. plain string thrown)", async () => {
    // Throw a non-Error value to exercise the `String(err)` branch in the logger.
    vi.mocked(insertNotification).mockRejectedValue("plain string error");
    await expect(
      dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      })
    ).resolves.toBeDefined();
  });

  it("records fallback reason when email sender throws non-Error", async () => {
    vi.mocked(sendOwnerEmail).mockRejectedValue("string-error");
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT",
      kind: "urgent_alert"
    });
    const emailRow = vi
      .mocked(insertNotification)
      .mock.calls.map((c) => c[0] as Record<string, unknown>)
      .find((r) => r.delivery_channel === "email");
    expect(emailRow?.status).toBe("failed");
    expect((emailRow?.payload as Record<string, unknown>).reason).toBe("send_failed");
  });

  it("records fallback reason when SMS sender throws non-Error", async () => {
    vi.mocked(sendTelnyxSms).mockRejectedValue("string-error");
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT",
      kind: "urgent_alert"
    });
    const smsRow = vi
      .mocked(insertNotification)
      .mock.calls.map((c) => c[0] as Record<string, unknown>)
      .find((r) => r.delivery_channel === "sms");
    expect(smsRow?.status).toBe("failed");
    expect((smsRow?.payload as Record<string, unknown>).reason).toBe("send_failed");
  });

  describe("owner_alert outbound log (dashboard Messages thread visibility)", () => {
    it("writes an sms_outbound_log row with source owner_alert after a successful send", async () => {
      vi.mocked(getTelnyxMessagingForBusiness).mockResolvedValue({
        apiKey: "k",
        messagingProfileId: "mp",
        fromE164: "+15555550111"
      } as never);
      vi.mocked(sendTelnyxSms).mockResolvedValue({ id: "tx-123", channel: "sms" } as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Take over with +15555550123",
        kind: "urgent_alert"
      });
      expect(outboundLogInsert).toHaveBeenCalledTimes(1);
      expect(outboundLogInsert).toHaveBeenCalledWith({
        business_id: BIZ,
        to_e164: "+15555550100",
        from_e164: "+15555550111",
        body: expect.stringContaining("Take over with +15555550123"),
        source: "owner_alert",
        run_id: null,
        flow_id: null,
        telnyx_message_id: "tx-123",
        channel: "sms"
      });
      vi.mocked(sendTelnyxSms).mockResolvedValue({
        id: "tx-charged",
        channel: "sms",
        chargeId: "chg-dispatch"
      } as never);
      outboundLogInsert.mockClear();
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Take over with +15555550123",
        kind: "urgent_alert"
      });
      expect(outboundLogInsert).toHaveBeenCalledWith(
        expect.objectContaining({
          meter_charge_id: "chg-dispatch",
          telnyx_message_id: "tx-charged"
        })
      );
      // The sent history row is unaffected by the log write.
      const smsRow = vi
        .mocked(insertNotification)
        .mock.calls.map((c) => c[0] as Record<string, unknown>)
        .find((r) => r.delivery_channel === "sms");
      expect(smsRow?.status).toBe("sent");
    });

    it("copies the meter charge id onto the owner_alert outbound log", async () => {
      vi.mocked(sendTelnyxSms).mockResolvedValue({
        id: "tx-charge",
        channel: "sms",
        chargeId: "ch-alert"
      } as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect(outboundLogInsert).toHaveBeenCalledWith(
        expect.objectContaining({
          source: "owner_alert",
          telnyx_message_id: "tx-charge",
          meter_charge_id: "ch-alert"
        })
      );
    });

    it("logs from_e164 null when the resolved config has no from number", async () => {
      vi.mocked(getTelnyxMessagingForBusiness).mockResolvedValue({
        apiKey: "k",
        messagingProfileId: "mp"
      } as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect(outboundLogInsert).toHaveBeenCalledWith(
        expect.objectContaining({ from_e164: null, source: "owner_alert" })
      );
    });

    it("does not log when the SMS send failed", async () => {
      vi.mocked(sendTelnyxSms).mockRejectedValue(new Error("telnyx down"));
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect(outboundLogInsert).not.toHaveBeenCalled();
    });

    it("keeps the sent status when the outbound-log insert returns an error", async () => {
      outboundLogInsert.mockResolvedValue({ error: { message: "constraint violated" } } as never);
      const result = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect(result.results.find((r) => r.channel === "sms")?.status).toBe("sent");
    });

    it("keeps the sent status when the service client throws an Error", async () => {
      vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("db gone"));
      const result = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect(result.results.find((r) => r.channel === "sms")?.status).toBe("sent");
    });

    it("keeps the sent status when the service client throws a non-Error (String(err) branch)", async () => {
      vi.mocked(createSupabaseServiceClient).mockRejectedValue("plain failure");
      const result = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect(result.results.find((r) => r.channel === "sms")?.status).toBe("sent");
    });
  });

  it("logs business-lookup failure with non-Error rejection (String(err) branch)", async () => {
    vi.mocked(getBusiness).mockRejectedValue("plain rejection");
    await resolveNotificationTargets(BIZ);
  });

  it("logs prefs-lookup failure with non-Error rejection", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockRejectedValue("blip");
    await resolveNotificationTargets(BIZ);
  });

  it("strips a trailing slash from NEXT_PUBLIC_APP_URL so no double-slash leaks into emails", async () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://app.example.com/";
    vi.mocked(sendOwnerEmail).mockResolvedValue("ok" as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT",
      kind: "urgent_alert"
    });
    const call = vi.mocked(sendOwnerEmail).mock.calls[0];
    const opts = call[3] as { unsubscribeUrl?: string | null; text?: string; html?: string };
    expect(opts.unsubscribeUrl).toBe(
      `https://app.example.com/api/notifications/unsubscribe?bid=${encodeURIComponent(BIZ)}`
    );
    expect(opts.unsubscribeUrl).not.toContain("//api/");
    expect(opts.text).toContain("https://app.example.com/dashboard");
    expect(opts.text).not.toContain("//dashboard");
    expect(opts.html).toContain("https://app.example.com/dashboard");
    expect(opts.html).not.toContain("//dashboard");
  });

  it("resolveNotificationTargets defaults categories ON for rows read before the categories migration", async () => {
    // PREFS_ON has no category_* fields (legacy row shape).
    const t = await resolveNotificationTargets(BIZ);
    expect(t.categories).toEqual({
      category_leads: true,
      category_team: true,
      category_system: true
    });
  });

  it("resolveNotificationTargets surfaces stored category flags", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...PREFS_ON,
      category_leads: false,
      category_team: true,
      category_system: false
    } as never);
    const t = await resolveNotificationTargets(BIZ);
    expect(t.categories).toEqual({
      category_leads: false,
      category_team: true,
      category_system: false
    });
  });

  it("suppresses every channel (with skipped rows) when the event's category is off", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...PREFS_ON,
      category_leads: false
    } as never);
    const result = await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "New lead captured",
      kind: "voice_capture"
    });
    expect(sendOwnerEmail).not.toHaveBeenCalled();
    expect(sendTelnyxSms).not.toHaveBeenCalled();
    const rows = vi.mocked(insertNotification).mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.status === "skipped")).toBe(true);
    expect(
      rows.every(
        (r) => (r.payload as Record<string, unknown>).reason === "category_leads_disabled"
      )
    ).toBe(true);
    expect(result.results.map((r) => r.channel).sort()).toEqual([
      "dashboard",
      "email",
      "sms",
      "whatsapp"
    ]);
  });

  it("delivers category-gated kinds normally when the category is on", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...PREFS_ON,
      category_team: true
    } as never);
    vi.mocked(sendOwnerEmail).mockResolvedValue("ok" as never);
    vi.mocked(sendTelnyxSms).mockResolvedValue("ok" as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "Routed to Dana",
      kind: "sms_team_notify"
    });
    expect(sendOwnerEmail).toHaveBeenCalled();
    expect(sendTelnyxSms).toHaveBeenCalled();
  });

  it("never category-gates generic urgent alerts, even with every category off", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...PREFS_ON,
      category_leads: false,
      category_team: false,
      category_system: false
    } as never);
    vi.mocked(sendOwnerEmail).mockResolvedValue("ok" as never);
    vi.mocked(sendTelnyxSms).mockResolvedValue("ok" as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT",
      kind: "urgent_alert"
    });
    expect(sendOwnerEmail).toHaveBeenCalled();
    expect(sendTelnyxSms).toHaveBeenCalled();
  });

  it("gates system-category kinds on category_system", async () => {
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...PREFS_ON,
      category_system: false
    } as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "Port update",
      kind: "byon_port"
    });
    expect(sendOwnerEmail).not.toHaveBeenCalled();
    const rows = vi.mocked(insertNotification).mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(
      rows.every(
        (r) => (r.payload as Record<string, unknown>).reason === "category_system_disabled"
      )
    ).toBe(true);
  });

  it("gates a missed SMS trigger alert on category_system", async () => {
    // Bugbot (Nov 23 2026): aiflow_sms_trigger_missed was not mapped in
    // resolveNotificationCategory, so it fell through to the ungated
    // "general" category and owners with category_system off still got
    // paged. It must map to "system" like its siblings.
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...PREFS_ON,
      category_system: false
    } as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "1 incoming text matched an automation in the last 24 hours, but it never started.",
      kind: "aiflow_sms_trigger_missed"
    });
    expect(sendOwnerEmail).not.toHaveBeenCalled();
    expect(sendTelnyxSms).not.toHaveBeenCalled();
    const rows = vi.mocked(insertNotification).mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(rows.length).toBeGreaterThan(0);
    expect(
      rows.every(
        (r) => (r.payload as Record<string, unknown>).reason === "category_system_disabled"
      )
    ).toBe(true);
  });

  // A business that never connected WhatsApp has no WhatsApp channel to
  // report on, so NO whatsapp row is written on ANY branch. The check used
  // to sit on the delivery path only, so the branches below still wrote
  // rows: live, 4 businesses had 87 whatsapp rows between them and not one
  // of them had a connection.
  describe("never-connected WhatsApp writes no rows", () => {
    beforeEach(() => {
      vi.mocked(getPublicWhatsAppConnection).mockResolvedValue(null as never);
    });

    const whatsappRows = () =>
      vi
        .mocked(insertNotification)
        .mock.calls.map((c) => c[0] as Record<string, unknown>)
        .filter((r) => r.delivery_channel === "whatsapp");

    it("writes none on the delivery path, and never calls the sender", async () => {
      vi.mocked(sendOwnerEmail).mockResolvedValue("ok" as never);
      const result = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect(whatsappRows()).toHaveLength(0);
      expect(deliverWhatsApp).not.toHaveBeenCalled();
      expect(result.results.some((r) => r.channel === "whatsapp")).toBe(false);
    });

    it("writes none when the event's category is off", async () => {
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        category_leads: false
      } as never);
      const result = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "New lead captured",
        kind: "voice_capture"
      });
      expect(whatsappRows()).toHaveLength(0);
      expect(result.results.map((r) => r.channel).sort()).toEqual(["dashboard", "email", "sms"]);
    });

    it("writes none when there is no owner phone", async () => {
      delete process.env.TELNYX_OWNER_PHONE;
      vi.mocked(sendOwnerEmail).mockResolvedValue("ok" as never);
      await dispatchUrgentNotification({ businessId: BIZ, summary: "URGENT", kind: "urgent_alert" });
      expect(whatsappRows()).toHaveLength(0);
    });

    it("writes none when the WhatsApp toggle is off", async () => {
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        whatsapp_urgent: false
      } as never);
      vi.mocked(sendOwnerEmail).mockResolvedValue("ok" as never);
      await dispatchUrgentNotification({ businessId: BIZ, summary: "URGENT", kind: "urgent_alert" });
      expect(whatsappRows()).toHaveLength(0);
    });

    it("writes none when the owner unsubscribed from everything", async () => {
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        unsubscribed_at: "2026-08-01T00:00:00Z"
      } as never);
      await dispatchUrgentNotification({ businessId: BIZ, summary: "URGENT", kind: "urgent_alert" });
      expect(whatsappRows()).toHaveLength(0);
    });
  });

  it("still records a skip for a connection that exists but is inactive", async () => {
    // Owner-actionable: they connected WhatsApp and it lapsed, so the honest
    // skip row stays. Only never-connected goes silent.
    vi.mocked(deliverWhatsApp).mockResolvedValue({
      ok: false,
      reason: "connection_inactive"
    } as never);
    vi.mocked(sendOwnerEmail).mockResolvedValue("ok" as never);
    await dispatchUrgentNotification({ businessId: BIZ, summary: "URGENT", kind: "urgent_alert" });
    const wa = vi
      .mocked(insertNotification)
      .mock.calls.map((c) => c[0] as Record<string, unknown>)
      .filter((r) => r.delivery_channel === "whatsapp");
    expect(wa).toHaveLength(1);
    expect((wa[0].payload as Record<string, unknown>).reason).toBe("connection_inactive");
  });

  it("treats a failing connection read as connected, so an alert is never silenced", async () => {
    vi.mocked(getPublicWhatsAppConnection).mockRejectedValue(new Error("boom"));
    vi.mocked(sendOwnerEmail).mockResolvedValue("ok" as never);
    await dispatchUrgentNotification({ businessId: BIZ, summary: "URGENT", kind: "urgent_alert" });
    expect(deliverWhatsApp).toHaveBeenCalled();
  });

  it("survives a connection read that rejects with a non-Error", async () => {
    vi.mocked(getPublicWhatsAppConnection).mockRejectedValue("nope" as never);
    vi.mocked(sendOwnerEmail).mockResolvedValue("ok" as never);
    await dispatchUrgentNotification({ businessId: BIZ, summary: "URGENT", kind: "urgent_alert" });
    expect(deliverWhatsApp).toHaveBeenCalled();
  });

  it("uses fallback dashboardUrl + empty RESEND_API_KEY when env vars unset", async () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.RESEND_API_KEY;
    vi.mocked(sendOwnerEmail).mockResolvedValue("ok" as never);
    vi.mocked(sendTelnyxSms).mockResolvedValue("ok" as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "URGENT",
      kind: "urgent_alert",
      payload: { extra: "ctx" }
    });
    // sendOwnerEmail invoked with empty apiKey (??"" branch)
    const call = vi.mocked(sendOwnerEmail).mock.calls[0];
    expect(call[0]).toBe("");
    const body = (call[3] as { text: string; html: string }).text;
    const html = (call[3] as { text: string; html: string }).html;
    expect(body).toContain("http://localhost:3000/dashboard");
    expect(html).toContain("http://localhost:3000/dashboard");
  });

  describe("whatsapp channel", () => {
    it("delivers through the central helper and records the via", async () => {
      vi.mocked(deliverWhatsApp).mockResolvedValue({
        ok: true,
        via: "template",
        messageId: "wamid-t"
      } as never);
      const result = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Lead needs a callback",
        kind: "urgent_alert"
      });
      const wa = result.results.find((r) => r.channel === "whatsapp");
      expect(wa?.status).toBe("sent");
      expect(deliverWhatsApp).toHaveBeenCalledWith({
        businessId: BIZ,
        to: "+15555550100",
        text: expect.stringContaining("Lead needs a callback"),
        audience: "owner",
        language: "en"
      });
    });

    it("stamps the wamid so a later failure receipt can correct this row", async () => {
      // `sent` here records Meta's ACCEPTANCE. The verdict arrives ~15s later
      // on a statuses[] webhook, and the wamid is the only handle it has on
      // this row. KYP Ads collected twenty rows marked sent that Meta had
      // dropped on billing error 131042, with nothing able to find them.
      vi.mocked(deliverWhatsApp).mockResolvedValue({
        ok: true,
        via: "template",
        messageId: "wamid.HBgLMTUxNDUxODgxOTIVAgAR"
      } as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Lead needs a callback",
        kind: "urgent_alert"
      });
      const wa = vi
        .mocked(insertNotification)
        .mock.calls.map((c) => c[0] as Record<string, unknown>)
        .find((r) => r.delivery_channel === "whatsapp");
      expect((wa?.payload as Record<string, unknown>).wamid).toBe(
        "wamid.HBgLMTUxNDUxODgxOTIVAgAR"
      );
    });

    it("omits the wamid rather than storing a null Meta never returned", async () => {
      // A null messageId would match every other null on a `payload->>wamid`
      // lookup, so the absent key is the safe shape.
      vi.mocked(deliverWhatsApp).mockResolvedValue({
        ok: true,
        via: "text",
        messageId: null
      } as never);
      await dispatchUrgentNotification({ businessId: BIZ, summary: "A", kind: "urgent_alert" });
      const wa = vi
        .mocked(insertNotification)
        .mock.calls.map((c) => c[0] as Record<string, unknown>)
        .find((r) => r.delivery_channel === "whatsapp");
      expect(wa?.payload as Record<string, unknown>).not.toHaveProperty("wamid");
    });

    it("honors the smsBody override for the whatsapp copy", async () => {
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Alert",
        kind: "urgent_alert",
        smsBody: "Custom short copy"
      });
      expect(vi.mocked(deliverWhatsApp).mock.calls[0][0].text).toBe("Custom short copy");
    });

    it("skips when the toggle is off, unsubscribed, or no phone resolves", async () => {
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        whatsapp_urgent: false
      } as never);
      let result = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "s",
        kind: "urgent_alert"
      });
      expect(result.results.find((r) => r.channel === "whatsapp")).toMatchObject({
        status: "skipped",
        reason: "whatsapp_urgent_disabled"
      });
      expect(deliverWhatsApp).not.toHaveBeenCalled();

      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        unsubscribed_at: "2026-07-01T00:00:00Z"
      } as never);
      result = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "s",
        kind: "urgent_alert"
      });
      expect(result.results.find((r) => r.channel === "whatsapp")).toMatchObject({
        status: "skipped",
        reason: "unsubscribed"
      });

      process.env.TELNYX_OWNER_PHONE = "";
      result = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "s",
        kind: "urgent_alert"
      });
      expect(result.results.find((r) => r.channel === "whatsapp")).toMatchObject({
        status: "skipped",
        reason: "no_phone"
      });
    });

    it("records NOTHING for a never-connected business, a skip row for an inactive connection", async () => {
      // Never-connected tenants used to accrue a skipped:not_connected row
      // on EVERY alert forever (Amy's Jul 31 2026 list); the channel is not
      // applicable, so no row at all.
      vi.mocked(sendOwnerEmail).mockResolvedValue("email_id" as never);
      vi.mocked(deliverWhatsApp).mockResolvedValue({
        ok: false,
        reason: "not_connected"
      } as never);
      let result = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "s",
        kind: "urgent_alert"
      });
      expect(result.results.find((r) => r.channel === "whatsapp")).toBeUndefined();
      const channels = vi
        .mocked(insertNotification)
        .mock.calls.map((c) => (c[0] as { delivery_channel: string }).delivery_channel);
      expect(channels).not.toContain("whatsapp");

      // An inactive/expired connection is signal the owner should see.
      vi.mocked(deliverWhatsApp).mockResolvedValue({
        ok: false,
        reason: "connection_inactive"
      } as never);
      result = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "s",
        kind: "urgent_alert"
      });
      expect(result.results.find((r) => r.channel === "whatsapp")).toMatchObject({
        status: "skipped",
        reason: "connection_inactive"
      });
    });

    it("records policy skips as skipped and hard failures as failed", async () => {
      vi.mocked(deliverWhatsApp).mockResolvedValue({
        ok: false,
        reason: "template_not_approved"
      } as never);
      let result = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "s",
        kind: "urgent_alert"
      });
      expect(result.results.find((r) => r.channel === "whatsapp")).toMatchObject({
        status: "skipped",
        reason: "template_not_approved"
      });

      vi.mocked(deliverWhatsApp).mockResolvedValue({
        ok: false,
        reason: "send_failed"
      } as never);
      result = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "s",
        kind: "urgent_alert"
      });
      expect(result.results.find((r) => r.channel === "whatsapp")).toMatchObject({
        status: "failed",
        reason: "send_failed"
      });

      vi.mocked(deliverWhatsApp).mockRejectedValue(new Error("helper exploded"));
      result = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "s",
        kind: "urgent_alert"
      });
      expect(result.results.find((r) => r.channel === "whatsapp")).toMatchObject({
        status: "failed",
        reason: "helper exploded"
      });

      vi.mocked(deliverWhatsApp).mockRejectedValue("plain string failure");
      result = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "s",
        kind: "urgent_alert"
      });
      expect(result.results.find((r) => r.channel === "whatsapp")).toMatchObject({
        status: "failed",
        reason: "send_failed"
      });
    });
  });

  describe("teams channel", () => {
    const teamsRows = () =>
      vi
        .mocked(insertNotification)
        .mock.calls.map((c) => c[0] as Record<string, unknown>)
        .filter((r) => r.delivery_channel === "teams");

    const connected = () =>
      vi.mocked(teamsAlertTargetState).mockResolvedValue({ connected: true, hasTarget: true });

    it("never-connected writes no rows and never delivers", async () => {
      await dispatchUrgentNotification({ businessId: BIZ, summary: "URGENT", kind: "urgent_alert" });
      expect(teamsRows()).toHaveLength(0);
      expect(deliverTeamsAlert).not.toHaveBeenCalled();
    });

    it("sends and records the conversation it reached", async () => {
      connected();
      vi.mocked(deliverTeamsAlert).mockResolvedValue({
        ok: true,
        conversationId: "19:abc@thread.tacv2",
        activityId: "act-1"
      });
      await dispatchUrgentNotification({ businessId: BIZ, summary: "URGENT", kind: "urgent_alert" });
      const row = teamsRows()[0];
      expect(row.status).toBe("sent");
      expect((row.payload as { recipient?: string }).recipient).toBe("19:abc@thread.tacv2");
    });

    it("carries the summary and the dashboard link into the card", async () => {
      connected();
      vi.mocked(deliverTeamsAlert).mockResolvedValue({
        ok: true,
        conversationId: "19:x",
        activityId: "1"
      });
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "New lead",
        smsBody: "Dana called",
        kind: "urgent_alert"
      });
      expect(deliverTeamsAlert).toHaveBeenCalledWith(
        expect.objectContaining({ summary: "New lead", details: "Dana called" })
      );
    });

    it.each([
      // The state peculiar to Teams: connected, but nobody has messaged the
      // bot, so there is no conversation to deliver into. An honest skip,
      // not a failure.
      ["no conversation captured", { ok: false, reason: "no_alert_target" }, "skipped", "no_alert_target"],
      [
        "a skip with detail",
        { ok: false, reason: "needs_reconnect", detail: "paused" },
        "skipped",
        "needs_reconnect:paused"
      ],
      ["a send failure", { ok: false, reason: "send_failed" }, "failed", "send_failed"]
    ])("records %s honestly", async (_label, delivered, status, reason) => {
      connected();
      vi.mocked(deliverTeamsAlert).mockResolvedValue(delivered as never);
      await dispatchUrgentNotification({ businessId: BIZ, summary: "URGENT", kind: "urgent_alert" });
      const row = teamsRows()[0];
      expect(row.status).toBe(status);
      expect((row.payload as { reason?: string }).reason).toBe(reason);
    });

    it("writes NOTHING when delivery raced a disconnect", async () => {
      connected();
      vi.mocked(deliverTeamsAlert).mockResolvedValue({ ok: false, reason: "not_connected" });
      await dispatchUrgentNotification({ businessId: BIZ, summary: "URGENT", kind: "urgent_alert" });
      expect(teamsRows()).toHaveLength(0);
    });

    it.each([
      ["a toggle-off", { teams_urgent: false }, "teams_urgent_disabled"],
      ["an unsubscribe", { unsubscribed_at: "2026-08-01T00:00:00Z" }, "unsubscribed"]
    ])("records %s as a skip without delivering", async (_label, prefs, reason) => {
      connected();
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        ...prefs
      } as never);
      await dispatchUrgentNotification({ businessId: BIZ, summary: "URGENT", kind: "urgent_alert" });
      expect((teamsRows()[0].payload as { reason?: string }).reason).toBe(reason);
      expect(deliverTeamsAlert).not.toHaveBeenCalled();
    });

    it.each([
      ["an Error", new Error("boom"), "boom"],
      ["a non-Error", "boom", "send_failed"]
    ])("records a thrown send that was %s", async (_label, thrown, reason) => {
      connected();
      vi.mocked(deliverTeamsAlert).mockRejectedValue(thrown);
      await dispatchUrgentNotification({ businessId: BIZ, summary: "URGENT", kind: "urgent_alert" });
      const row = teamsRows()[0];
      expect(row.status).toBe("failed");
      expect((row.payload as { reason?: string }).reason).toBe(reason);
    });
  });

  describe("google chat channel", () => {
    const googleChatRows = () =>
      vi
        .mocked(insertNotification)
        .mock.calls.map((c) => c[0] as Record<string, unknown>)
        .filter((r) => r.delivery_channel === "google_chat");

    const connected = () => vi.mocked(googleChatConnectedState).mockResolvedValue(true);

    it("never-connected writes no rows and never delivers", async () => {
      await dispatchUrgentNotification({ businessId: BIZ, summary: "URGENT", kind: "urgent_alert" });
      expect(googleChatRows()).toHaveLength(0);
      expect(deliverGoogleChatAlert).not.toHaveBeenCalled();
    });

    it("sends and records the space it reached", async () => {
      connected();
      vi.mocked(deliverGoogleChatAlert).mockResolvedValue({
        ok: true,
        space: "spaces/AAQA1234",
        messageName: "spaces/AAQA1234/messages/m1"
      });
      await dispatchUrgentNotification({ businessId: BIZ, summary: "URGENT", kind: "urgent_alert" });
      const row = googleChatRows()[0];
      expect(row.status).toBe("sent");
      expect((row.payload as { recipient?: string }).recipient).toBe("spaces/AAQA1234");
    });

    it("carries the summary and the dashboard link into the card", async () => {
      connected();
      vi.mocked(deliverGoogleChatAlert).mockResolvedValue({
        ok: true,
        space: "spaces/x",
        messageName: "m"
      });
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "New lead",
        smsBody: "Dana called",
        kind: "urgent_alert"
      });
      expect(deliverGoogleChatAlert).toHaveBeenCalledWith(
        expect.objectContaining({ summary: "New lead", details: "Dana called" })
      );
    });

    it.each([
      // OUR missing service account, not the tenant's connection. Recorded
      // rather than swallowed: an owner who connected a space and hears
      // nothing deserves a row that says why, even though the row is
      // really addressed to us.
      ["our credential missing", { ok: false, reason: "not_configured" }, "skipped", "not_configured"],
      [
        "a skip with detail",
        { ok: false, reason: "needs_reconnect", detail: "paused" },
        "skipped",
        "needs_reconnect:paused"
      ],
      ["a send failure", { ok: false, reason: "send_failed" }, "failed", "send_failed"]
    ])("records %s honestly", async (_label, delivered, status, reason) => {
      connected();
      vi.mocked(deliverGoogleChatAlert).mockResolvedValue(delivered as never);
      await dispatchUrgentNotification({ businessId: BIZ, summary: "URGENT", kind: "urgent_alert" });
      const row = googleChatRows()[0];
      expect(row.status).toBe(status);
      expect((row.payload as { reason?: string }).reason).toBe(reason);
    });

    it("writes NOTHING when delivery raced a disconnect", async () => {
      connected();
      vi.mocked(deliverGoogleChatAlert).mockResolvedValue({ ok: false, reason: "not_connected" });
      await dispatchUrgentNotification({ businessId: BIZ, summary: "URGENT", kind: "urgent_alert" });
      expect(googleChatRows()).toHaveLength(0);
    });

    it.each([
      ["a toggle-off", { google_chat_urgent: false }, "google_chat_urgent_disabled"],
      ["an unsubscribe", { unsubscribed_at: "2026-08-01T00:00:00Z" }, "unsubscribed"]
    ])("records %s as a skip without delivering", async (_label, prefs, reason) => {
      connected();
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        ...prefs
      } as never);
      await dispatchUrgentNotification({ businessId: BIZ, summary: "URGENT", kind: "urgent_alert" });
      expect((googleChatRows()[0].payload as { reason?: string }).reason).toBe(reason);
      expect(deliverGoogleChatAlert).not.toHaveBeenCalled();
    });

    it.each([
      ["an Error", new Error("boom"), "boom"],
      ["a non-Error", "boom", "send_failed"]
    ])("records a thrown send that was %s", async (_label, thrown, reason) => {
      connected();
      vi.mocked(deliverGoogleChatAlert).mockRejectedValue(thrown);
      await dispatchUrgentNotification({ businessId: BIZ, summary: "URGENT", kind: "urgent_alert" });
      const row = googleChatRows()[0];
      expect(row.status).toBe("failed");
      expect((row.payload as { reason?: string }).reason).toBe(reason);
    });

    it("is gated by the event category like every other transport", async () => {
      // A connected channel joins the gated set, so a suppressed category
      // leaves an honest skipped row here rather than silence.
      connected();
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        category_leads: false
      } as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "New lead captured",
        kind: "voice_capture"
      });
      expect(deliverGoogleChatAlert).not.toHaveBeenCalled();
      expect((googleChatRows()[0].payload as { reason?: string }).reason).toBe(
        "category_leads_disabled"
      );
    });

    it("is left OUT of the gated set when it was never connected", async () => {
      // The never-connected silence rule holds through the category gate
      // too: an unavailable channel has nothing to report about an alert it
      // was never going to carry.
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        category_leads: false
      } as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "New lead captured",
        kind: "voice_capture"
      });
      expect(googleChatRows()).toHaveLength(0);
    });
  });

  describe("telegram channel", () => {
    const telegramRows = () =>
      vi
        .mocked(insertNotification)
        .mock.calls.map((c) => c[0] as Record<string, unknown>)
        .filter((r) => r.delivery_channel === "telegram");

    const connected = () =>
      vi
        .mocked(telegramAlertTargetState)
        .mockResolvedValue({ connected: true, hasTarget: true });

    it("never-connected writes no rows and never delivers", async () => {
      // The rule every optional channel follows: a business that never
      // connected it records NOTHING, so an unused channel cannot look like
      // a broken one.
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect(telegramRows()).toHaveLength(0);
      expect(deliverTelegramAlert).not.toHaveBeenCalled();
    });

    it("sends and records the chat it reached", async () => {
      connected();
      vi.mocked(deliverTelegramAlert).mockResolvedValue({
        ok: true,
        chatId: "-100777",
        messageId: "9"
      });
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      const row = telegramRows()[0];
      expect(row.status).toBe("sent");
      expect((row.payload as { recipient?: string }).recipient).toBe("-100777");
    });

    it("carries the dashboard link and the summary through to the card", async () => {
      connected();
      vi.mocked(deliverTelegramAlert).mockResolvedValue({
        ok: true,
        chatId: "-1",
        messageId: "1"
      });
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "New lead",
        smsBody: "Dana called",
        kind: "urgent_alert"
      });
      expect(deliverTelegramAlert).toHaveBeenCalledWith(
        expect.objectContaining({ summary: "New lead", details: "Dana called" })
      );
    });

    it.each([
      ["a policy skip", { ok: false, reason: "no_alert_target" }, "skipped", "no_alert_target"],
      [
        "a skip with detail",
        { ok: false, reason: "needs_reconnect", detail: "wiped" },
        "skipped",
        "needs_reconnect:wiped"
      ],
      ["a send failure", { ok: false, reason: "send_failed" }, "failed", "send_failed"]
    ])("records %s honestly", async (_label, delivered, status, reason) => {
      connected();
      vi.mocked(deliverTelegramAlert).mockResolvedValue(delivered as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      const row = telegramRows()[0];
      expect(row.status).toBe(status);
      expect((row.payload as { reason?: string }).reason).toBe(reason);
    });

    it("writes NOTHING when delivery raced a disconnect", async () => {
      connected();
      vi.mocked(deliverTelegramAlert).mockResolvedValue({ ok: false, reason: "not_connected" });
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect(telegramRows()).toHaveLength(0);
    });

    it("records a skip when the owner turned the channel off", async () => {
      connected();
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        telegram_urgent: false
      } as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect((telegramRows()[0].payload as { reason?: string }).reason).toBe(
        "telegram_urgent_disabled"
      );
      expect(deliverTelegramAlert).not.toHaveBeenCalled();
    });

    it("records an unsubscribe as an unsubscribe, not as a toggle-off", async () => {
      // The two reasons look the same on the row unless this branch is
      // right, and only one of them is something the owner chose per
      // channel; the other silenced everything at once.
      connected();
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        unsubscribed_at: "2026-08-01T00:00:00Z"
      } as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect((telegramRows()[0].payload as { reason?: string }).reason).toBe("unsubscribed");
    });

    it("records a failure rather than losing a thrown send", async () => {
      connected();
      vi.mocked(deliverTelegramAlert).mockRejectedValue(new Error("boom"));
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      const row = telegramRows()[0];
      expect(row.status).toBe("failed");
      expect((row.payload as { reason?: string }).reason).toBe("boom");
    });

    it("stringifies a thrown non-Error", async () => {
      connected();
      vi.mocked(deliverTelegramAlert).mockRejectedValue("boom");
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect((telegramRows()[0].payload as { reason?: string }).reason).toBe("send_failed");
    });
  });

  describe("push channel", () => {
    const pushRows = () =>
      vi
        .mocked(insertNotification)
        .mock.calls.map((c) => c[0] as Record<string, unknown>)
        .filter((r) => r.delivery_channel === "push");

    const subscribed = () =>
      vi.mocked(pushTargetState).mockResolvedValue({ connected: true, deliverable: true });

    const dispatch = (over: Record<string, unknown> = {}) =>
      dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert",
        ...over
      } as Parameters<typeof dispatchUrgentNotification>[0]);

    it("never-subscribed writes no rows and never delivers", async () => {
      const result = await dispatch();
      expect(pushRows()).toHaveLength(0);
      expect(deliverPush).not.toHaveBeenCalled();
      expect(result.results.some((r) => r.channel === "push")).toBe(false);
    });

    it("records sent with the device count", async () => {
      subscribed();
      vi.mocked(deliverPush).mockResolvedValue({ ok: true, sent: 2, revoked: 1 });
      await dispatch({ ctaPath: "/dashboard/calls/abc" });

      const rows = pushRows();
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe("sent");
      const payload = rows[0].payload as Record<string, unknown>;
      expect(payload.recipient).toBe("2 device(s)");
      expect(payload.devices_sent).toBe(2);
      expect(payload.devices_revoked).toBe(1);
    });

    it("sends an app-relative tap target, not the absolute dashboard url", async () => {
      // buildPushPayload rejects anything that is not app-relative and would
      // silently rewrite an absolute URL to /dashboard, losing the deep link.
      subscribed();
      vi.mocked(deliverPush).mockResolvedValue({ ok: true, sent: 1, revoked: 0 });
      await dispatch({ ctaPath: "/dashboard/calls/abc" });
      expect(deliverPush).toHaveBeenCalledWith(
        expect.objectContaining({ url: "/dashboard/calls/abc" })
      );
    });

    /**
     * The receipt depends on this and nothing else will notice if it drifts:
     * the service worker posts this id back, and a mismatch means every tap
     * records against a row that does not exist while the channel still looks
     * healthy.
     */
    it("hands the push the SAME id as the row it writes", async () => {
      subscribed();
      vi.mocked(deliverPush).mockResolvedValue({ ok: true, sent: 1, revoked: 0 });
      await dispatch();

      const sentId = vi.mocked(deliverPush).mock.calls[0][0].notificationId;
      expect(sentId).toBeTruthy();
      expect(pushRows()[0].id).toBe(sentId);
    });

    it("skips with an owner-readable reason when the toggle is off", async () => {
      subscribed();
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        push_urgent: false
      } as never);
      await dispatch();
      const rows = pushRows();
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe("skipped");
      expect((rows[0].payload as Record<string, unknown>).reason).toBe("push_urgent_disabled");
      expect(deliverPush).not.toHaveBeenCalled();
    });

    it("skips when the owner unsubscribed from everything", async () => {
      subscribed();
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        unsubscribed_at: "2026-08-01T00:00:00Z"
      } as never);
      await dispatch();
      expect((pushRows()[0].payload as Record<string, unknown>).reason).toBe("unsubscribed");
    });

    it("writes no row when delivery races an unsubscribe", async () => {
      subscribed();
      vi.mocked(deliverPush).mockResolvedValue({ ok: false, reason: "not_connected" });
      await dispatch();
      expect(pushRows()).toHaveLength(0);
    });

    /**
     * Every device gone is a SKIP, not a failure. The owner uninstalled or
     * cleared their browser, which is a decision; raising
     * alert_delivery_failed for that would page us for every cleared browser.
     * The chronic case is the channel-liveness sweep's job.
     */
    it.each([
      ["all_expired", "push_all_expired:2 expired", "2 expired"],
      ["vapid_unconfigured", "push_vapid_unconfigured", undefined],
      ["tier_blocked", "push_tier_blocked", undefined]
    ])("records %s as a skip", async (reason, expected, detail) => {
      subscribed();
      vi.mocked(deliverPush).mockResolvedValue({
        ok: false,
        reason: reason as "all_expired",
        ...(detail ? { detail } : {})
      });
      await dispatch();
      const rows = pushRows();
      expect(rows[0].status).toBe("skipped");
      expect((rows[0].payload as Record<string, unknown>).reason).toBe(expected);
    });

    it("records a transport failure as failed, so reportFailedChannels sees it", async () => {
      subscribed();
      vi.mocked(deliverPush).mockResolvedValue({
        ok: false,
        reason: "send_failed",
        detail: "http_500"
      });
      await dispatch();
      const rows = pushRows();
      expect(rows[0].status).toBe("failed");
      expect((rows[0].payload as Record<string, unknown>).reason).toBe(
        "push_send_failed:http_500"
      );
    });

    it("records a detail-less transport failure as failed", async () => {
      subscribed();
      vi.mocked(deliverPush).mockResolvedValue({ ok: false, reason: "send_failed" });
      await dispatch();
      expect((pushRows()[0].payload as Record<string, unknown>).reason).toBe("push_send_failed");
    });

    it("records a thrown delivery as failed without losing the other channels", async () => {
      subscribed();
      vi.mocked(deliverPush).mockRejectedValue(new Error("socket hang up"));
      const result = await dispatch();
      const rows = pushRows();
      expect(rows[0].status).toBe("failed");
      expect((rows[0].payload as Record<string, unknown>).reason).toBe("socket hang up");
      expect(result.results.some((r) => r.channel === "dashboard")).toBe(true);
    });

    it("records a thrown non-Error as failed", async () => {
      subscribed();
      vi.mocked(deliverPush).mockRejectedValue("exploded");
      await dispatch();
      expect((pushRows()[0].payload as Record<string, unknown>).reason).toBe("send_failed");
    });

    /**
     * The deliberate divergence from the WhatsApp leg. WhatsApp sits out an
     * unowned-lead broadcast because it is single-recipient; deliverPush fans
     * out to the whole business, so sitting out would trade noise for silence.
     * This test is the only thing stopping a future reader from "fixing" the
     * asymmetry to match WhatsApp.
     */
    it("still fires on an unowned-lead team broadcast", async () => {
      subscribed();
      vi.mocked(deliverPush).mockResolvedValue({ ok: true, sent: 3, revoked: 0 });
      vi.mocked(resolveContactOwnerTarget).mockResolvedValue({
        target: "team_broadcast",
        team: [
          { phone: "+15550000001", name: "A", employeeId: null },
          { phone: "+15550000002", name: "B", employeeId: null }
        ],
        email: null,
        emailTarget: "owner"
      } as never);

      await dispatch({ contactE164: "+15551234567" });
      expect(deliverPush).toHaveBeenCalled();
      expect(pushRows()[0].status).toBe("sent");
    });

    /**
     * Both suppression paths carry their own hardcoded channel list, so push
     * has to be added to each by hand. If it is missed, a flood-suppressed or
     * category-gated dispatch writes rows for five channels and silently
     * omits the sixth, and the notifications page shows an owner an
     * incomplete account of what happened.
     */
    it("writes a push skip row when the whole dispatch is category-gated", async () => {
      subscribed();
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        category_leads: false
      } as never);

      await dispatch({ summary: "New lead captured", kind: "voice_capture" });
      const rows = pushRows();
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe("skipped");
      expect((rows[0].payload as Record<string, unknown>).reason).toBe(
        "category_leads_disabled"
      );
      expect(deliverPush).not.toHaveBeenCalled();
    });

    it("writes no push skip row for a category-gated dispatch when nobody subscribed", async () => {
      // The never-connected rule wins over the suppression list: a business
      // with no devices must not accumulate skip rows for a channel that does
      // not apply to it.
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        category_leads: false
      } as never);
      await dispatch({ summary: "New lead captured", kind: "voice_capture" });
      expect(pushRows()).toHaveLength(0);
    });

    /**
     * Most callers pass no ctaPath (5 of 12 do), and those pushes used to land
     * on the generic dashboard, leaving the owner to go find whatever the
     * alert was about. notificationLink already answers that for every kind,
     * and is what the dashboard's own notification row uses, so a push and its
     * row now agree about where the alert happened.
     */
    it("deep-links by kind when the caller passes no ctaPath", async () => {
      subscribed();
      vi.mocked(deliverPush).mockResolvedValue({ ok: true, sent: 1, revoked: 0 });
      await dispatch({ kind: "voice_capture", summary: "Missed call" });
      expect(deliverPush).toHaveBeenCalledWith(
        expect.objectContaining({ url: "/dashboard/calls" })
      );
    });

    it("prefers an explicit ctaPath over the derived link", async () => {
      subscribed();
      vi.mocked(deliverPush).mockResolvedValue({ ok: true, sent: 1, revoked: 0 });
      await dispatch({ kind: "voice_capture", ctaPath: "/dashboard/aiflows?edit=7" });
      expect(deliverPush).toHaveBeenCalledWith(
        expect.objectContaining({ url: "/dashboard/aiflows?edit=7" })
      );
    });

    it("falls back to the activity feed for a kind nobody has mapped", async () => {
      subscribed();
      vi.mocked(deliverPush).mockResolvedValue({ ok: true, sent: 1, revoked: 0 });
      await dispatch({ kind: "some_kind_invented_later" });
      expect(deliverPush).toHaveBeenCalledWith(
        expect.objectContaining({ url: "/dashboard/activity" })
      );
    });

    describe("push instead of text", () => {
      const smsRows = () =>
        vi
          .mocked(insertNotification)
          .mock.calls.map((c) => c[0] as Record<string, unknown>)
          .filter((r) => r.delivery_channel === "sms");

      const preferPush = () =>
        vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
          ...PREFS_ON,
          push_replaces_sms: true
        } as never);

      it("skips the text and says why", async () => {
        subscribed();
        preferPush();
        vi.mocked(deliverPush).mockResolvedValue({ ok: true, sent: 1, revoked: 0 });
        await dispatch();

        expect(sendTelnyxSms).not.toHaveBeenCalled();
        expect(smsRows()[0].status).toBe("skipped");
        expect((smsRows()[0].payload as Record<string, unknown>).reason).toBe("push_preferred");
        // The push still goes, so the owner is not left with nothing.
        expect(pushRows()[0].status).toBe("sent");
      });

      /**
       * THE ONE THAT MATTERS. pushConnected fails toward TRUE so a read blip
       * degrades to a noisy honest skip; pushDeliverable fails toward FALSE
       * because it gates suppressing the TEXT. Gating on the wrong one would
       * silence the owner's phone entirely on a hiccup, which is the WhatsApp
       * bug (Bugbot f574b3a4) one channel over.
       */
      it("still texts when push is applicable but not provably deliverable", async () => {
        vi.mocked(pushTargetState).mockResolvedValue({ connected: true, deliverable: false });
        preferPush();
        await dispatch();
        expect(sendTelnyxSms).toHaveBeenCalled();
        expect(smsRows().some((r) => r.status === "skipped")).toBe(false);
      });

      it("still texts when the push toggle itself is off", async () => {
        subscribed();
        vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
          ...PREFS_ON,
          push_replaces_sms: true,
          push_urgent: false
        } as never);
        await dispatch();
        expect(sendTelnyxSms).toHaveBeenCalled();
      });

      /**
       * Push fans out only to devices that installed the app; a team
       * broadcast text reaches every tagged roster phone. Substituting would
       * silence exactly the teammates who never opted in.
       */
      it("never substitutes on an unowned-lead team broadcast", async () => {
        subscribed();
        preferPush();
        vi.mocked(deliverPush).mockResolvedValue({ ok: true, sent: 1, revoked: 0 });
        vi.mocked(resolveContactOwnerTarget).mockResolvedValue({
          target: "team_broadcast",
          team: [{ phone: "+15550000001", name: "A", employeeId: null }],
          email: null,
          emailTarget: "owner"
        } as never);

        await dispatch({ contactE164: "+15551234567" });
        expect(sendTelnyxSms).toHaveBeenCalled();
      });

      it("never substitutes on an alert redirected to one teammate", async () => {
        // Push cannot be aimed at the person the text was rerouted to.
        subscribed();
        preferPush();
        vi.mocked(deliverPush).mockResolvedValue({ ok: true, sent: 1, revoked: 0 });
        vi.mocked(resolveContactOwnerTarget).mockResolvedValue({
          target: "contact_owner",
          team: [],
          phone: "+15559998888",
          email: null,
          emailTarget: "owner"
        } as never);

        await dispatch({ contactE164: "+15551234567" });
        expect(sendTelnyxSms).toHaveBeenCalled();
      });

      it("texts as usual when the preference is off", async () => {
        subscribed();
        vi.mocked(deliverPush).mockResolvedValue({ ok: true, sent: 1, revoked: 0 });
        await dispatch();
        expect(sendTelnyxSms).toHaveBeenCalled();
      });
    });

    it("goes content-free under HIPAA mode, and drops the deep link", async () => {
      // A banner sits on a lock screen, at least as exposed as an SMS
      // preview, and a ctaPath like /dashboard/customers/%2B1555... is itself
      // an identifier.
      subscribed();
      vi.mocked(deliverPush).mockResolvedValue({ ok: true, sent: 1, revoked: 0 });
      vi.mocked(getBusiness).mockResolvedValue({ ...BUSINESS, hipaa_mode: true } as never);

      await dispatch({
        summary: "Jane Doe scheduled a follow-up",
        ctaPath: "/dashboard/customers/%2B15551234567"
      });

      const arg = vi.mocked(deliverPush).mock.calls[0][0];
      expect(arg.body).not.toContain("Jane Doe");
      expect(arg.url).toBe("/dashboard");
    });
  });

  describe("slack channel", () => {
    const slackRows = () =>
      vi
        .mocked(insertNotification)
        .mock.calls.map((c) => c[0] as Record<string, unknown>)
        .filter((r) => r.delivery_channel === "slack");

    const connected = () =>
      vi.mocked(slackAlertTargetState).mockResolvedValue({
        connected: true,
        deliverable: true,
        alertChannelName: "leads"
      });

    it("never-connected writes no rows and never delivers", async () => {
      const result = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect(slackRows()).toHaveLength(0);
      expect(deliverSlackAlert).not.toHaveBeenCalled();
      expect(result.results.some((r) => r.channel === "slack")).toBe(false);
    });

    it("posts the alert card and records sent with the channel name", async () => {
      connected();
      vi.mocked(deliverSlackAlert).mockResolvedValue({
        ok: true,
        channelId: "C-1",
        channelName: "leads",
        ts: "1.2"
      });
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert",
        ctaPath: "/dashboard/calls/abc"
      });
      const rows = slackRows();
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe("sent");
      expect((rows[0].payload as Record<string, unknown>).recipient).toBe("#leads");
      expect(deliverSlackAlert).toHaveBeenCalledWith(
        expect.objectContaining({
          businessId: BIZ,
          text: expect.stringContaining("https://app.example.com/dashboard/calls/abc"),
          blocks: expect.any(Array)
        })
      );
    });

    it("records honest skips for toggle-off and unsubscribe without delivering", async () => {
      connected();
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        slack_urgent: false
      } as never);
      await dispatchUrgentNotification({ businessId: BIZ, summary: "A", kind: "urgent_alert" });
      expect(slackRows()[0]).toMatchObject({ status: "skipped" });
      expect(
        (slackRows()[0].payload as Record<string, unknown>).reason
      ).toBe("slack_urgent_disabled");
      expect(deliverSlackAlert).not.toHaveBeenCalled();

      vi.clearAllMocks();
      vi.mocked(getBusiness).mockResolvedValue(BUSINESS as never);
      connected();
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        unsubscribed_at: "2026-08-01T00:00:00Z"
      } as never);
      await dispatchUrgentNotification({ businessId: BIZ, summary: "A", kind: "urgent_alert" });
      expect((slackRows()[0].payload as Record<string, unknown>).reason).toBe("unsubscribed");
    });

    it("maps structured refusals to skips and transport failures to failed", async () => {
      connected();
      vi.mocked(deliverSlackAlert).mockResolvedValue({
        ok: false,
        reason: "no_alert_channel"
      });
      await dispatchUrgentNotification({ businessId: BIZ, summary: "A", kind: "urgent_alert" });
      expect(slackRows()[0]).toMatchObject({ status: "skipped" });
      expect((slackRows()[0].payload as Record<string, unknown>).reason).toBe(
        "no_alert_channel"
      );

      vi.clearAllMocks();
      vi.mocked(getBusiness).mockResolvedValue(BUSINESS as never);
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue(PREFS_ON as never);
      connected();
      vi.mocked(deliverSlackAlert).mockResolvedValue({
        ok: false,
        reason: "send_failed",
        detail: "not_in_channel"
      });
      await dispatchUrgentNotification({ businessId: BIZ, summary: "A", kind: "urgent_alert" });
      expect(slackRows()[0]).toMatchObject({ status: "failed" });
      expect((slackRows()[0].payload as Record<string, unknown>).reason).toBe(
        "send_failed:not_in_channel"
      );

      vi.clearAllMocks();
      vi.mocked(getBusiness).mockResolvedValue(BUSINESS as never);
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue(PREFS_ON as never);
      connected();
      vi.mocked(deliverSlackAlert).mockRejectedValue(new Error("socket hang up"));
      await dispatchUrgentNotification({ businessId: BIZ, summary: "A", kind: "urgent_alert" });
      expect(slackRows()[0]).toMatchObject({ status: "failed" });
    });

    it("falls back to the channel id when Slack returns no name, and stringifies non-Error throws", async () => {
      connected();
      vi.mocked(deliverSlackAlert).mockResolvedValue({
        ok: true,
        channelId: "C-1",
        channelName: null,
        ts: "1.2"
      });
      await dispatchUrgentNotification({ businessId: BIZ, summary: "A", kind: "urgent_alert" });
      expect((slackRows()[0].payload as Record<string, unknown>).recipient).toBe("C-1");

      vi.clearAllMocks();
      vi.mocked(getBusiness).mockResolvedValue(BUSINESS as never);
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue(PREFS_ON as never);
      connected();
      vi.mocked(deliverSlackAlert).mockRejectedValue("plain string error");
      await dispatchUrgentNotification({ businessId: BIZ, summary: "A", kind: "urgent_alert" });
      expect(slackRows()[0]).toMatchObject({ status: "failed" });
      expect((slackRows()[0].payload as Record<string, unknown>).reason).toBe("send_failed");
    });

    it("stays silent when delivery races a disconnect", async () => {
      connected();
      vi.mocked(deliverSlackAlert).mockResolvedValue({ ok: false, reason: "not_connected" });
    // Default: Telegram NOT connected either, same reason as Slack above.
    // A never-connected channel records NOTHING, so the existing fan-out
    // counts keep meaning what they meant.
    vi.mocked(telegramAlertTargetState).mockResolvedValue({
      connected: false,
      hasTarget: false
    });
    vi.mocked(deliverTelegramAlert).mockResolvedValue({ ok: false, reason: "not_connected" });
      const result = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "A",
        kind: "urgent_alert"
      });
      expect(slackRows()).toHaveLength(0);
      expect(result.results.some((r) => r.channel === "slack")).toBe(false);
    });

    it("joins the category-off and cooldown skip fan-outs when connected", async () => {
      connected();
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        category_leads: false
      } as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "New lead captured",
        kind: "voice_capture"
      });
      expect(slackRows()[0]).toMatchObject({ status: "skipped" });
      expect((slackRows()[0].payload as Record<string, unknown>).reason).toBe(
        "category_leads_disabled"
      );

      vi.clearAllMocks();
      vi.mocked(getBusiness).mockResolvedValue(BUSINESS as never);
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue(PREFS_ON as never);
      connected();
      vi.mocked(listRecentAlertsAbout).mockResolvedValue({
        events: URGENT_ALERT_COOLDOWN_MAX,
        summaries: []
      } as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "A",
        kind: "urgent_alert",
        contactE164: LEAD_PHONE
      });
      expect(slackRows()[0]).toMatchObject({ status: "skipped" });
      expect((slackRows()[0].payload as Record<string, unknown>).reason).toBe(
        "contact_alert_cooldown"
      );
    });
  });

  describe("contact-owner routing", () => {
    /**
     * The bug: a Clever lead that Dave Lane had claimed texted asking for a
     * callback, and all four notification rows went to the business owner.
     */
    const rowsFor = (channel: string) =>
      vi.mocked(insertNotification).mock.calls
        .map((c) => c[0] as Record<string, unknown>)
        .filter((r) => r.delivery_channel === channel);

    it("sends the page to the owning employee, not the business owner", async () => {
      resolveContactOwnerTarget.mockResolvedValue(TO_DAVE);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Donna Robinson",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(vi.mocked(sendTelnyxSms).mock.calls[0][1]).toBe(DAVE_PHONE);
      expect(vi.mocked(deliverWhatsApp).mock.calls[0][0]).toMatchObject({
        to: DAVE_PHONE
      });
    });

    it("stamps why each row went where it went", async () => {
      resolveContactOwnerTarget.mockResolvedValue(TO_DAVE);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Donna Robinson",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      for (const row of vi.mocked(insertNotification).mock.calls.map((c) => c[0])) {
        expect((row as { payload: Record<string, unknown> }).payload).toMatchObject({
          routed_to: "contact_owner",
          routed_member_id: "m1",
          routed_member_name: "Dave Lane",
          matched_by: "phone",
          routing_reason: "employee_no_email"
        });
      }
    });

    it("keeps the email with the business owner when the roster row has none", async () => {
      // Every one of Amy's employees has a null email. Skipping the email
      // instead would leave the redirected alert with one delivery path.
      resolveContactOwnerTarget.mockResolvedValue(TO_DAVE);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Donna Robinson",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(vi.mocked(sendOwnerEmail).mock.calls[0][1]).toBe("redacted16@example.com");
      expect(rowsFor("email")[0]).toMatchObject({ status: "sent" });
    });

    it("redirects the email too when the roster row has an address", async () => {
      resolveContactOwnerTarget.mockResolvedValue({
        ...TO_DAVE,
        emailTarget: "contact_owner",
        email: "dave@example.com",
        reason: null
      });
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Donna Robinson",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(vi.mocked(sendOwnerEmail).mock.calls[0][1]).toBe("dave@example.com");
    });

    it("logs the redirected send against the employee's number", async () => {
      resolveContactOwnerTarget.mockResolvedValue(TO_DAVE);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Donna Robinson",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      // Still source "owner_alert": a new source value would need a
      // CHECK-constraint migration for no behavioural gain.
      expect(outboundLogInsert).toHaveBeenCalledWith(
        expect.objectContaining({ to_e164: DAVE_PHONE, source: "owner_alert" })
      );
    });

    /**
     * Solo-owner verdict (the rung after #1500): a one-person owner-only
     * roster resolves as contact_owner with reason solo_owner. This suite
     * pins that the dispatcher then treats it as a plain redirect: one
     * recipient, no claim framing, no claimable-alert row.
     */
    describe("solo-owner verdict", () => {
      const TO_SOLO_OWNER = {
        target: "contact_owner",
        emailTarget: "business_owner",
        memberId: "m-brian",
        memberName: "Brian",
        phone: "+16026866672",
        email: null,
        matchedBy: "phone",
        reason: "solo_owner",
        team: []
      };

      it("pages exactly the owner, with no Reply-1 claim invite", async () => {
        resolveContactOwnerTarget.mockResolvedValue(TO_SOLO_OWNER);
        await dispatchUrgentNotification({
          businessId: BIZ,
          summary: "Follow up with Donna Robinson",
          kind: "sms_team_notify",
          contactE164: LEAD_PHONE,
          leadTag: "seller"
        });
        const smsCalls = vi.mocked(sendTelnyxSms).mock.calls;
        expect(smsCalls.map((c) => c[1])).toEqual(["+16026866672"]);
        expect(smsCalls[0][2]).not.toContain("Reply 1 to claim");
      });

      it("records NO claimable unowned-lead alert row", async () => {
        resolveContactOwnerTarget.mockResolvedValue(TO_SOLO_OWNER);
        await dispatchUrgentNotification({
          businessId: BIZ,
          summary: "Follow up with Donna Robinson",
          kind: "sms_team_notify",
          contactE164: LEAD_PHONE
        });
        expect(alertInsert).not.toHaveBeenCalled();
      });

      it("stamps routing_reason solo_owner on every row", async () => {
        resolveContactOwnerTarget.mockResolvedValue(TO_SOLO_OWNER);
        await dispatchUrgentNotification({
          businessId: BIZ,
          summary: "Follow up with Donna Robinson",
          kind: "sms_team_notify",
          contactE164: LEAD_PHONE
        });
        for (const row of vi.mocked(insertNotification).mock.calls.map((c) => c[0])) {
          expect((row as { payload: Record<string, unknown> }).payload).toMatchObject({
            routed_to: "contact_owner",
            routed_member_id: "m-brian",
            routed_member_name: "Brian",
            routing_reason: "solo_owner"
          });
        }
      });
    });

    /**
     * Amy's rule, 2026-08-15: an unowned lead asking for a human goes to
     * every teammate covering that lead type BEFORE the business owner. The
     * lead that forced it waited two days while both alerts went to Amy.
     */
    it("texts every teammate on an unowned-lead broadcast", async () => {
      resolveContactOwnerTarget.mockResolvedValue(TO_TEAM);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Richard",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE,
        leadTag: "seller"
      });
      expect(vi.mocked(sendTelnyxSms).mock.calls.map((c) => c[1])).toEqual([
        DAVE_PHONE,
        GABBY_PHONE
      ]);
      // One sent row per teammate, each naming its own recipient.
      expect(rowsFor("sms").map((r) => (r.payload as { recipient: string }).recipient)).toEqual([
        DAVE_PHONE,
        GABBY_PHONE
      ]);
    });

    it("passes the lead type through to the resolver", async () => {
      resolveContactOwnerTarget.mockResolvedValue(TO_TEAM);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Richard",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE,
        leadTag: "seller"
      });
      expect(resolveContactOwnerTarget.mock.calls[0][3]).toBe("seller");
    });

    it("keeps the broadcast email with the business owner", async () => {
      resolveContactOwnerTarget.mockResolvedValue(TO_TEAM);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Richard",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(vi.mocked(sendOwnerEmail).mock.calls[0][1]).toBe("redacted16@example.com");
    });

    it("one teammate's failed send does not suppress the rest of the team", async () => {
      resolveContactOwnerTarget.mockResolvedValue(TO_TEAM);
      vi.mocked(sendTelnyxSms).mockRejectedValueOnce(new Error("carrier down"));
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Richard",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(vi.mocked(sendTelnyxSms).mock.calls.map((c) => c[1])).toEqual([
        DAVE_PHONE,
        GABBY_PHONE
      ]);
      expect(rowsFor("sms").map((r) => r.status)).toEqual(["failed", "sent"]);
    });

    it("never lets WhatsApp stand in for a whole-team broadcast", async () => {
      // The reroute preference belongs to the OWNER's number, and this leg is
      // single recipient: delivering it would reach an arbitrary one of the
      // teammates instead of all of them.
      vi.mocked(getPublicWhatsAppConnection).mockResolvedValue({ is_active: true } as never);
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        whatsapp_urgent: true,
        whatsapp_replaces_sms: true
      } as never);
      resolveContactOwnerTarget.mockResolvedValue(TO_TEAM);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Richard",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(vi.mocked(sendTelnyxSms).mock.calls.map((c) => c[1])).toEqual([
        DAVE_PHONE,
        GABBY_PHONE
      ]);
      expect(vi.mocked(deliverWhatsApp)).not.toHaveBeenCalled();
      // No whatsapp row either: a broadcast is not a WhatsApp-shaped event.
      expect(rowsFor("whatsapp")).toEqual([]);
    });

    it("records the broadcast so a teammate can claim it by texting 1", async () => {
      // Teammates reply "1" to team texts out of habit. Without this record
      // that digit resolves against some unrelated older offer, which is
      // exactly how the lead that prompted all of this stayed unowned.
      resolveContactOwnerTarget.mockResolvedValue(TO_TEAM);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Richard",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE,
        leadLabel: "Richard"
      });
      expect(alertInsert).toHaveBeenCalledTimes(1);
      const row = alertInsert.mock.calls[0][0] as Record<string, unknown>;
      expect(row.lead_e164).toBe(LEAD_PHONE);
      expect(row.lead_label).toBe("Richard");
      expect(row.recipients).toEqual([DAVE_PHONE, GABBY_PHONE]);
    });

    it("invites a reply ONLY when a row exists for the digit to attach to", async () => {
      // Bugbot, PR #1404: the affordance used to be appended by the caller,
      // which cannot know how routing resolves. On an owner-addressed alert
      // that invitation sends the "1" to an unrelated live offer, which is
      // the exact failure claimable alerts exist to remove.
      resolveContactOwnerTarget.mockResolvedValue(TO_TEAM);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Richard",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE,
        smsBody: "[Coworker] Follow up with Richard"
      });
      expect(vi.mocked(sendTelnyxSms).mock.calls[0][2]).toContain("Reply 1 to claim");

      vi.mocked(sendTelnyxSms).mockClear();
      resolveContactOwnerTarget.mockResolvedValue(TO_BUSINESS_OWNER);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Richard",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE,
        smsBody: "[Coworker] Follow up with Richard"
      });
      expect(vi.mocked(sendTelnyxSms).mock.calls[0][2]).not.toContain("Reply 1 to claim");
    });

    it("records NOTHING for an owner-addressed alert", async () => {
      // An alert that reached one person has nobody to race for it.
      resolveContactOwnerTarget.mockResolvedValue(TO_BUSINESS_OWNER);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Richard",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(alertInsert).not.toHaveBeenCalled();
    });

    it("never invites a claim on an opt-out alert, even broadcast to the team", async () => {
      // Fred Wentink, Nov 18 2026: the opt-out alert about an unowned
      // contact broadcast to the whole team ending "Reply 1 to claim". A
      // teammate replying "1" would have claimed a contact who just asked
      // not to be contacted. The broadcast still goes out, it just carries
      // no claim invite and records no claimable-alert row.
      resolveContactOwnerTarget.mockResolvedValue(TO_TEAM);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Fred Wentink asked not to be contacted",
        kind: "do_not_contact",
        contactE164: LEAD_PHONE,
        smsBody: "Fred Wentink asked not to be contacted"
      });
      expect(vi.mocked(sendTelnyxSms).mock.calls.map((c) => c[1])).toEqual([
        DAVE_PHONE,
        GABBY_PHONE
      ]);
      for (const call of vi.mocked(sendTelnyxSms).mock.calls) {
        expect(call[2]).not.toContain("Reply 1 to claim");
      }
      expect(alertInsert).not.toHaveBeenCalled();
    });

    it("never invites a claim on a bounced-email alert, even broadcast to the team", async () => {
      // Same hole as the opt-out alert: a bounced email about an unowned
      // contact broadcasts to the team, and a "1" on it would claim that
      // contact. Only the team-notify kinds are claimable.
      resolveContactOwnerTarget.mockResolvedValue(TO_TEAM);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Email to Richard bounced",
        kind: "contact_email_bounce",
        contactE164: LEAD_PHONE,
        smsBody: "Email to Richard bounced"
      });
      for (const call of vi.mocked(sendTelnyxSms).mock.calls) {
        expect(call[2]).not.toContain("Reply 1 to claim");
      }
      expect(alertInsert).not.toHaveBeenCalled();
    });

    it("still delivers the broadcast when the claim record cannot be written", async () => {
      // The texts already went out; losing claim-by-reply is strictly better
      // than failing the alert.
      resolveContactOwnerTarget.mockResolvedValue(TO_TEAM);
      alertInsert.mockImplementation(() => {
        throw new Error("table gone");
      });
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Richard",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(vi.mocked(sendTelnyxSms).mock.calls.map((c) => c[1])).toEqual([
        DAVE_PHONE,
        GABBY_PHONE
      ]);

    });

    it.each([
      ["an Error", new Error("db gone")],
      ["a non-Error throw", "string failure"]
    ])("still delivers when the service client dies mid-dispatch (%s)", async (_label, thrown) => {
      // recordUnownedLeadAlert swallows its own failures, so the only way to
      // reach the dispatcher's guard is the client itself dying. It is built
      // three times before the recording (routing, then one outbound-log row
      // per recipient), so this fails the fourth build and leaves the two
      // texts that already went out untouched.
      resolveContactOwnerTarget.mockResolvedValue(TO_TEAM);
      const healthy = {
        from: vi.fn((table: string) =>
          table === "unowned_lead_alerts"
            ? { insert: alertInsert }
            : { insert: outboundLogInsert }
        )
      } as never;
      let builds = 0;
      vi.mocked(createSupabaseServiceClient).mockImplementation(async () => {
        builds += 1;
        if (builds > 3) throw thrown;
        return healthy;
      });
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Richard",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(vi.mocked(sendTelnyxSms).mock.calls.map((c) => c[1])).toEqual([
        DAVE_PHONE,
        GABBY_PHONE
      ]);
    });

    it("falls back to the business owner for an unowned contact", async () => {
      resolveContactOwnerTarget.mockResolvedValue(TO_BUSINESS_OWNER);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with a stranger",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(vi.mocked(sendTelnyxSms).mock.calls[0][1]).toBe("+15555550100");
      expect(vi.mocked(sendOwnerEmail).mock.calls[0][1]).toBe("redacted16@example.com");
    });

    it("still delivers to the business owner when the lookup blows up", async () => {
      // The service client can fail to construct; an alert must never be lost
      // because we could not work out who to redirect it to.
      vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce(new Error("no env"));
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Donna Robinson",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(vi.mocked(sendTelnyxSms).mock.calls[0][1]).toBe("+15555550100");
      expect(vi.mocked(sendOwnerEmail).mock.calls[0][1]).toBe("redacted16@example.com");

      // ...and again when the failure is not an Error instance.
      vi.mocked(sendTelnyxSms).mockClear();
      vi.mocked(createSupabaseServiceClient).mockRejectedValueOnce("string failure");
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Donna Robinson",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(vi.mocked(sendTelnyxSms).mock.calls[0][1]).toBe("+15555550100");
    });

    it("never consults the resolver when no contact is supplied", async () => {
      // The regression pin for every business-level caller: billing, plan and
      // system-health alerts must stay owner-addressed and unstamped.
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "SMS cap reached",
        kind: "sms_cap_reached"
      });
      expect(resolveContactOwnerTarget).not.toHaveBeenCalled();
      expect(vi.mocked(sendTelnyxSms).mock.calls[0][1]).toBe("+15555550100");
      const payload = (vi.mocked(insertNotification).mock.calls[0][0] as {
        payload: Record<string, unknown>;
      }).payload;
      expect(payload).not.toHaveProperty("routed_to");
    });
  });

  describe("per-contact flood cooldown", () => {
    /**
     * The incident (Amy Laidlaw, 2026-08-07): a bot-vs-bot SMS loop fired
     * notify_team once per lap, seventeen alerts about the same contact in
     * ten minutes, each by SMS and email. The cooldown caps alert EVENTS
     * about one contact per window.
     */
    it("mutes the PUSH channels once the backstop cap is reached, never the dashboard", async () => {
      resolveContactOwnerTarget.mockResolvedValue(TO_DAVE);
      vi.mocked(listRecentAlertsAbout).mockResolvedValueOnce({
        events: URGENT_ALERT_COOLDOWN_MAX,
        summaries: []
      });
      const { results } = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Aaron",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(vi.mocked(sendTelnyxSms)).not.toHaveBeenCalled();
      expect(vi.mocked(sendOwnerEmail)).not.toHaveBeenCalled();
      // The dashboard is the record of what happened. Suppressing it is what
      // made an eaten alert invisible after the fact as well as at the time.
      const dashboard = results.find((r) => r.channel === "dashboard");
      expect(dashboard?.status).toBe("sent");
      expect(results.filter((r) => r.channel !== "dashboard").every((r) => r.status === "skipped")).toBe(
        true
      );
      for (const row of vi
        .mocked(insertNotification)
        .mock.calls.map((c) => c[0] as { delivery_channel: string; payload: Record<string, unknown> })
        .filter((r) => r.delivery_channel !== "dashboard")) {
        expect(row.payload).toMatchObject({
          reason: "contact_alert_cooldown",
          about_e164: LEAD_PHONE
        });
      }
    });

    it("squashes a REPEAT of an alert already sent about this contact", async () => {
      // The flood this gate exists for restates itself; that is the signal,
      // not the rate.
      resolveContactOwnerTarget.mockResolvedValue(TO_DAVE);
      vi.mocked(listRecentAlertsAbout).mockResolvedValueOnce({
        events: 1,
        summaries: ["Texter follow-up needed: Follow up with Aaron"]
      });
      const { results } = await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Texter follow-up needed: Follow up with Aaron!",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(vi.mocked(sendTelnyxSms)).not.toHaveBeenCalled();
      expect(results.find((r) => r.channel === "sms")?.reason).toBe("contact_alert_duplicate");
    });

    it("does not let squashed repeats eat the backstop budget", async () => {
      // The dashboard row of a suppressed dispatch is written as sent, so
      // without the marker a burst of repeats would count as real alerts and
      // mute the next genuine escalation.
      resolveContactOwnerTarget.mockResolvedValue(TO_DAVE);
      vi.mocked(listRecentAlertsAbout).mockResolvedValueOnce({
        events: 1,
        summaries: ["Texter follow-up needed: Follow up with Aaron"]
      });
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Texter follow-up needed: Follow up with Aaron",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      for (const row of vi
        .mocked(insertNotification)
        .mock.calls.map((c) => c[0] as { payload: Record<string, unknown> })) {
        expect(row.payload.suppressed).toBe("contact_alert_duplicate");
      }
    });

    it("lets an ESCALATION through however fast it arrives", async () => {
      // The exact shape that was lost: three alerts in twelve minutes, each
      // saying something new, the last one the most urgent.
      resolveContactOwnerTarget.mockResolvedValue(TO_DAVE);
      vi.mocked(listRecentAlertsAbout).mockResolvedValueOnce({
        events: 2,
        summaries: [
          "Joy is waiting on the Zoom and says James has not joined yet (waited 5+ minutes)",
          "Joy is on the Zoom and needs James to call her before noon today regarding a final decision"
        ]
      });
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary:
          "Joy is waiting and urgently needs James to call her ASAP before noon today to finalize",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(vi.mocked(sendTelnyxSms)).toHaveBeenCalled();
    });

    it("still delivers below the cap and stamps about_e164 plus a dispatch id", async () => {
      resolveContactOwnerTarget.mockResolvedValue(TO_DAVE);
      vi.mocked(listRecentAlertsAbout).mockResolvedValueOnce({ events: 1, summaries: [] });
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Aaron",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(vi.mocked(sendTelnyxSms)).toHaveBeenCalled();
      const payload = (vi.mocked(insertNotification).mock.calls[0][0] as {
        payload: Record<string, unknown>;
      }).payload;
      expect(payload.about_e164).toBe(LEAD_PHONE);
      expect(typeof payload.dispatch_id).toBe("string");
      expect((payload.dispatch_id as string).length).toBeGreaterThan(0);
    });

    it("fails OPEN when the count read throws: the alert still goes out", async () => {
      // This gate must never be the reason an owner missed a real emergency.
      resolveContactOwnerTarget.mockResolvedValue(TO_DAVE);
      vi.mocked(listRecentAlertsAbout).mockRejectedValueOnce(new Error("db down"));
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Aaron",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(vi.mocked(sendTelnyxSms)).toHaveBeenCalled();
    });

    it("fails OPEN on a non-Error rejection too (String(err) branch)", async () => {
      resolveContactOwnerTarget.mockResolvedValue(TO_DAVE);
      vi.mocked(listRecentAlertsAbout).mockRejectedValueOnce("plain string failure");
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Aaron",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(vi.mocked(sendTelnyxSms)).toHaveBeenCalled();
    });

    it("never counts for a business-level alert with no contact", async () => {
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "SMS cap reached",
        kind: "sms_cap_reached"
      });
      expect(vi.mocked(listRecentAlertsAbout)).not.toHaveBeenCalled();
      expect(vi.mocked(sendTelnyxSms)).toHaveBeenCalled();
    });
  });

  describe("WhatsApp instead of SMS (whatsapp_replaces_sms)", () => {
    const smsRowOf = () =>
      vi
        .mocked(insertNotification)
        .mock.calls.map((c) => c[0] as Record<string, unknown>)
        .find((r) => r.delivery_channel === "sms");

    it("skips SMS as whatsapp_preferred and still delivers WhatsApp when the pref is on and WhatsApp can deliver", async () => {
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        whatsapp_replaces_sms: true
      } as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect(sendTelnyxSms).not.toHaveBeenCalled();
      expect(deliverWhatsApp).toHaveBeenCalledTimes(1);
      const smsRow = smsRowOf();
      expect(smsRow?.status).toBe("skipped");
      expect((smsRow?.payload as Record<string, unknown>).reason).toBe("whatsapp_preferred");
      const waRow = vi
        .mocked(insertNotification)
        .mock.calls.map((c) => c[0] as Record<string, unknown>)
        .find((r) => r.delivery_channel === "whatsapp");
      expect(waRow?.status).toBe("sent");
    });

    it("keeps sending SMS when the connection row exists but is INACTIVE (it would refuse, leaving no phone channel)", async () => {
      // Bugbot f574b3a4: gating the skip on "a row exists" suppressed SMS
      // while deliverWhatsApp refused with connection_inactive.
      vi.mocked(getPublicWhatsAppConnection).mockResolvedValue({
        business_id: BIZ,
        phone_number_id: "pn-1",
        is_active: false
      } as never);
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        whatsapp_replaces_sms: true
      } as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect(sendTelnyxSms).toHaveBeenCalledTimes(1);
      expect(smsRowOf()?.status).toBe("sent");
    });

    it("keeps sending SMS when the connection lookup THROWS (uncertainty must never cost a working channel)", async () => {
      vi.mocked(getPublicWhatsAppConnection).mockRejectedValue(new Error("db down"));
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        whatsapp_replaces_sms: true
      } as never);
      const targets = await resolveNotificationTargets(BIZ);
      // The two verdicts fail in OPPOSITE directions on the same error.
      expect(targets.whatsappConnected).toBe(true);
      expect(targets.whatsappDeliverable).toBe(false);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect(sendTelnyxSms).toHaveBeenCalledTimes(1);
      expect(smsRowOf()?.status).toBe("sent");
    });

    it("keeps sending SMS when the pref is on but WhatsApp was never connected", async () => {
      vi.mocked(getPublicWhatsAppConnection).mockResolvedValue(null as never);
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        whatsapp_replaces_sms: true
      } as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect(sendTelnyxSms).toHaveBeenCalledTimes(1);
      expect(smsRowOf()?.status).toBe("sent");
    });

    it("keeps sending SMS when the pref is on but the WhatsApp urgent toggle is off", async () => {
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        whatsapp_urgent: false,
        whatsapp_replaces_sms: true
      } as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect(sendTelnyxSms).toHaveBeenCalledTimes(1);
      expect(deliverWhatsApp).not.toHaveBeenCalled();
      expect(smsRowOf()?.status).toBe("sent");
    });

    it("a redirected teammate page keeps its SMS even with the pref on (the teammate's number may have no WhatsApp)", async () => {
      resolveContactOwnerTarget.mockResolvedValue(TO_DAVE);
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        whatsapp_replaces_sms: true
      } as never);
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Follow up with Aaron",
        kind: "sms_team_notify",
        contactE164: LEAD_PHONE
      });
      expect(sendTelnyxSms).toHaveBeenCalledTimes(1);
      expect(vi.mocked(sendTelnyxSms).mock.calls[0]?.[1]).toBe(DAVE_PHONE);
      expect(smsRowOf()?.status).toBe("sent");
    });

    describe("HIPAA lane: PHI-free notifications", () => {
      /** Everything a HIPAA alert must never put in front of a vendor. */
      const PHI = "Jane Doe says her lower back pain is worse after the epidural";

      async function dispatchAsHipaaTenant(extra: Record<string, unknown> = {}) {
        vi.mocked(getBusiness).mockResolvedValue({ ...BUSINESS, hipaa_mode: true } as never);
        vi.mocked(slackAlertTargetState).mockResolvedValue({
          connected: true,
          deliverable: true,
          alertChannelName: "alerts"
        });
        vi.mocked(deliverSlackAlert).mockResolvedValue({
          ok: true,
          channelId: "C1",
          channelName: "alerts"
        } as never);
        await dispatchUrgentNotification({
          businessId: BIZ,
          summary: PHI,
          kind: "urgent_alert",
          emailBody: PHI,
          emailSubject: PHI,
          emailHeading: PHI,
          smsBody: PHI,
          ctaPath: `/dashboard/customers/${encodeURIComponent(LEAD_PHONE)}`,
          ...extra
        });
      }

      /** Every string this dispatch handed to a third party. */
      function outboundStrings(): string[] {
        const out: string[] = [];
        for (const call of vi.mocked(sendOwnerEmail).mock.calls) {
          out.push(String(call[2] ?? ""));
          const body = call[3] as { text?: string; html?: string } | string | undefined;
          out.push(typeof body === "string" ? body : `${body?.text ?? ""} ${body?.html ?? ""}`);
        }
        for (const call of vi.mocked(sendTelnyxSms).mock.calls) out.push(String(call[2] ?? ""));
        for (const call of vi.mocked(deliverWhatsApp).mock.calls) {
          out.push(String((call[0] as { text?: string })?.text ?? ""));
        }
        for (const call of vi.mocked(deliverSlackAlert).mock.calls) {
          const arg = call[0] as { text?: string; blocks?: unknown };
          out.push(String(arg?.text ?? ""));
          out.push(JSON.stringify(arg?.blocks ?? []));
        }
        return out.filter(Boolean);
      }

      it("keeps caller content off email, SMS, WhatsApp and Slack", async () => {
        await dispatchAsHipaaTenant();
        const sent = outboundStrings();
        // Guard the guard: a vacuous pass if nothing was actually delivered.
        expect(sent.length).toBeGreaterThan(0);
        for (const text of sent) expect(text).not.toContain(PHI);
      });

      it("strips the contact deep link, which is itself an identifier", async () => {
        await dispatchAsHipaaTenant();
        for (const text of outboundStrings()) {
          expect(text).not.toContain(encodeURIComponent(LEAD_PHONE));
          expect(text).not.toContain(LEAD_PHONE);
        }
      });

      it("beats an emailTemplate override too", async () => {
        await dispatchAsHipaaTenant({
          emailSubject: undefined,
          emailBody: undefined,
          emailHeading: undefined,
          emailTemplate: () => ({
            subject: PHI,
            heading: PHI,
            body: PHI,
            ctaLabel: "Open",
            ctaPath: "/dashboard"
          })
        });
        for (const text of outboundStrings()) expect(text).not.toContain(PHI);
      });

      it("still tells the owner to go look", async () => {
        await dispatchAsHipaaTenant();
        const sent = outboundStrings().join(" ");
        expect(sent).toContain("https://app.example.com/dashboard");
        expect(sent).toMatch(/needs your attention/i);
      });

      it("keeps the REAL content in the dashboard history row", async () => {
        // The notifications row is our own store, covered by the BAA. Redacting
        // it would blind the owner to their own data without removing a single
        // third-party disclosure.
        await dispatchAsHipaaTenant();
        const rows = vi.mocked(insertNotification).mock.calls.map((c) => c[0]);
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((r) => (r as { summary: string }).summary === PHI)).toBe(true);
      });

      it("a non-HIPAA tenant is completely unaffected, on every channel", async () => {
        // This is the guard-the-guard for the negative tests above. If an
        // argument index in outboundStrings() were wrong, that channel's text
        // would never be inspected and its "does not contain PHI" assertion
        // would pass for the wrong reason. Proving the SAME extraction finds
        // the content when redaction is OFF is what makes the negatives mean
        // something.
        vi.mocked(getBusiness).mockResolvedValue({ ...BUSINESS, hipaa_mode: false } as never);
        vi.mocked(slackAlertTargetState).mockResolvedValue({
          connected: true,
          deliverable: true,
          alertChannelName: "alerts"
        });
        vi.mocked(deliverSlackAlert).mockResolvedValue({
          ok: true,
          channelId: "C1",
          channelName: "alerts"
        } as never);
        await dispatchUrgentNotification({
          businessId: BIZ,
          summary: PHI,
          kind: "urgent_alert",
          emailSubject: PHI,
          emailBody: PHI,
          smsBody: PHI
        });
        expect(vi.mocked(sendOwnerEmail)).toHaveBeenCalled();
        expect(vi.mocked(sendTelnyxSms)).toHaveBeenCalled();
        expect(vi.mocked(deliverSlackAlert)).toHaveBeenCalled();
        expect(vi.mocked(deliverWhatsApp)).toHaveBeenCalled();
        const sent = outboundStrings();
        expect(sent.some((t) => t.includes(PHI))).toBe(true);
        // Each channel individually, so one chatty channel cannot mask three
        // silent ones.
        expect(String(vi.mocked(sendOwnerEmail).mock.calls[0]?.[2])).toContain(PHI);
        expect(String(vi.mocked(sendTelnyxSms).mock.calls[0]?.[2])).toContain(PHI);
        const slackArg = vi.mocked(deliverSlackAlert).mock.calls[0]?.[0] as {
          text?: string;
          blocks?: unknown;
        };
        expect(`${slackArg?.text ?? ""}${JSON.stringify(slackArg?.blocks ?? [])}`).toContain(PHI);
        expect(
          String((vi.mocked(deliverWhatsApp).mock.calls[0]?.[0] as { text?: string })?.text)
        ).toContain(PHI);
      });

      it("FAILS CLOSED when the business row cannot be read", async () => {
        // getBusiness swallows its errors and returns null, so this is the
        // realistic shape of a database blip, not an exotic one.
        vi.mocked(getBusiness).mockResolvedValue(null as never);
        await dispatchUrgentNotification({
          businessId: BIZ,
          summary: PHI,
          kind: "urgent_alert",
          smsBody: PHI
        });
        for (const text of outboundStrings()) expect(text).not.toContain(PHI);
      });
    });

    it("resolveNotificationTargets defaults whatsappReplacesSms to false and reads a stored true", async () => {
      const t1 = await resolveNotificationTargets(BIZ);
      expect(t1.whatsappReplacesSms).toBe(false);
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        whatsapp_replaces_sms: true
      } as never);
      const t2 = await resolveNotificationTargets(BIZ);
      expect(t2.whatsappReplacesSms).toBe(true);
    });

    it("resolveNotificationTargets defaults optOutSmsAlerts to true and reads a stored false", async () => {
      const t1 = await resolveNotificationTargets(BIZ);
      expect(t1.optOutSmsAlerts).toBe(true);
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        opt_out_sms_alerts: false
      } as never);
      const t2 = await resolveNotificationTargets(BIZ);
      expect(t2.optOutSmsAlerts).toBe(false);
    });
  });

  describe("opt-out SMS alert toggle (opt_out_sms_alerts)", () => {
    const rowsByChannel = (channel: string) =>
      vi
        .mocked(insertNotification)
        .mock.calls.map((c) => c[0] as Record<string, unknown>)
        .filter((r) => r.delivery_channel === channel);

    const optOutOff = () =>
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        opt_out_sms_alerts: false
      } as never);

    const optOutDispatch = () =>
      dispatchUrgentNotification({
        businessId: BIZ,
        summary: "Test Person (+15551234567) texted STOP",
        kind: "do_not_contact",
        contactE164: "+15551234567"
      });

    it("(a) setting off plus do_not_contact: no Telnyx send, sms skipped opt_out_sms_alerts_disabled, email and dashboard still sent", async () => {
      optOutOff();
      await optOutDispatch();
      expect(sendTelnyxSms).not.toHaveBeenCalled();
      const sms = rowsByChannel("sms");
      expect(sms).toHaveLength(1);
      expect(sms[0].status).toBe("skipped");
      expect((sms[0].payload as Record<string, unknown>).reason).toBe(
        "opt_out_sms_alerts_disabled"
      );
      expect(rowsByChannel("email")[0].status).toBe("sent");
      expect(rowsByChannel("dashboard")[0].status).toBe("sent");
    });

    it("(b) setting off plus another kind: still texts", async () => {
      optOutOff();
      await dispatchUrgentNotification({
        businessId: BIZ,
        summary: "URGENT",
        kind: "urgent_alert"
      });
      expect(sendTelnyxSms).toHaveBeenCalledTimes(1);
    });

    it("(c) setting undefined: still texts", async () => {
      // PREFS_ON carries no opt_out_sms_alerts: rows read before the
      // migration keep texting, matching the column default of true.
      await optOutDispatch();
      expect(sendTelnyxSms).toHaveBeenCalledTimes(1);
    });

    it("(d) setting off with push_replaces_sms or whatsapp_replaces_sms: no substitute message", async () => {
      // The opt-out check sits BEFORE the push/WhatsApp reroute branches, so
      // the SMS leg records the opt-out skip instead of handing the message
      // off as push_preferred / whatsapp_preferred. The push and WhatsApp
      // legs themselves are untouched per the brief: they fire per their own
      // toggles, and this test asserts only that the SMS leg does not
      // substitute through them.
      vi.mocked(pushTargetState).mockResolvedValue({ connected: true, deliverable: true });
      vi.mocked(deliverPush).mockResolvedValue({ ok: true, sent: 1, revoked: 0 });
      vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
        ...PREFS_ON,
        opt_out_sms_alerts: false,
        push_replaces_sms: true,
        whatsapp_replaces_sms: true
      } as never);
      await optOutDispatch();
      expect(sendTelnyxSms).not.toHaveBeenCalled();
      const sms = rowsByChannel("sms");
      expect(sms).toHaveLength(1);
      expect(sms[0].status).toBe("skipped");
      expect((sms[0].payload as Record<string, unknown>).reason).toBe(
        "opt_out_sms_alerts_disabled"
      );
    });

    it("(e) end to end through reviewDoNotContact (sms_stop) with the setting off: no SMS", async () => {
      // The real review path (STOP keyword) into the real dispatcher: the
      // flag still lands and the owner still hears by email and dashboard,
      // but no text goes out.
      optOutOff();
      const apply = vi.fn(async () => ({
        ok: true as const,
        already: false,
        phoneE164: "+15551234567",
        displayName: "Test Person",
        contactId: "c1",
        canceledRuns: 1,
        stoppedFlowNames: ["Follow up"],
        runsSweepComplete: true,
        canceledScheduled: 0,
        scheduledSweepComplete: true,
        unsubscribedProspects: 0,
        prospectsSweepComplete: true,
        strippedTags: [],
        tagsSweepComplete: true
      }));
      const result = await reviewDoNotContact(
        {
          source: "sms_stop",
          businessId: BIZ,
          phoneE164: "+15551234567",
          text: "STOP",
          sourceId: "sms-1"
        },
        { client: {} as never, apply: apply as never }
      );
      expect(result).toEqual({ flagged: true, terminal: true, reason: "flagged" });
      expect(sendTelnyxSms).not.toHaveBeenCalled();
      const sms = rowsByChannel("sms");
      expect(sms).toHaveLength(1);
      expect((sms[0].payload as Record<string, unknown>).reason).toBe(
        "opt_out_sms_alerts_disabled"
      );
      expect(rowsByChannel("email")[0].status).toBe("sent");
      expect(rowsByChannel("dashboard")[0].status).toBe("sent");
    });
  });
});

describe("alertSummarySimilarity", () => {
  it("scores a restated alert as a repeat and an escalation as new", () => {
    // The flood this gate exists for: seventeen near-identical alerts in ten
    // minutes, varying only by a quoted fragment.
    const loopA = "Texter follow-up needed: Follow up with Aaron";
    const loopB = "Texter follow-up needed: Follow up with Aaron!";
    expect(alertSummarySimilarity(loopA, loopB)).toBeGreaterThanOrEqual(
      URGENT_ALERT_DUPLICATE_SIMILARITY
    );

    // The escalation that was lost: three alerts in twelve minutes, each
    // saying something new. None may read as a repeat of another.
    const joy = [
      "Joy is waiting on the Zoom and says James has not joined yet (waited 5+ minutes)",
      "Joy is on the Zoom and needs James to call her before noon today regarding a final decision",
      "Joy is waiting and urgently needs James to call her ASAP before noon today to finalize"
    ];
    for (let i = 0; i < joy.length; i += 1) {
      for (let j = i + 1; j < joy.length; j += 1) {
        expect(alertSummarySimilarity(joy[i], joy[j])).toBeLessThan(
          URGENT_ALERT_DUPLICATE_SIMILARITY
        );
      }
    }
  });

  it("ignores case and punctuation, and handles empty text", () => {
    expect(alertSummarySimilarity("James has NOT joined!", "james has not joined")).toBe(1);
    // Two empty summaries are the same alert; one empty against real text is
    // not, and must never squash a real one.
    expect(alertSummarySimilarity("", "")).toBe(1);
    expect(alertSummarySimilarity("", "something")).toBe(0);
    expect(alertSummarySimilarity("something", "")).toBe(0);
  });
});

const REACHABLE_PREFS = {
  ...PREFS_ON,
  phone_number: "+15555550100",
  alert_email: "redacted16@example.com"
};

describe("failed alert delivery reaches the admin System Errors card", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks clears CALLS, not implementations, so a rejection set by
    // one test would leak into the next and fire the reporter there.
    vi.mocked(sendTelnyxSms).mockResolvedValue({ id: "tx", channel: "sms" } as never);
    vi.mocked(sendOwnerEmail).mockResolvedValue(undefined as never);
    vi.mocked(insertNotification).mockResolvedValue(undefined as never);
    vi.mocked(getBusiness).mockResolvedValue(BUSINESS as never);
    // Contact details supplied directly rather than via the env vars the
    // outer suite sets, so this block does not depend on where it sits.
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue(REACHABLE_PREFS as never);
    vi.mocked(listRecentAlertsAbout).mockResolvedValue({ events: 0, summaries: [] } as never);
    // The sibling `notifications/dispatch` suite defaults WhatsApp to
    // connected-and-delivered. That implementation lives on the mock for
    // the whole file, so without this reset a "reached NOBODY" dispatch
    // still lands on WhatsApp. Isolate this suite as never-connected.
    vi.mocked(getPublicWhatsAppConnection).mockResolvedValue(null as never);
  });

  it("records an error naming the failed channels and what still got through", async () => {
    // Alert failures were already recorded on the notification row and
    // nothing ever read them, which is how a tenant's team texts failed for
    // weeks unnoticed. A system_logs row at level error lands on the admin
    // dashboard's System Errors card.
    vi.mocked(getTelnyxMessagingForBusiness).mockResolvedValue({
      apiKey: "k",
      messagingProfileId: "mp",
      fromE164: "+15555550111"
    } as never);
    vi.mocked(sendTelnyxSms).mockRejectedValue(new Error("Alpha sender not configured"));
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "Take over with the lead",
      kind: "sms_team_notify"
    });
    const logged = vi.mocked(recordSystemLog).mock.calls[0][0];
    expect(logged.level).toBe("error");
    expect(logged.event).toBe("alert_delivery_failed");
    expect(logged.message).toContain("sms");
    expect(logged.message).toContain("Alpha sender not configured");
  });

  it("says plainly when an alert reached NOBODY", async () => {
    vi.mocked(getTelnyxMessagingForBusiness).mockResolvedValue({
      apiKey: "k",
      messagingProfileId: "mp",
      fromE164: "+15555550111"
    } as never);
    vi.mocked(sendTelnyxSms).mockRejectedValue(new Error("telnyx down"));
    vi.mocked(sendOwnerEmail).mockRejectedValue(new Error("smtp down"));
    // The dashboard row is recorded even when its insert throws, so the only
    // way nothing is DELIVERED is for the owner to have it switched off.
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...PREFS_ON,
      dashboard_alerts: false
    } as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "Take over with the lead",
      kind: "sms_team_notify"
    });
    const logged = vi.mocked(recordSystemLog).mock.calls[0][0];
    expect(logged.message).toContain("reached NOBODY");
  });

  it("reads sensibly when a failure carries no reason", async () => {
    // reason is optional on the result type, so the message must not render
    // an empty parenthesis or "undefined" on the card.
    await reportFailedChannels(BIZ, "sms_team_notify", "Take over", [
      { channel: "sms", status: "failed" },
      { channel: "dashboard", status: "sent" }
    ] as never);
    const logged = vi.mocked(recordSystemLog).mock.calls[0][0];
    expect(logged.message).toContain("sms (no reason given)");
    expect(
      (logged.payload as { failedChannels: Array<{ reason: string | null }> }).failedChannels[0]
        .reason
    ).toBeNull();
  });

  it("stays silent when every channel behaved", async () => {
    // A skipped channel is a decision, not a fault, and must not raise an
    // error that would train us to ignore the card.
    vi.mocked(getOrCreateNotificationPreferences).mockResolvedValue({
      ...PREFS_ON,
      sms_urgent: false
    } as never);
    await dispatchUrgentNotification({
      businessId: BIZ,
      summary: "All fine",
      kind: "sms_team_notify"
    });
    expect(recordSystemLog).not.toHaveBeenCalled();
  });
});

describe("owner alert punctuation", () => {
  it("keeps a terminal question mark and collapses extra periods", () => {
    expect(ownerAlertSentence("Which is right?")).toBe("Which is right?");
    expect(ownerAlertSentence("All fine.")).toBe("All fine.");
    expect(ownerAlertSentence("All fine...")).toBe("All fine.");
    expect(ownerAlertSentence("Go now!")).toBe("Go now!");
    expect(`New Coworker Alert: ${ownerAlertSentence("Which is right?")} Details: https://example.com`).not.toContain("?."); // pragma: allowlist secret
  });
});
