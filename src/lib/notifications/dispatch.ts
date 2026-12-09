/**
 * Single entry point for "the AI coworker flagged something the owner should
 * know about". Both `/api/rowboat` and the voice-tools `capture` endpoint
 * call this; the Edge function `notifications` mirrors the logic in Deno.
 *
 * Behavior summary
 * ----------------
 * 1. Resolve recipients from `notification_preferences` first, then
 *    `businesses.owner_email` / env `TELNYX_OWNER_PHONE` / env `ADMIN_EMAIL`
 *    so per-business overrides win, with safe operator fallbacks.
 * 2. Honor the four channel toggles. A toggle that's off causes a
 *    `notifications` row with `status='skipped'` and a `reason` in `payload`
 *    so the dashboard list still reflects what would have been sent.
 * 3. Always write `notifications` rows (sent / failed / skipped) so the
 *    dashboard "Recent notifications" list is complete, this was the
 *    biggest gap before: edge-fn alerts were invisible.
 * 4. Email sends include the RFC 8058 `List-Unsubscribe` /
 *    `List-Unsubscribe-Post` headers and a footer link pointing at
 *    `/api/notifications/unsubscribe?bid=<uuid>`. The bid is the business
 *    UUID; UUID v4 is unguessable and the unsubscribe action is a flag the
 *    owner can re-enable from the dashboard, so this matches what most
 *    mainstream ESPs ship and avoids an extra signing-secret env var.
 */

import { randomUUID } from "node:crypto";
import { getBusiness } from "@/lib/db/businesses";
import { getOrCreateNotificationPreferences } from "@/lib/db/notification-preferences";
import {
  listRecentAlertsAbout,
  insertNotification,
  type NotificationDeliveryChannel,
  type NotificationRow,
  type NotificationStatus
} from "@/lib/db/notifications";
import { sendOwnerEmail } from "@/lib/email/client";
import {
  alertDeliveryEmails,
  resolveOwnerAlertEmails
} from "@/lib/notifications/email-list";
import { recordNotificationEmail } from "@/lib/db/email-log";
import { buildBrandedEmailHtml } from "@/lib/email/branded-html";
import { sendTelnyxSms, getTelnyxMessagingForBusiness } from "@/lib/telnyx/messaging";
import { coerceOwnerPhoneToE164 } from "@/lib/telnyx/assign-did";
import { alphaOwnerAlertProfile, withAlphaNoReplyLine } from "@/lib/telnyx/alpha-sender";
import { smsDestinationCountry } from "@/lib/sms/destination-rates";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import {
  notificationCategoryEnabled,
  resolveNotificationCategory,
  type CategoryPreferenceFlags
} from "@/lib/notifications/categories";
import { deliverWhatsApp } from "@/lib/whatsapp/deliver";
import { getPublicWhatsAppConnection } from "@/lib/db/whatsapp-connections";
import {
  buildSlackAlertBlocks,
  deliverSlackAlert,
  slackAlertTargetState
} from "@/lib/slack/deliver";
import { deliverPush } from "@/lib/push/send";
import { notificationLink } from "@/lib/notifications/display";
import { pushTargetState } from "@/lib/push/db";
import { deliverTelegramAlert, telegramAlertTargetState } from "@/lib/telegram/deliver";
import { deliverTeamsAlert, teamsAlertTargetState } from "@/lib/teams/deliver";
import {
  deliverGoogleChatAlert,
  googleChatConnectedState
} from "@/lib/google-chat/deliver";
import {
  resolveContactOwnerTarget,
  type ContactOwnerTarget
} from "../../../supabase/functions/_shared/contact_owner_target";
import { recordUnownedLeadAlert } from "../../../supabase/functions/_shared/unowned_lead_alerts";
import {
  guardOwnerAlertField,
  guardOwnerFacingAlertText
} from "../../../supabase/functions/_shared/owner_alert_text";
import { trimTrailingChars } from "../../../supabase/functions/_shared/text_trim";
import { applyLeadAlertCategoryHeader } from "../../../supabase/functions/_shared/lead_alert_category_header";
import { logger } from "@/lib/logger";
import { recordSystemLog } from "@/lib/db/system-logs";
import { resolveOwnerUiLocaleForEmail } from "@/lib/i18n/owner-locale";
import {
  notificationMustBePhiFree,
  phiFreeNotificationCopy
} from "../../../supabase/functions/_shared/hipaa_notification_redaction";
import { emailMessagesForLocale } from "@/lib/i18n/email-copy";
import type { AppLocale } from "@/i18n/routing";

/**
 * Thrown by sendTelnyxSms in reserve mode when the monthly SMS cap refuses
 * a send (see reserveSlotFailureMessage in @/lib/telnyx/messaging). A
 * cap-refused SMS leg records "skipped", never "failed", so it does not
 * trip alert_delivery_failed system errors.
 */
const MONTHLY_SMS_LIMIT_MESSAGE = "Monthly SMS limit reached";

/**
 * The only alert kinds a teammate may claim by replying "1". Both are the
 * team-notify tools (a texter asking for a human, a caller asking for a
 * human): the alert is about a live lead the team should pick up. Every
 * other kind that happens to broadcast to the team when the contact is
 * unowned (an opt-out, a bounced email) must never invite a claim: a "1"
 * on it would claim a contact the team must not claim. Fred Wentink asked
 * not to be contacted, and the opt-out alert about him went to the whole
 * team ending "Reply 1 to claim". Fail closed: an unknown kind gets no
 * claim line and no claimable-alert row.
 */
const CLAIMABLE_ALERT_KINDS: ReadonlySet<string> = new Set([
  "sms_team_notify",
  "voice_team_notify"
]);

/** Appended to a forced fallback email when the SMS leg was cap-refused. */
const MONTHLY_SMS_LIMIT_FALLBACK_NOTE =
  "This came by email because your monthly SMS limit has been reached. Buy an SMS pack from Billing to resume text alerts.";

export type NotificationKind = "urgent_alert" | "voice_capture" | "digest" | string;

export type DispatchInput = {
  businessId: string;
  /** Short human-readable headline used as the subject prefix and stored in `summary`. */
  summary: string;
  kind: NotificationKind;
  /** Extra context written to the `payload` jsonb on every row produced. */
  payload?: Record<string, unknown>;
  /** Optional override of the email body; defaults to summary + dashboard link. */
  emailBody?: string;
  /** Optional override of the SMS body; defaults to "New Coworker Alert: {summary}". */
  smsBody?: string;
  /** Optional override of the email subject; defaults to "Urgent: {summary}". */
  emailSubject?: string;
  /**
   * Optional H1. Defaults to the subject, which is right for a short generic
   * alert and wrong for a long specific one: an alert whose subject already
   * names the person, the phone, and the time repeated all three as a
   * heading and then a third time in the first body line.
   */
  emailHeading?: string;
  /**
   * Where the alert's button, its copy-and-paste fallback link, and the SMS
   * link all point, app-relative (e.g. `/dashboard/customers/%2B1555...`).
   * Defaults to `/dashboard`. Locale-independent by design, so it is settable
   * without going through the template.
   */
  ctaPath?: string;
  /** Optional button label; defaults to the localized "Open dashboard". */
  ctaLabel?: string;
  /**
   * Locale-aware copy for alerts whose wording is more than one line.
   *
   * The owner's locale is resolved HERE, from the recipient address, so a
   * caller cannot know it in advance. Handing the caller a callback keeps the
   * copy in its own template module (the README's rule for owner
   * transactional email) while the locale stays where it is resolved.
   * Explicit `emailSubject` / `emailBody` / `emailHeading` still win, so an
   * override is always available.
   */
  emailTemplate?: (locale: AppLocale) => {
    subject: string;
    heading: string;
    body: string;
    ctaLabel: string;
    ctaPath: string;
  };
  /**
   * The contact this alert is ABOUT, when it is about one. Supplying it
   * redirects the page to whichever teammate owns that contact, falling back
   * to the business owner. Omitted by every business-level alert (billing,
   * plan, system health), which stays owner-addressed.
   */
  contactE164?: string | null;
  /**
   * Lead type ("seller" / "buyer") for an alert about a lead NOBODY owns.
   *
   * An unowned lead is alerted to the teammates who cover that type before it
   * falls to the business owner. Omitting this, or passing a tag no teammate
   * carries, alerts every broadcast-eligible teammate: the filter degrades to
   * noise, never to silence.
   */
  leadTag?: string | null;
  /**
   * The lead's display name, used only to label a claimable team broadcast
   * ("which lead did you mean?"). Optional: an unnamed lead is still
   * claimable, it just shows as its number.
   */
  leadLabel?: string | null;
  /**
   * Email and the dashboard only. SMS, WhatsApp, Slack, push, Telegram,
   * Teams, and Google Chat are skipped. KYP Ads owner alerts are email
   * and the dashboard: the owner does not read SMS or WhatsApp.
   */
  emailAndDashboardOnly?: boolean;
  /**
   * Dashboard notification only. The first knowledge-contradiction sweep
   * for a tenant uses this so the card shows up without an SMS or email.
   */
  dashboardOnly?: boolean;
};

/**
 * The sentence that sits between "New Coworker Alert:" and "Details:". // pragma: allowlist secret
 * A summary that already ends in ? or ! keeps that mark, so the text
 * never reads "?. Details". A summary that ends in a period, or in no
 * punctuation, renders exactly one period.
 */
export function ownerAlertSentence(summary: string): string {
  const trimmed = summary.trim();
  if (/[?!]$/.test(trimmed)) return trimmed;
  return `${trimTrailingChars(trimmed, ".")}.`;
}

export type DispatchChannelResult = {
  channel: NotificationDeliveryChannel;
  status: NotificationStatus;
  reason?: string;
  notificationId: string;
};

export type DispatchResult = {
  results: DispatchChannelResult[];
};

export type ResolvedTargets = {
  /** First of {@link emails}, kept so single-recipient callers stay unchanged. */
  email: string | null;
  /** Every address the email leg should reach. */
  emails: string[];
  /**
   * `businesses.hipaa_mode`. UNDEFINED (not false) when the business row could
   * not be read, which notificationMustBePhiFree treats as "redact": see that
   * helper for why this one fails closed.
   */
  hipaaMode?: boolean;
  /** The business owner's login email, the address `ui_locale` is keyed to. */
  ownerEmail: string | null;
  /** The first of {@link phones}, kept so single-recipient callers are unchanged. */
  phone: string | null;
  /**
   * Every phone the SMS leg should reach. One entry in the ordinary case; the
   * whole lead-type-tagged roster when the alert is about a lead NOBODY owns.
   */
  phones: string[];
  smsUrgentEnabled: boolean;
  /**
   * Owner preference: text the owner when a contact opts out (STOP). False
   * silences only the SMS leg of a do_not_contact alert; the email and
   * dashboard legs still fire. Defaults to true: rows read before the
   * 20261123221055 migration keep texting.
   */
  optOutSmsAlerts: boolean;
  /** WhatsApp channel toggle (delivery still requires a connected integration). */
  whatsappUrgentEnabled: boolean;
  /**
   * Whether this business has ever connected WhatsApp. False means the
   * channel is not applicable to them and NO whatsapp row is written at all,
   * on any branch. Fails toward true on a read error, so a blip degrades to
   * the old (noisy but honest) behavior rather than silencing a tenant who
   * really is connected.
   */
  whatsappConnected: boolean;
  /**
   * Owner preference: deliver urgent alerts on WhatsApp INSTEAD of SMS.
   * Gated on {@link whatsappDeliverable}, never on {@link whatsappConnected}.
   */
  whatsappReplacesSms: boolean;
  /**
   * Whether the WhatsApp connection can actually DELIVER right now: the row
   * exists AND is active. Distinct from {@link whatsappConnected}, which
   * only asks "is this channel applicable to this business?" and fails
   * toward TRUE. This one fails toward FALSE, because it is the gate that
   * SUPPRESSES the SMS leg: an inactive/expired connection refuses with
   * `connection_inactive` inside deliverWhatsApp, so treating a mere row as
   * proof of delivery would leave the owner with no phone channel at all.
   */
  whatsappDeliverable: boolean;
  /** Slack channel toggle (delivery still requires a picked alert channel). */
  slackUrgentEnabled: boolean;
  /** Same never-connected silence rule as whatsappConnected. */
  slackConnected: boolean;
  /** Push channel toggle (delivery still requires a live subscription). */
  pushUrgentEnabled: boolean;
  /**
   * Whether this business has ever subscribed a device. Same never-connected
   * silence rule, and the same fail-toward-TRUE direction, as the other
   * connection-gated channels. There is deliberately no `pushDeliverable`
   * twin: that shape exists only for WhatsApp, which SUPPRESSES the SMS leg
   * and so needs a resolve-time verdict that fails closed. Push suppresses
   * nothing.
   */
  pushConnected: boolean;
  /**
   * Owner preference: deliver urgent alerts by push INSTEAD of SMS.
   * Gated on {@link pushDeliverable}, never on {@link pushConnected}.
   */
  pushReplacesSms: boolean;
  /**
   * Whether push can actually DELIVER right now: at least one live
   * subscription exists. Distinct from {@link pushConnected}, which only asks
   * whether the channel applies and fails toward TRUE. This one fails toward
   * FALSE, because it is the gate that SUPPRESSES the SMS leg, and treating a
   * read blip as "yes" would silence the owner's text on the strength of a
   * push nobody confirmed could land.
   */
  pushDeliverable: boolean;
  /** Telegram channel toggle (delivery still requires a picked alert chat). */
  telegramUrgentEnabled: boolean;
  /** Same never-connected silence rule again. */
  telegramConnected: boolean;
  /** Microsoft Teams toggle (delivery still requires a captured conversation). */
  teamsUrgentEnabled: boolean;
  /** And again. */
  teamsConnected: boolean;
  /** Google Chat toggle. */
  googleChatUrgentEnabled: boolean;
  /** And again. Unlike Teams there is no separate deliverable state: a
   * Chat app that is a member of a space can always post into it. */
  googleChatConnected: boolean;
  emailUrgentEnabled: boolean;
  emailDigestEnabled: boolean;
  dashboardEnabled: boolean;
  unsubscribed: boolean;
  /** Per-event-category filters (see lib/notifications/categories.ts). */
  categories: CategoryPreferenceFlags;
  /**
   * How a contact-scoped alert was routed, when a contact was supplied.
   * Null when the caller passed none (the business-level alerts).
   */
  routing: ContactOwnerTarget | null;
};

/**
 * Resolve "where do owner alerts go?" using per-business preferences first,
 * then the business's onboarding email, then env-level operator fallbacks.
 *
 * When `contactE164` names the contact the alert is ABOUT, the resolved
 * phone (and the email, when the roster row has one) is redirected to the
 * teammate who owns that contact, see
 * supabase/functions/_shared/contact_owner_target.ts for the ladder. Owned-lead
 * pages stay blind to per-employee availability flags (stewardship). Unowned
 * team broadcasts apply time off and weekly schedule after the lead-type
 * filter. Business-level alerts pass no contact and are unaffected.
 *
 * Falls back gracefully on DB errors, we never want to silently drop an
 * urgent alert because preferences couldn't be read. The caller still gets
 * a result with the operator-level fallbacks active.
 *
 * Note the per-business toggles below still apply to a redirected page: the
 * `notification_preferences` row has no per-employee dimension, so switching
 * `sms_urgent` off is the BUSINESS's kill switch and silences the teammate's
 * page too. That is deliberate; do not invent a dimension the table cannot
 * express.
 */
export async function resolveNotificationTargets(
  businessId: string,
  contactE164?: string | null,
  /** Lead type used to narrow an unowned-lead broadcast. See DispatchInput. */
  leadTag?: string | null
): Promise<ResolvedTargets> {
  const fallbackEmail = process.env.ADMIN_EMAIL?.trim() || null;
  const fallbackPhone = coerceOwnerPhoneToE164(process.env.TELNYX_OWNER_PHONE);
  let storedAlertEmail: unknown = null;
  let prefsPhone: string | null = null;
  let smsUrgent = true;
  let optOutSmsAlerts = true;
  let whatsappUrgent = true;
  // Reroute preference defaults OFF (fail toward delivering on both
  // channels), unlike the channel toggles above which fail toward on.
  let whatsappReplacesSms = false;
  let slackUrgent = true;
  let pushUrgent = true;
  let pushReplacesSms = false;
  let telegramUrgent = true;
  let teamsUrgent = true;
  let googleChatUrgent = true;
  let emailUrgent = true;
  let emailDigest = true;
  let dashboardAlerts = true;
  let unsubscribed = false;
  let ownerEmail: string | null = null;
  // Category filters default ON (fail toward delivering) so a prefs read
  // hiccup can never silently drop an urgent alert.
  let categories: CategoryPreferenceFlags = {
    category_leads: true,
    category_team: true,
    category_system: true
  };

  try {
    const prefs = await getOrCreateNotificationPreferences(businessId);
    storedAlertEmail = prefs.alert_email;
    // Normalize to E.164 at READ time, not just at save time: rows written
    // before the preferences route validated (observed live: Amy's
    // "6025550122", saved June 2026, failed its first urgent SMS with Telnyx
    // 40310 "Invalid 'to' address" a month later) must still deliver.
    // NANP coercion only, a bare 10-digit number becomes +1XXXXXXXXXX; an
    // ambiguous value we can't safely coerce is treated as no phone (the
    // dispatch writes an honest `skipped: no_phone` row) rather than sent to
    // Telnyx to fail.
    const rawPrefsPhone = prefs.phone_number?.trim() || null;
    prefsPhone = coerceOwnerPhoneToE164(rawPrefsPhone);
    if (rawPrefsPhone && !prefsPhone) {
      logger.warn("resolveNotificationTargets: stored alert phone is not coercible to E.164", {
        businessId
      });
    }
    smsUrgent = prefs.sms_urgent;
    // ?? true: rows read before the 20261123221055 migration keep texting
    // the owner about opt-outs.
    optOutSmsAlerts = prefs.opt_out_sms_alerts ?? true;
    // ?? true: rows read before the 20260811210000 migration keep the
    // channel on (delivery still requires a connected integration).
    whatsappUrgent = prefs.whatsapp_urgent ?? true;
    // ?? false: rows read before 20260822125053 keep SMS delivery unchanged.
    whatsappReplacesSms = prefs.whatsapp_replaces_sms ?? false;
    // ?? true: rows read before 20260822113305, same posture.
    slackUrgent = prefs.slack_urgent ?? true;
    // ?? true: rows read before 20260829044308, same posture.
    pushUrgent = prefs.push_urgent ?? true;
    // === true, never truthiness: the column is tri-state and NULL means
    // undecided, which must behave as "keep texting" until something decides.
    pushReplacesSms = prefs.push_replaces_sms === true;
    telegramUrgent = prefs.telegram_urgent ?? true;
    teamsUrgent = prefs.teams_urgent ?? true;
    googleChatUrgent = prefs.google_chat_urgent ?? true;
    emailUrgent = prefs.email_urgent;
    emailDigest = prefs.email_digest;
    dashboardAlerts = prefs.dashboard_alerts;
    unsubscribed = prefs.unsubscribed_at !== null;
    categories = {
      // ?? true: rows read before the 20260823000000 migration ran (or
      // stale PostgREST schema cache) simply keep every category on.
      category_leads: prefs.category_leads ?? true,
      category_team: prefs.category_team ?? true,
      category_system: prefs.category_system ?? true
    };
  } catch (err) {
    logger.warn("resolveNotificationTargets: preferences lookup failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }

  let hipaaMode: boolean | undefined;
  try {
    const business = await getBusiness(businessId);
    ownerEmail = business?.owner_email?.trim() || null;
    // Definite boolean only when a row actually came back. getBusiness
    // swallows its errors and returns null, so `business?.hipaa_mode === true`
    // would quietly turn a failed read into "not HIPAA" and send content: the
    // null case has to stay UNKNOWN for the fail-closed default to mean
    // anything. The catch below covers a genuine throw the same way.
    hipaaMode = business ? business.hipaa_mode === true : undefined;
  } catch (err) {
    logger.warn("resolveNotificationTargets: business lookup failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }

  // "Has this business ever connected WhatsApp?", the public read, because
  // this is an existence check and never needs the encrypted access token.
  // Two verdicts from one lookup, with DELIBERATELY OPPOSITE failure
  // directions: `connected` decides whether to write a row at all (fails
  // toward true: better a noisy honest skip than silence for a tenant who
  // really is connected), while `deliverable` decides whether to suppress
  // the SMS leg (fails toward false: never trade a working channel for an
  // uncertain one).
  let whatsappConnected = true;
  let whatsappDeliverable = false;
  try {
    const waConnection = await getPublicWhatsAppConnection(businessId);
    whatsappConnected = waConnection !== null;
    whatsappDeliverable = waConnection?.is_active === true;
  } catch (err) {
    logger.warn("resolveNotificationTargets: whatsapp connection lookup failed", {
      businessId,
      error: err instanceof Error ? err.message : String(err)
    });
  }

  // Same question for Slack (fails toward connected inside the helper).
  const slackState = await slackAlertTargetState(businessId);

  // And for push (also fails toward connected inside the helper).
  const pushState = await pushTargetState(businessId);
  const telegramState = await telegramAlertTargetState(businessId);
  const teamsState = await teamsAlertTargetState(businessId);
  const googleChatConnected = await googleChatConnectedState(businessId);

  const ownerAlertEmails = resolveOwnerAlertEmails({
    alertEmail: storedAlertEmail,
    ownerEmail,
    fallbackEmail
  });
  const ownerAlertPhone = prefsPhone ?? fallbackPhone;

  // Contact-scoped alerts belong to whoever owns the lead. Wrapped like the
  // two lookups above: resolveContactOwnerTarget never throws, but building
  // the service client can, and an alert must never be lost because we could
  // not work out who to redirect it to. Degrades to the business owner.
  let routing: ContactOwnerTarget | null = null;
  if (contactE164) {
    try {
      const db = await createSupabaseServiceClient();
      routing = await resolveContactOwnerTarget(db, businessId, contactE164, leadTag);
    } catch (err) {
      logger.warn("resolveNotificationTargets: contact-owner lookup failed", {
        businessId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }
  const redirected = routing?.target === "contact_owner";
  const primaryPhone = redirected ? routing!.phone : ownerAlertPhone;
  // Every phone the SMS leg should reach. One entry for the ordinary owner or
  // contact-owner case; the whole tagged roster when nobody owns the lead.
  // `phone` stays the FIRST of these so the per-channel skip rows, the
  // WhatsApp leg, and every existing caller keep reading one recipient.
  const phones =
    routing?.target === "team_broadcast"
      ? routing.team.map((m) => m.phone)
      : primaryPhone
        ? [primaryPhone]
        : [];
  // Email redirects only when the roster row actually has an address;
  // otherwise it stays with the owner so a redirected alert keeps a second
  // delivery path (see contact_owner_target's emailTarget).
  const emails = alertDeliveryEmails(ownerAlertEmails, routing);

  return {
    phones,
    hipaaMode,
    emails,
    email: emails[0] ?? null,
    ownerEmail,
    phone: phones[0] ?? null,
    routing,
    smsUrgentEnabled: smsUrgent,
    optOutSmsAlerts,
    whatsappUrgentEnabled: whatsappUrgent,
    whatsappReplacesSms,
    whatsappDeliverable,
    whatsappConnected,
    slackUrgentEnabled: slackUrgent,
    slackConnected: slackState.connected,
    pushUrgentEnabled: pushUrgent,
    pushConnected: pushState.connected,
    pushReplacesSms,
    pushDeliverable: pushState.deliverable,
    telegramUrgentEnabled: telegramUrgent,
    telegramConnected: telegramState.connected,
    teamsUrgentEnabled: teamsUrgent,
    teamsConnected: teamsState.connected,
    googleChatUrgentEnabled: googleChatUrgent,
    googleChatConnected,
    emailUrgentEnabled: emailUrgent,
    emailDigestEnabled: emailDigest,
    dashboardEnabled: dashboardAlerts,
    unsubscribed,
    categories
  };
}

async function recordRow(
  businessId: string,
  channel: NotificationDeliveryChannel,
  status: NotificationStatus,
  summary: string,
  kind: NotificationKind,
  payload: Record<string, unknown>,
  reason?: string,
  /**
   * Caller-supplied row id. Only the push leg passes one: the service worker
   * posts this id back as the click receipt, so it must be known BEFORE the
   * send rather than minted here.
   */
  id: string = randomUUID()
): Promise<DispatchChannelResult> {
  try {
    await insertNotification({
      id,
      business_id: businessId,
      delivery_channel: channel,
      status,
      kind,
      summary,
      payload: reason ? { ...payload, reason } : payload
    } as Parameters<typeof insertNotification>[0]);
  } catch (err) {
    logger.warn("notifications.dispatch: failed to insert history row", {
      businessId,
      channel,
      status,
      error: err instanceof Error ? err.message : String(err)
    });
  }
  return { channel, status, reason, notificationId: id };
}

/**
 * Send urgent owner alerts across the configured channels and write a
 * `notifications` row for every channel attempted.
 */
/**
 * The urgent-alert flood cap: how many SENT alerts about one contact fit in
 * the window before further ones are skipped. Exported so tests pin the
 * policy numbers rather than restating them.
 */
export const URGENT_ALERT_COOLDOWN_WINDOW_MS = 30 * 60 * 1000;

/**
 * Backstop only. It was 2, which is what silently ate the THIRD alert about
 * a lead sitting on a Zoom waiting for an owner who never joined (KYP Ads,
 * 2026-08-24): three alerts in twelve minutes, each saying something new and
 * more urgent than the last, and the one that finally said "urgently" and
 * "ASAP" reached nobody on any channel.
 *
 * A count cannot tell a flood from an escalation, so the duplicate check
 * below does that job and this is only the last line of defence against a
 * runaway loop. Six still cuts the incident it was built for (seventeen
 * identical alerts in ten minutes) well before it becomes seventeen.
 */
export const URGENT_ALERT_COOLDOWN_MAX = 6;

/**
 * How alike two alerts must be before the newer one is treated as a repeat.
 * High on purpose: a bot loop restates itself almost verbatim, while a real
 * escalation changes its words as the situation changes.
 */
export const URGENT_ALERT_DUPLICATE_SIMILARITY = 0.9;

/**
 * Jaccard overlap of two alert summaries' word sets, 0 to 1.
 *
 * Word-set rather than string equality because a looping alert often carries
 * one varying fragment (a timestamp, a quoted reply) inside otherwise
 * identical copy, and exact matching would let all seventeen through.
 * Punctuation and case are stripped so "James has NOT joined!" and "james
 * has not joined" are the same alert.
 */
export function alertSummarySimilarity(a: string, b: string): number {
  const words = (text: string) =>
    new Set(
      text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .split(/\s+/)
        .filter(Boolean)
    );
  const left = words(a);
  const right = words(b);
  if (left.size === 0 || right.size === 0) return left.size === right.size ? 1 : 0;
  let shared = 0;
  for (const w of left) if (right.has(w)) shared += 1;
  return shared / (left.size + right.size - shared);
}

export async function dispatchUrgentNotification(
  input: DispatchInput
): Promise<DispatchResult> {
  const targets = await resolveNotificationTargets(
    input.businessId,
    input.contactE164,
    input.leadTag
  );
  if (input.emailAndDashboardOnly === true) {
    targets.phones = [];
    targets.phone = null;
    targets.smsUrgentEnabled = false;
    targets.whatsappUrgentEnabled = false;
    targets.slackUrgentEnabled = false;
    targets.pushUrgentEnabled = false;
    targets.telegramUrgentEnabled = false;
    targets.teamsUrgentEnabled = false;
    targets.googleChatUrgentEnabled = false;
  }
  // Strip trailing slash for parity with the Edge-function helpers and to
  // avoid `https://example.com//dashboard` / `//api/...` if the env var was
  // set with a stray slash.
  const appUrl = (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
  // Where this alert's links point. `/dashboard` unless the caller named a
  // deeper destination: an alert that asks for one specific action should
  // land on the screen that performs it, and the button, the fallback link,
  // and the SMS link must not disagree about where that is.
  // HIPAA lane: every channel below hands content to a vendor that cannot
  // hold PHI (Resend has no BAA, Meta and Slack are third-party, and Telnyx
  // SMS rides the narrow conduit exception). When on, the alert degrades to a
  // doorbell and the real content is read back from the dashboard instead.
  const phiFree = notificationMustBePhiFree(targets.hipaaMode)
    ? phiFreeNotificationCopy(`${appUrl}/dashboard`)
    : null;
  // The deep link is itself a disclosure: callers pass paths like
  // `/dashboard/customers/%2B15551234567`, and a patient's phone number is an
  // identifier. A HIPAA alert points at the plain dashboard so neither the
  // email button nor the SMS link carries one.
  const dashboardUrl = phiFree
    ? `${appUrl}/dashboard`
    : `${appUrl}${input.ctaPath ?? "/dashboard"}`;
  // Every channel below (SMS, email, push, dashboard, and the chat apps)
  // sends this text. A flow reason code must not survive onto any of them.
  const summary = guardOwnerFacingAlertText(input.summary);
  const smsBody = guardOwnerAlertField(input.smsBody);
  const emailBody = guardOwnerAlertField(input.emailBody);
  const emailSubject = guardOwnerAlertField(input.emailSubject);
  const emailHeading = guardOwnerAlertField(input.emailHeading);
  const kind = input.kind;
  const payload: Record<string, unknown> = {
    summary,
    ...(input.payload ?? {}),
    // The contact this alert is ABOUT (not who receives it) plus a
    // per-dispatch id. Together they are what countRecentNotificationsAbout
    // keys the cooldown below on: about_e164 selects the rows, dispatch_id
    // collapses this dispatch's one-row-per-channel fan-out to one event.
    ...(input.contactE164 ? { about_e164: input.contactE164 } : {}),
    dispatch_id: randomUUID(),
    // Why this alert reached whoever it reached, mirrors the
    // notify_lead_owner step's target/matched_by so run history and the
    // dashboard can both explain a recipient.
    ...(targets.routing
      ? {
          routed_to: targets.routing.target,
          routed_member_id: targets.routing.memberId,
          routed_member_name: targets.routing.memberName,
          matched_by: targets.routing.matchedBy,
          routing_reason: targets.routing.reason
        }
      : {})
  };
  const results: DispatchChannelResult[] = [];

  // Per-contact flood cooldown (Amy Laidlaw, 2026-08-07): a bot-vs-bot SMS
  // loop fired notify_team once per lap, seventeen "[Coworker] Follow up
  // with Aaron" alerts in ten minutes, each by SMS AND email. Alerts about
  // one contact are capped: once URGENT_ALERT_COOLDOWN_MAX have been sent
  // about the same number inside the window, further ones write skipped
  // history rows and deliver nothing. Two legitimate alerts about the same
  // person in half an hour still land; the third-plus is a flood by any
  // cause. Only alerts that name a contact are gated (a business-wide alert
  // has no about_e164 to key on), and a failed count fails open to sending:
  // this gate must never be the reason an owner missed a real emergency.
  if (input.contactE164) {
    let recent: { events: number; summaries: string[] } = { events: 0, summaries: [] };
    try {
      recent = await listRecentAlertsAbout(
        input.businessId,
        kind,
        input.contactE164,
        URGENT_ALERT_COOLDOWN_WINDOW_MS
      );
    } catch (err) {
      logger.warn("notifications.dispatch: cooldown read failed, sending anyway", {
        businessId: input.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
    // A repeat is the actual flood signal. A loop restates itself; a real
    // escalation says something new each time, so it is never squashed here
    // however fast it arrives.
    const duplicateOf = recent.summaries.find(
      (previous) =>
        alertSummarySimilarity(previous, summary) >= URGENT_ALERT_DUPLICATE_SIMILARITY
    );
    const reason = duplicateOf
      ? "contact_alert_duplicate"
      : recent.events >= URGENT_ALERT_COOLDOWN_MAX
        ? "contact_alert_cooldown"
        : null;
    if (reason) {
      // The dashboard is NEVER gated: it makes no noise, it is the record of
      // what happened, and suppressing it is what made the eaten alert
      // invisible after the fact as well as at the time.
      const gatedChannels = (
        ["email", "sms", "whatsapp", "slack", "telegram", "teams", "google_chat", "push"] as const
      ).filter(
        (channel) =>
          (channel !== "whatsapp" || targets.whatsappConnected) &&
          (channel !== "slack" || targets.slackConnected) &&
          (channel !== "telegram" || targets.telegramConnected) &&
          (channel !== "teams" || targets.teamsConnected) &&
          (channel !== "google_chat" || targets.googleChatConnected) &&
          (channel !== "push" || targets.pushConnected)
      );
      // Every row of a suppressed dispatch is stamped so the backstop count
      // cannot see it. Without this the dashboard row, which IS genuinely
      // sent, counts as an alert event, and a burst of squashed repeats
      // would burn the budget and mute the next real escalation: exactly
      // the failure this gate was rewritten to prevent. Bugbot, PR #1617.
      const suppressedPayload = { ...payload, suppressed: reason };
      results.push(
        await recordRow(input.businessId, "dashboard", "sent", summary, kind, suppressedPayload)
      );
      for (const channel of gatedChannels) {
        results.push(
          await recordRow(
            input.businessId,
            channel,
            "skipped",
            summary,
            kind,
            suppressedPayload,
            reason
          )
        );
      }
      logger.warn("notifications.dispatch: contact alert suppressed", {
        businessId: input.businessId,
        kind,
        aboutE164: input.contactE164,
        reason,
        recentEvents: recent.events
      });
      return { results };
    }
  }

  // Category gate (BizBlasts-style per-event-type prefs): when the owner
  // switched this event's category off, no channel fires, but every channel
  // still gets a `skipped` history row so the dashboard list reflects what
  // was suppressed and why. "general" is never gated. WhatsApp is excluded
  // for a business that never connected it: an unavailable channel has
  // nothing to report about a suppressed alert.
  const category = resolveNotificationCategory(kind);
  if (!notificationCategoryEnabled(category, targets.categories)) {
    const reason = `category_${category}_disabled`;
    const gatedChannels = (
      [
        "dashboard",
        "email",
        "sms",
        "whatsapp",
        "slack",
        "telegram",
        "teams",
        "google_chat",
        "push"
      ] as const
    ).filter(
      (channel) =>
        (channel !== "whatsapp" || targets.whatsappConnected) &&
        (channel !== "slack" || targets.slackConnected) &&
          (channel !== "telegram" || targets.telegramConnected) &&
          (channel !== "teams" || targets.teamsConnected) &&
          (channel !== "google_chat" || targets.googleChatConnected) &&
          (channel !== "push" || targets.pushConnected)
    );
    for (const channel of gatedChannels) {
      results.push(
        await recordRow(input.businessId, channel, "skipped", summary, kind, payload, reason)
      );
    }
    return { results };
  }

  // Dashboard only: the first knowledge-contradiction sweep writes the
  // notification the owner sees in the dashboard and does not text,
  // email, or ping any other channel. No skipped rows for the channels
  // that were never in play.
  if (input.dashboardOnly === true) { // pragma: allowlist secret
    if (targets.dashboardEnabled && !targets.unsubscribed) {
      results.push(await recordRow(input.businessId, "dashboard", "sent", summary, kind, payload));
      return { results };
    }
    const reason = targets.unsubscribed ? "unsubscribed" : "dashboard_alerts_disabled";
    results.push(
      await recordRow(
        input.businessId,
        "dashboard",
        "skipped",
        summary,
        kind,
        payload,
        reason
      )
    );
    // A skipped dashboard row was not delivered. Throwing keeps the
    // sweep from stamping alerted_at, so a later run can still send
    // SMS or email once this is no longer the first sweep.
    throw new Error(`dashboard_only_not_delivered:${reason}`);
  }

  // 1) Dashboard channel, only suppressed if the toggle is off (or unsubscribed-from-all).
  if (targets.dashboardEnabled && !targets.unsubscribed) {
    results.push(
      await recordRow(input.businessId, "dashboard", "sent", summary, kind, payload)
    );
  } else {
    results.push(
      await recordRow(
        input.businessId,
        "dashboard",
        "skipped",
        summary,
        kind,
        payload,
        targets.unsubscribed ? "unsubscribed" : "dashboard_alerts_disabled"
      )
    );
  }

  // 2) Email channel. One send per address so a bad mailbox cannot
  // swallow the rest of the list, and each receipt stays attributable.
  // The send itself is a local leg so the SMS section below can re-run it
  // as the forced fallback when the monthly SMS cap refuses the text for
  // an SMS-only owner (emailUrgent off, not unsubscribed).
  const sendEmailLeg = async (fallbackNote?: string): Promise<void> => {
    const ownerLocale = await resolveOwnerUiLocaleForEmail(alertRecipients[0]);
    const emailCopy = emailMessagesForLocale(ownerLocale);
    // Build off the app origin (not dashboardUrl, which has /dashboard appended)
    // so the link resolves to /api/notifications/unsubscribe, the route the
    // unsubscribe handler is mounted at.
    const unsubscribeUrl = `${appUrl}/api/notifications/unsubscribe?bid=${encodeURIComponent(
      input.businessId
    )}`;
    // Rendered here, not by the caller, because the locale is only known
    // once the recipient is resolved. Explicit fields still win over it.
    // Redacted copy is rebuilt here because the owner's locale is only known
    // once the recipient is resolved. It wins over caller-supplied fields AND
    // the template: an override is a caller convenience, never a way to put
    // patient detail back into a HIPAA tenant's outbound mail.
    const phiFreeEmail = phiFree ? phiFreeNotificationCopy(dashboardUrl, ownerLocale) : null;
    const templated = phiFree ? undefined : input.emailTemplate?.(ownerLocale);
    const subject =
      phiFreeEmail?.emailSubject ??
      emailSubject ??
      templated?.subject ??
      emailCopy.common.urgentSubject.replace("{summary}", summary);
    const body =
      (phiFreeEmail?.emailBody ??
        emailBody ??
        templated?.body ??
        `${emailCopy.common.urgentBody.replace("{summary}", summary)}\n\nView details: ${dashboardUrl}`) +
      (fallbackNote ? `\n\n${fallbackNote}` : "");
    const bodyParagraphs = body.split(/\n\n+/).filter(Boolean);
    // A template may carry its own destination, but an explicit ctaPath wins:
    // it is the one the SMS link and the fallback link already used, and a
    // button pointing somewhere the other two do not is worse than either.
    const ctaHref =
      !input.ctaPath && templated?.ctaPath ? `${appUrl}${templated.ctaPath}` : dashboardUrl;
    for (const recipient of alertRecipients) {
      const html = buildBrandedEmailHtml({
        siteUrl: appUrl,
        documentTitle: subject,
        // Falling back to the subject keeps every existing alert byte-identical.
        heading: phiFreeEmail?.emailHeading ?? emailHeading ?? templated?.heading ?? subject,
        bodyBlocks: bodyParagraphs.map((t) => ({ kind: "text" as const, text: t })),
        cta: {
          label: input.ctaLabel ?? templated?.ctaLabel ?? emailCopy.common.openDashboard,
          href: ctaHref
        },
        unsubscribeUrl,
        recipientEmail: recipient
      });
      try {
        // The returned id is the ONLY handle a delivery receipt has on this
        // message. Discarding it (which this call did until 2026-08-26) is what
        // made a bounced alert and a delivered one identical in our records.
        const providerMessageId = await sendOwnerEmail(
          process.env.RESEND_API_KEY ?? "",
          recipient,
          subject,
          { text: body, html, unsubscribeUrl }
        );
        // Never throws; the mail is already gone, so a logging failure must not
        // turn a successful alert into a recorded failure.
        await recordNotificationEmail({
          businessId: input.businessId,
          toEmail: recipient,
          subject,
          bodyText: body,
          providerMessageId,
          fromEmail: process.env.MAILER_EMAIL ?? null
        });
        results.push(
          await recordRow(input.businessId, "email", "sent", summary, kind, {
            ...payload,
            recipient
          })
        );
      } catch (err) {
        logger.warn("notifications.dispatch: email send failed", {
          businessId: input.businessId,
          error: err instanceof Error ? err.message : String(err)
        });
        results.push(
          await recordRow(
            input.businessId,
            "email",
            "failed",
            summary,
            kind,
            { ...payload, recipient },
            err instanceof Error ? err.message : "send_failed"
          )
        );
      }
    }
  };
  // True when the email leg above was skipped only because the owner takes
  // urgent alerts by SMS, so a cap-refused SMS leg can force it back on.
  let emailSkippedUrgentDisabled = false;
  const alertRecipients = targets.emails;
  if (alertRecipients.length === 0) {
    results.push(
      await recordRow(
        input.businessId,
        "email",
        "skipped",
        summary,
        kind,
        payload,
        "no_email"
      )
    );
  } else if (!targets.emailUrgentEnabled || targets.unsubscribed) {
    if (!targets.emailUrgentEnabled && !targets.unsubscribed) {
      emailSkippedUrgentDisabled = true;
    }
    results.push(
      await recordRow(
        input.businessId,
        "email",
        "skipped",
        summary,
        kind,
        { ...payload, recipient: alertRecipients[0] },
        targets.unsubscribed ? "unsubscribed" : "email_urgent_disabled"
      )
    );
  } else {
    await sendEmailLeg();
  }

  // 3) SMS channel.
  if (!targets.phone) {
    results.push(
      await recordRow(input.businessId, "sms", "skipped", summary, kind, payload, "no_phone")
    );
  } else if (!targets.smsUrgentEnabled || targets.unsubscribed) {
    results.push(
      await recordRow(
        input.businessId,
        "sms",
        "skipped",
        summary,
        kind,
        { ...payload, recipient: targets.phone },
        targets.unsubscribed ? "unsubscribed" : "sms_urgent_disabled"
      )
    );
  } else if (kind === "do_not_contact" && targets.optOutSmsAlerts === false) {
    // The owner turned off opt-out texts: silence only this leg, before the
    // push and WhatsApp reroute below, so neither substitutes for the text.
    // The email and dashboard legs above already fired, and the push,
    // WhatsApp, Slack, Telegram and Teams legs below are untouched.
    results.push(
      await recordRow(
        input.businessId,
        "sms",
        "skipped",
        summary,
        kind,
        { ...payload, recipient: targets.phone },
        "opt_out_sms_alerts_disabled"
      )
    );
  } else if (
    targets.pushReplacesSms &&
    // pushDeliverable, NOT pushConnected: the softer flag fails toward TRUE,
    // so suppressing the text on it would leave the owner with no phone
    // channel whenever a read hiccuped. Same distinction, and the same
    // reason, as the WhatsApp arm below.
    targets.pushDeliverable &&
    targets.pushUrgentEnabled &&
    // Never for an alert redirected to ONE teammate's phone: push fans out to
    // every subscribed device for the business and cannot be aimed at the
    // person this text was rerouted to.
    targets.routing?.target !== "contact_owner" &&
    // Never for a whole-team broadcast either, and for a sharper reason than
    // WhatsApp's. Push reaches only the teammates who installed the app; the
    // text reaches every tagged roster phone. Substituting would silence
    // exactly the people who never opted in.
    targets.routing?.target !== "team_broadcast"
  ) {
    results.push(
      await recordRow(
        input.businessId,
        "sms",
        "skipped",
        summary,
        kind,
        { ...payload, recipient: targets.phone },
        "push_preferred"
      )
    );
  } else if (
    targets.whatsappReplacesSms &&
    targets.whatsappDeliverable &&
    targets.whatsappUrgentEnabled &&
    targets.routing?.target !== "contact_owner" &&
    // Never lets a single WhatsApp message stand in for a whole-team
    // broadcast: the preference belongs to the owner's number, and the
    // audience here is every teammate who covers this lead type.
    targets.routing?.target !== "team_broadcast"
  ) {
    // The owner opted to receive this on WhatsApp INSTEAD of SMS. Gated on
    // whatsappDeliverable, NOT whatsappConnected: the latter is true for a
    // row that exists but is inactive or token-lapsed, which deliverWhatsApp
    // refuses with `connection_inactive`, suppressing SMS on that basis
    // would leave the owner with NO phone channel (Bugbot f574b3a4). Never
    // applied to an alert redirected to a teammate's phone either: the
    // preference belongs to the owner's number, and a teammate's number may
    // not have WhatsApp at all. An out-of-window send whose template is
    // still in Meta review records its own honest skip row, so the two rows
    // together always tell the owner what happened.
    results.push(
      await recordRow(
        input.businessId,
        "sms",
        "skipped",
        summary,
        kind,
        { ...payload, recipient: targets.phone },
        "whatsapp_preferred"
      )
    );
  } else {
    // One send per recipient. `phones` holds exactly one entry unless the
    // alert is about a lead nobody owns, in which case it is the lead-type
    // tagged roster and each teammate gets their own send, their own
    // outbound log row, and their own sent/failed notification row. One
    // teammate's failed send must never suppress the rest of the team.
    // A cap-refused send force-enables the email fallback (section 2) once
    // per dispatch, not once per recipient: the cap is per business, so
    // every recipient after the first refuses identically.
    let smsCapEmailFallbackSent = false;
    // The claim affordance goes on ONLY when a team broadcast is about to
    // record a row for the digit to attach to. Inviting "1" on an
    // owner-addressed alert would send it to an unrelated live offer, which
    // is exactly the failure claimable alerts exist to remove. Callers
    // cannot make this call: they do not know how routing will resolve.
    // And only the team-notify kinds invite a claim at all: any other
    // alert about an unowned contact (an opt-out, a bounced email) still
    // broadcasts to the team, but a "1" on it would claim a contact the
    // team must not claim. Computed once, before the send loop, so the
    // claimable-alert record below shares the same decision.
    const claimableAlert =
      CLAIMABLE_ALERT_KINDS.has(kind) && targets.routing?.target === "team_broadcast";
    for (const recipientPhone of targets.phones) {
      // An international owner phone with the alpha profile configured rides
      // the platform's one-way NEWCOWORKER sender (long codes cannot
      // originate international SMS: Telnyx ticket #557577), no-reply line
      // appended since that sender has no inbound path. Env unset = null =
      // today's behavior. Owner alerts only, mirroring the notifications
      // Edge function.
      const alphaProfile = alphaOwnerAlertProfile(smsDestinationCountry(recipientPhone));
      // The summary usually ends with "." and the template appends its own;
      // trim trailing periods so the alert never reads "dashboard.. Details:".
      const alertLine =
        phiFree?.smsBody ??
        smsBody ??
        `New Coworker Alert: ${ownerAlertSentence(summary)} Details: ${dashboardUrl}`; // pragma: allowlist secret
      const claimable =
        claimableAlert
          ? `${alertLine}\nReply 1 to claim, or claim them in the dashboard.`
          : alertLine;
      // Amy-only NEW LEAD / FOLLOW-UP header, decided by the alert's wording.
      const text = applyLeadAlertCategoryHeader(
        input.businessId,
        alphaProfile ? withAlphaNoReplyLine(claimable) : claimable
      );
      try {
        const tenantConfig = await getTelnyxMessagingForBusiness(input.businessId);
        // On the alpha profile the sender IS the profile's alpha identity:
        // swap the profile in and drop the tenant from-number.
        const config = alphaProfile
          ? // rcsAgentId nulled explicitly: the branded RCS agent must never
            // be the sender identity for an alpha-routed alert.
            { ...tenantConfig, messagingProfileId: alphaProfile, fromE164: undefined, rcsAgentId: null }
          : tenantConfig;
        // Owner alerts are METERED like everything else (nothing is exempt,
        // Jul 14 2026 policy) and, since the Nov 6 2026 hard-stop, REFUSED
        // at the monthly cap: reserve mode (the default) holds a slot via
        // try_reserve_sms_outbound_slot, retries once after auto-reload,
        // fires the once-per-window cap alert, and throws "Monthly SMS
        // limit reached". The catch below records that as skipped and
        // force-enables the email fallback for SMS-only owners.
        const { id: telnyxMessageId, channel: sentChannel, chargeId } = await sendTelnyxSms(
          config,
          recipientPhone,
          text,
          {
            meterBusinessId: input.businessId
          }
        );
        // Best-effort durable log so the alert renders in the owner's dashboard
        // Messages thread (merged from sms_outbound_log, see
        // src/lib/db/sms-history.ts). Mirrors the notifications Edge function.
        // A failed insert must not fail the dispatch: the SMS already went out.
        try {
          const db = await createSupabaseServiceClient();
          const { error: logErr } = await db.from("sms_outbound_log").insert({
            business_id: input.businessId,
            to_e164: recipientPhone,
            from_e164: config.fromE164 ?? null,
            body: text,
            source: "owner_alert",
            run_id: null,
            flow_id: null,
            telnyx_message_id: telnyxMessageId,
            channel: sentChannel,
            ...(chargeId ? { meter_charge_id: chargeId } : {})
          });
          if (logErr) {
            logger.warn("notifications.dispatch: owner_alert outbound log insert failed", {
              businessId: input.businessId,
              error: logErr.message
            });
          }
        } catch (logCatchErr) {
          logger.warn("notifications.dispatch: owner_alert outbound log insert threw", {
            businessId: input.businessId,
            error: logCatchErr instanceof Error ? logCatchErr.message : String(logCatchErr)
          });
        }
        results.push(
          await recordRow(input.businessId, "sms", "sent", summary, kind, {
            ...payload,
            recipient: recipientPhone
          })
        );
      } catch (err) {
        logger.warn("notifications.dispatch: sms send failed", {
          businessId: input.businessId,
          error: err instanceof Error ? err.message : String(err)
        });
        if (err instanceof Error && err.message === MONTHLY_SMS_LIMIT_MESSAGE) {
          // A refused SMS leg is a decision, not a fault: "skipped" so it
          // never trips alert_delivery_failed system errors. The other
          // channels still deliver, and an SMS-only owner gets this alert
          // by email (once per dispatch) with the cap explanation.
          results.push(
            await recordRow(
              input.businessId,
              "sms",
              "skipped",
              summary,
              kind,
              { ...payload, recipient: recipientPhone },
              "monthly_sms_limit"
            )
          );
          if (emailSkippedUrgentDisabled && !smsCapEmailFallbackSent) {
            smsCapEmailFallbackSent = true;
            await sendEmailLeg(MONTHLY_SMS_LIMIT_FALLBACK_NOTE);
          }
        } else {
          results.push(
            await recordRow(
              input.businessId,
              "sms",
              "failed",
              summary,
              kind,
              { ...payload, recipient: recipientPhone },
              err instanceof Error ? err.message : "send_failed"
            )
          );
        }
      }
    }
    // Make the broadcast claimable by text. Teammates reply "1" to team texts
    // out of habit (every other one ends in "Reply 1 to claim"), and without
    // a record that digit resolves against some unrelated older offer. Only
    // a real team broadcast of a claimable kind gets one: an owner-addressed
    // alert has nobody to race, and a non-team-notify broadcast (an opt-out,
    // a bounced email) names a contact the team must not claim. Never
    // throws, so a bookkeeping failure cannot cost the alert that already
    // went out.
    if (claimableAlert) {
      try {
        const db = await createSupabaseServiceClient();
        await recordUnownedLeadAlert(db, {
          businessId: input.businessId,
          leadE164: input.contactE164,
          leadLabel: input.leadLabel ?? null,
          recipients: targets.phones,
          nowMs: Date.now()
        });
      } catch (err) {
        logger.warn("notifications.dispatch: claimable alert record failed", {
          businessId: input.businessId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
  }

  // 4) WhatsApp channel. A business that NEVER connected WhatsApp records
  // NOTHING here: every alert used to write a `skipped: not_connected` row,
  // which for the (majority) never-connected tenants was 1-2 rows of pure
  // noise per event, forever (Amy's Jul 31 list was the trigger). An
  // INACTIVE/expired connection still records an honest skip row: that one
  // is owner-actionable. Out-of-window sends ride the owner-alert utility
  // template; a template still in Meta review is likewise recorded as
  // skipped, never failed.
  //
  // The connection check is the OUTERMOST gate on purpose. It used to sit
  // below the no-phone / toggle-off branches, so a never-connected tenant
  // still collected `no_phone` and `whatsapp_urgent_disabled` rows, the
  // same noise, arriving through a different door.
  if (!targets.whatsappConnected) {
    // Not applicable to this business: no row, no delivery attempt.
  } else if (targets.routing?.target === "team_broadcast") {
    // An unowned-lead broadcast is many recipients; this leg is single
    // recipient and owner-shaped (it reads the OWNER's language preference
    // and rides the owner-alert template). WhatsApping only the first
    // teammate would deliver to an arbitrary subset of the audience, so the
    // whole team takes the SMS above and this channel sits out. No row, same
    // reasoning as the never-connected case: not a WhatsApp-shaped event.
  } else if (!targets.phone) {
    results.push(
      await recordRow(input.businessId, "whatsapp", "skipped", summary, kind, payload, "no_phone")
    );
  } else if (!targets.whatsappUrgentEnabled || targets.unsubscribed) {
    results.push(
      await recordRow(
        input.businessId,
        "whatsapp",
        "skipped",
        summary,
        kind,
        { ...payload, recipient: targets.phone },
        targets.unsubscribed ? "unsubscribed" : "whatsapp_urgent_disabled"
      )
    );
  } else {
    // The summary usually ends with "." and the template appends its own;
    // trim trailing periods so the alert never reads "dashboard.. Details:".
    const text =
      phiFree?.smsBody ??
      smsBody ??
      `New Coworker Alert: ${ownerAlertSentence(summary)} Details: ${dashboardUrl}`; // pragma: allowlist secret
    try {
      // Owner alerts follow the owner's saved UI language, keyed to the
      // OWNER login email (a custom alert_email may be someone else's).
      const whatsappLocaleEmail = targets.ownerEmail ?? targets.email;
      const delivered = await deliverWhatsApp({
        businessId: input.businessId,
        to: targets.phone,
        text,
        audience: "owner",
        language: whatsappLocaleEmail
          ? await resolveOwnerUiLocaleForEmail(whatsappLocaleEmail)
          : "en"
      });
      if (delivered.ok) {
        results.push(
          await recordRow(input.businessId, "whatsapp", "sent", summary, kind, {
            ...payload,
            recipient: targets.phone,
            via: delivered.via,
            // `sent` here means Meta ACCEPTED it, which is not delivery. The
            // wamid is the only handle the failure receipt has on this row,
            // and markWhatsAppAlertUndelivered uses it to come back and
            // correct the status when Meta drops the message. Without it a
            // dropped alert stays recorded as delivered forever.
            ...(delivered.messageId ? { wamid: delivered.messageId } : {})
          })
        );
      } else if (delivered.reason === "not_connected") {
        // Never connected: the channel is not applicable, no row (see the
        // section comment above).
      } else {
        results.push(
          await recordRow(
            input.businessId,
            "whatsapp",
            delivered.reason === "send_failed" ? "failed" : "skipped",
            summary,
            kind,
            { ...payload, recipient: targets.phone },
            delivered.reason
          )
        );
      }
    } catch (err) {
      logger.warn("notifications.dispatch: whatsapp send failed", {
        businessId: input.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
      results.push(
        await recordRow(
          input.businessId,
          "whatsapp",
          "failed",
          summary,
          kind,
          { ...payload, recipient: targets.phone },
          err instanceof Error ? err.message : "send_failed"
        )
      );
    }
  }

  // 5) Slack channel. Same never-connected silence rule as WhatsApp: a
  // business that never connected Slack records NOTHING here. A connected
  // workspace with a problem (uninstalled, no channel picked, tier) records
  // an honest owner-actionable skip row. Delivery details (tier re-check,
  // channel resolution, the actual post) live in deliverSlackAlert.
  if (!targets.slackConnected) {
    // Not applicable to this business: no row, no delivery attempt.
  } else if (!targets.slackUrgentEnabled || targets.unsubscribed) {
    results.push(
      await recordRow(
        input.businessId,
        "slack",
        "skipped",
        summary,
        kind,
        payload,
        targets.unsubscribed ? "unsubscribed" : "slack_urgent_disabled"
      )
    );
  } else {
    const text =
      phiFree?.smsBody ??
      smsBody ??
      `New Coworker Alert: ${ownerAlertSentence(summary)} Details: ${dashboardUrl}`; // pragma: allowlist secret
    try {
      const delivered = await deliverSlackAlert({
        businessId: input.businessId,
        text,
        blocks: buildSlackAlertBlocks({
          summary: phiFree?.summary ?? summary,
          detailsUrl: dashboardUrl
        })
      });
      if (delivered.ok) {
        results.push(
          await recordRow(input.businessId, "slack", "sent", summary, kind, {
            ...payload,
            recipient: delivered.channelName
              ? `#${delivered.channelName}`
              : delivered.channelId
          })
        );
      } else if (delivered.reason === "not_connected") {
        // Raced a disconnect since the existence check: treat as never
        // connected, no row (see the section comment above).
      } else {
        results.push(
          await recordRow(
            input.businessId,
            "slack",
            delivered.reason === "send_failed" ? "failed" : "skipped",
            summary,
            kind,
            payload,
            delivered.detail ? `${delivered.reason}:${delivered.detail}` : delivered.reason
          )
        );
      }
    } catch (err) {
      logger.warn("notifications.dispatch: slack send failed", {
        businessId: input.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
      results.push(
        await recordRow(
          input.businessId,
          "slack",
          "failed",
          summary,
          kind,
          payload,
          err instanceof Error ? err.message : "send_failed"
        )
      );
    }
  }

  // 6) Telegram. Same never-connected silence rule as WhatsApp and Slack: a
  // business that never connected Telegram records NOTHING here. Delivery
  // details (tier re-check, the actual send) live in deliverTelegramAlert.
  if (!targets.telegramConnected) {
    // Not applicable to this business: no row, no delivery attempt.
  } else if (!targets.telegramUrgentEnabled || targets.unsubscribed) {
    results.push(
      await recordRow(
        input.businessId,
        "telegram",
        "skipped",
        summary,
        kind,
        payload,
        targets.unsubscribed ? "unsubscribed" : "telegram_urgent_disabled"
      )
    );
  } else {
    try {
      const delivered = await deliverTelegramAlert({
        businessId: input.businessId,
        summary: phiFree?.summary ?? summary,
        details: phiFree ? null : (smsBody ?? null),
        detailsUrl: dashboardUrl
      });
      if (delivered.ok) {
        results.push(
          await recordRow(input.businessId, "telegram", "sent", summary, kind, {
            ...payload,
            recipient: delivered.chatId
          })
        );
      } else if (delivered.reason === "not_connected") {
        // Raced a disconnect since the existence check: treat as never
        // connected, no row (see the section comment above).
      } else {
        results.push(
          await recordRow(
            input.businessId,
            "telegram",
            delivered.reason === "send_failed" ? "failed" : "skipped",
            summary,
            kind,
            payload,
            delivered.detail ? `${delivered.reason}:${delivered.detail}` : delivered.reason
          )
        );
      }
    } catch (err) {
      logger.warn("notifications.dispatch: telegram send failed", {
        businessId: input.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
      results.push(
        await recordRow(
          input.businessId,
          "telegram",
          "failed",
          summary,
          kind,
          payload,
          err instanceof Error ? err.message : "send_failed"
        )
      );
    }
  }

  // 7) Microsoft Teams. Same never-connected silence rule. Note the extra
  // state this channel can be in: Teams cannot START a conversation, so a
  // tenant who installed the app but has not messaged it yet is connected
  // with nowhere to deliver, which deliverTeamsAlert reports as
  // `no_alert_target` and is recorded as an honest owner-actionable skip.
  if (!targets.teamsConnected) {
    // Not applicable to this business: no row, no delivery attempt.
  } else if (!targets.teamsUrgentEnabled || targets.unsubscribed) {
    results.push(
      await recordRow(
        input.businessId,
        "teams",
        "skipped",
        summary,
        kind,
        payload,
        targets.unsubscribed ? "unsubscribed" : "teams_urgent_disabled"
      )
    );
  } else {
    try {
      const delivered = await deliverTeamsAlert({
        businessId: input.businessId,
        summary: phiFree?.summary ?? summary,
        details: phiFree ? null : (smsBody ?? null),
        detailsUrl: dashboardUrl
      });
      if (delivered.ok) {
        results.push(
          await recordRow(input.businessId, "teams", "sent", summary, kind, {
            ...payload,
            recipient: delivered.conversationId
          })
        );
      } else if (delivered.reason === "not_connected") {
        // Raced a disconnect since the existence check: treat as never
        // connected, no row.
      } else {
        results.push(
          await recordRow(
            input.businessId,
            "teams",
            delivered.reason === "send_failed" ? "failed" : "skipped",
            summary,
            kind,
            payload,
            delivered.detail ? `${delivered.reason}:${delivered.detail}` : delivered.reason
          )
        );
      }
    } catch (err) {
      logger.warn("notifications.dispatch: teams send failed", {
        businessId: input.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
      results.push(
        await recordRow(
          input.businessId,
          "teams",
          "failed",
          summary,
          kind,
          payload,
          err instanceof Error ? err.message : "send_failed"
        )
      );
    }
  }

  // 8) Google Chat. Same never-connected silence rule.
  //
  // SIMPLER THAN TEAMS despite looking like it, and the difference is worth
  // naming because the leg above is the obvious thing to copy. Teams cannot
  // START a conversation, so it needs a captured conversation reference and
  // has a real "connected with nowhere to deliver" state. A Chat app that is
  // a member of a space can post into it whenever, and for this channel the
  // space IS the connection, so connected and deliverable are one thing.
  //
  // `not_configured` is OUR missing service account rather than anything the
  // tenant did, and it is recorded rather than swallowed: an owner who
  // connected a space and hears nothing deserves a row that says why, even
  // though the row is really addressed to us.
  if (!targets.googleChatConnected) {
    // Not applicable to this business: no row, no delivery attempt.
  } else if (!targets.googleChatUrgentEnabled || targets.unsubscribed) {
    results.push(
      await recordRow(
        input.businessId,
        "google_chat",
        "skipped",
        summary,
        kind,
        payload,
        targets.unsubscribed ? "unsubscribed" : "google_chat_urgent_disabled"
      )
    );
  } else {
    try {
      const delivered = await deliverGoogleChatAlert({
        businessId: input.businessId,
        summary: phiFree?.summary ?? summary,
        details: phiFree ? null : (smsBody ?? null),
        detailsUrl: dashboardUrl
      });
      if (delivered.ok) {
        results.push(
          await recordRow(input.businessId, "google_chat", "sent", summary, kind, {
            ...payload,
            recipient: delivered.space
          })
        );
      } else if (delivered.reason === "not_connected") {
        // Raced a disconnect since the existence check: treat as never
        // connected, no row.
      } else {
        results.push(
          await recordRow(
            input.businessId,
            "google_chat",
            delivered.reason === "send_failed" ? "failed" : "skipped",
            summary,
            kind,
            payload,
            delivered.detail ? `${delivered.reason}:${delivered.detail}` : delivered.reason
          )
        );
      }
    } catch (err) {
      logger.warn("notifications.dispatch: google chat send failed", {
        businessId: input.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
      results.push(
        await recordRow(
          input.businessId,
          "google_chat",
          "failed",
          summary,
          kind,
          payload,
          err instanceof Error ? err.message : "send_failed"
        )
      );
    }
  }

  // 9) Web Push. Same never-connected silence rule as WhatsApp and Slack: a
  // business that has never subscribed a device records NOTHING here.
  //
  // TWO DELIBERATE DIVERGENCES from the WhatsApp leg above, called out because
  // a reader will expect that shape and not find it.
  //
  //   Push DOES fire on a team_broadcast. WhatsApp sits it out because that
  //   leg is single-recipient and would reach an arbitrary subset of the
  //   roster. deliverPush fans out to every device subscribed for the
  //   business, so sitting out would trade noise for SILENCE, and this
  //   dispatcher's own rule (see DispatchInput.leadTag) is that an unowned
  //   lead degrades to noise, never to silence.
  //
  //   Push has no address branch: no `no_phone`, no `no_email`. Its recipient
  //   is a subscription, not a column on the prefs row, so there is no
  //   "nothing on file" state to skip on.
  if (!targets.pushConnected) {
    // Not applicable to this business: no row, no delivery attempt.
  } else if (!targets.pushUrgentEnabled || targets.unsubscribed) {
    results.push(
      await recordRow(
        input.businessId,
        "push",
        "skipped",
        summary,
        kind,
        payload,
        targets.unsubscribed ? "unsubscribed" : "push_urgent_disabled"
      )
    );
  } else {
    // Minted HERE rather than inside recordRow because the service worker
    // posts it back as the click receipt, so it has to travel WITH the push.
    // tests/notifications-dispatch asserts these two are the same value; if
    // they ever drift, every tap records against nothing and the liveness
    // signal quietly dies.
    const pushNotificationId = randomUUID();
    try {
      // The banner lands on a lock screen, which is at least as exposed as an
      // SMS preview, so it takes the phiFree copy on exactly the same terms as
      // every other leg. The tap target drops the deep link too: a path like
      // /dashboard/customers/%2B15551234567 is itself an identifier.
      const delivered = await deliverPush({
        scope: { businessId: input.businessId },
        title: "New Coworker",
        body: phiFree?.summary ?? trimTrailingChars(summary, "."),
        /**
         * Where the tap lands. An explicit ctaPath wins, but only 5 of the 12
         * callers pass one, and the rest were dropping the owner on the
         * generic dashboard to go find whatever the alert was about.
         *
         * `notificationLink` already answers that question for every kind
         * (the thread, the call, the document, the booking) and is what the
         * dashboard notification list uses to deep-link the very same row, so
         * a push and its row now agree about where the alert happened. It
         * guards its own hrefs against going off-site and falls back to the
         * activity feed for kinds it does not know.
         *
         * HIPAA still overrides both: a path like
         * /dashboard/customers/%2B15551234567 is itself an identifier.
         */
        url: phiFree
          ? "/dashboard"
          : (input.ctaPath ?? notificationLink({ kind, payload }).href),
        notificationId: pushNotificationId
      });

      if (delivered.ok) {
        results.push(
          await recordRow(
            input.businessId,
            "push",
            "sent",
            summary,
            kind,
            {
              ...payload,
              recipient: `${delivered.sent} device(s)`,
              devices_sent: delivered.sent,
              devices_revoked: delivered.revoked
            },
            undefined,
            pushNotificationId
          )
        );
      } else if (delivered.reason === "not_connected") {
        // Raced an unsubscribe since the existence check above: treat as never
        // connected, no row (same as the Slack leg).
      } else {
        // Everything else is a skip EXCEPT a transport failure. In
        // particular `all_expired` is a skip, not a failure: it means the
        // owner uninstalled or cleared their browser, which is a decision
        // rather than a fault, and raising alert_delivery_failed for every
        // cleared browser would page us constantly. The chronic case (a
        // tenant whose only channel has quietly died) is what the
        // channel-liveness sweep exists to catch.
        results.push(
          await recordRow(
            input.businessId,
            "push",
            delivered.reason === "send_failed" ? "failed" : "skipped",
            summary,
            kind,
            payload,
            delivered.detail
              ? `push_${delivered.reason}:${delivered.detail}`
              : `push_${delivered.reason}`,
            pushNotificationId
          )
        );
      }
    } catch (err) {
      logger.warn("notifications.dispatch: push send failed", {
        businessId: input.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
      results.push(
        await recordRow(
          input.businessId,
          "push",
          "failed",
          summary,
          kind,
          payload,
          err instanceof Error ? err.message : "send_failed",
          pushNotificationId
        )
      );
    }
  }

  await reportFailedChannels(input.businessId, kind, summary, results);
  return { results };
}

/**
 * Raise a failed alert delivery onto the admin dashboard's System Errors
 * card (any `system_logs` row at level "error" lands there).
 *
 * Why this exists. Alert-send failures were already RECORDED on the
 * notification row and nothing ever read them, so a tenant whose owner
 * alerts had been failing for weeks looked identical to a healthy one. KYP
 * Ads' team texts had been failing to an unreachable number since late July
 * and surfaced only when a lead sat waiting on a Zoom. Recorded is not the
 * same as noticed.
 *
 * One row per dispatch, not per channel, and only when something actually
 * failed: a `skipped` channel is a decision, not a fault. The message
 * distinguishes a partial failure from an alert that reached NOBODY, which
 * is the one worth waking up for.
 */
export async function reportFailedChannels(
  businessId: string,
  kind: NotificationKind,
  summary: string,
  results: DispatchChannelResult[]
): Promise<void> {
  const failed = results.filter((r) => r.status === "failed");
  if (failed.length === 0) return;
  const delivered = results.filter((r) => r.status === "sent");
  await recordSystemLog({
    businessId,
    level: "error",
    source: "notifications",
    event: "alert_delivery_failed",
    message:
      (delivered.length === 0
        ? "An urgent alert reached NOBODY: "
        : "An urgent alert failed on some channels: ") +
      failed.map((f) => `${f.channel} (${f.reason ?? "no reason given"})`).join(", ") +
      (delivered.length > 0
        ? `. Delivered on ${delivered.map((d) => d.channel).join(", ")}.`
        : "."),
    payload: {
      kind,
      summary,
      failedChannels: failed.map((f) => ({ channel: f.channel, reason: f.reason ?? null })),
      deliveredChannels: delivered.map((d) => d.channel)
    }
  });
}

export type { NotificationRow };
