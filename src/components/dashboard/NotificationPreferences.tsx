"use client";

import { useState, useEffect } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/Button";
import { EmailAddressList } from "@/components/dashboard/EmailAddressList";
import { Input } from "@/components/ui/Input";
import type { NotificationPreferencesRow } from "@/lib/db/notification-preferences";
import { allChannelTogglesOff } from "@/lib/notifications/channel-toggles";
import {
  emailRowsFromStored,
  parseNotificationEmailInput
} from "@/lib/notifications/email-list";
import { smsReachability } from "@/lib/phone/deliverability";

type Props = {
  businessId: string;
  initial: NotificationPreferencesRow;
  /**
   * Whether the business has a WhatsApp integration connected. Gates the
   * "WhatsApp instead of SMS" toggle (the dispatcher ignores the preference
   * without a connection, so the UI disables it rather than pretend).
   */
  whatsappConnected: boolean;
};

function ToggleRow({
  label,
  description,
  checked,
  onChange,
  disabled
}: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="flex items-start gap-3 cursor-pointer group">
      <input
        type="checkbox"
        className="mt-1 rounded border-parchment/30 bg-deep-ink text-signal-teal focus:ring-signal-teal"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        disabled={disabled}
      />
      <span>
        <span className="text-sm font-medium text-parchment block">{label}</span>
        <span className="text-xs text-parchment/45">{description}</span>
      </span>
    </label>
  );
}

export function NotificationPreferences({ businessId, initial, whatsappConnected }: Props) {
  const [smsUrgent, setSmsUrgent] = useState(initial.sms_urgent);
  const [whatsappUrgent, setWhatsappUrgent] = useState(initial.whatsapp_urgent ?? true);
  const [whatsappReplacesSms, setWhatsappReplacesSms] = useState(
    initial.whatsapp_replaces_sms ?? false
  );
  const [slackUrgent, setSlackUrgent] = useState(initial.slack_urgent ?? true);
  const [telegramUrgent, setTelegramUrgent] = useState(initial.telegram_urgent ?? true);
  const [teamsUrgent, setTeamsUrgent] = useState(initial.teams_urgent ?? true);
  const [googleChatUrgent, setGoogleChatUrgent] = useState(initial.google_chat_urgent ?? true);
  const [slackDigest, setSlackDigest] = useState(initial.slack_digest ?? true);
  const [pushUrgent, setPushUrgent] = useState(initial.push_urgent ?? true);
  /**
   * TRI-STATE in the form too, and that is load-bearing.
   *
   * Held as a boolean, an untouched form sent `false` on every save, so
   * changing a phone number or any other toggle silently converted "nobody
   * has decided" into "the owner said no" and locked out the liveness
   * sweep's auto-enable forever. Undecided has to survive a save it was
   * never part of, so null is kept and simply not submitted.
   */
  const [pushReplacesSms, setPushReplacesSms] = useState<boolean | null>(
    initial.push_replaces_sms ?? null
  );
  const [emailDigest, setEmailDigest] = useState(initial.email_digest);
  const [emailDigestWeekly, setEmailDigestWeekly] = useState(initial.email_digest_weekly);
  const [emailMonthlyRecap, setEmailMonthlyRecap] = useState(initial.email_monthly_recap ?? true);
  const [digestCustomerFacingOnly, setDigestCustomerFacingOnly] = useState(
    initial.digest_customer_facing_only ?? false
  );
  const [emailUrgent, setEmailUrgent] = useState(initial.email_urgent);
  const [dashboardAlerts, setDashboardAlerts] = useState(initial.dashboard_alerts);
  const [smsWarmTransfer, setSmsWarmTransfer] = useState(initial.sms_warm_transfer);
  const [imageLimitAlerts, setImageLimitAlerts] = useState(initial.image_limit_alerts);
  const [aiflowFailureAlerts, setAiflowFailureAlerts] = useState(
    initial.aiflow_failure_alerts ?? false
  );
  const [customerReplyAlerts, setCustomerReplyAlerts] = useState(
    initial.customer_reply_alerts ?? false
  );
  const [unassignedBookingAlerts, setUnassignedBookingAlerts] = useState(
    initial.unassigned_booking_alerts ?? true
  );
  const [optOutSmsAlerts, setOptOutSmsAlerts] = useState(initial.opt_out_sms_alerts ?? true);
  const [contradictionAlerts, setContradictionAlerts] = useState(
    initial.knowledge_contradiction_alerts ?? true // pragma: allowlist secret
  );
  const [categoryLeads, setCategoryLeads] = useState(initial.category_leads ?? true);
  const [categoryTeam, setCategoryTeam] = useState(initial.category_team ?? true);
  const [categorySystem, setCategorySystem] = useState(initial.category_system ?? true);
  const [phone, setPhone] = useState(initial.phone_number ?? "");
  const [alertEmails, setAlertEmails] = useState(() => emailRowsFromStored(initial.alert_email));
  const [digestEmailDaily, setDigestEmailDaily] = useState(() =>
    emailRowsFromStored(initial.digest_email_daily)
  );
  const [digestEmailWeekly, setDigestEmailWeekly] = useState(() =>
    emailRowsFromStored(initial.digest_email_weekly)
  );
  const [emailInvalid, setEmailInvalid] = useState({
    alert: false,
    daily: false,
    weekly: false
  });
  const [unsubscribedAt, setUnsubscribedAt] = useState<string | null>(initial.unsubscribed_at);
  const [loading, setLoading] = useState(false);
  const [unsubscribing, setUnsubscribing] = useState(false);
  const [confirmingUnsub, setConfirmingUnsub] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const tDeliverability = useTranslations("dashboard.phoneDeliverability");
  const tPage = useTranslations("dashboard.notificationsPage");

  // The alert phone is exactly the number that silently goes dark when it
  // is outside NANP (our long codes cannot originate international SMS),
  // so warn as the owner types instead of letting the save succeed quietly.
  const phoneReachability = smsReachability(phone);
  const phoneWarning =
    phoneReachability === "mx"
      ? tDeliverability("smsUnreachableMx")
      : phoneReachability === "international"
        ? tDeliverability("smsUnreachable")
        : null;

  useEffect(() => {
    const next = initial;
    void (async () => {
      await Promise.resolve();
      setSmsUrgent(next.sms_urgent);
      setWhatsappUrgent(next.whatsapp_urgent ?? true);
      setWhatsappReplacesSms(next.whatsapp_replaces_sms ?? false);
      setSlackUrgent(next.slack_urgent ?? true);
      setTelegramUrgent(next.telegram_urgent ?? true);
      setTeamsUrgent(next.teams_urgent ?? true);
      setGoogleChatUrgent(next.google_chat_urgent ?? true);
      setSlackDigest(next.slack_digest ?? true);
      setPushUrgent(next.push_urgent ?? true);
      setPushReplacesSms(next.push_replaces_sms ?? null);
      setEmailDigest(next.email_digest);
      setEmailDigestWeekly(next.email_digest_weekly);
      setEmailMonthlyRecap(next.email_monthly_recap ?? true);
      setDigestCustomerFacingOnly(next.digest_customer_facing_only ?? false);
      setEmailUrgent(next.email_urgent);
      setDashboardAlerts(next.dashboard_alerts);
      setSmsWarmTransfer(next.sms_warm_transfer);
      setImageLimitAlerts(next.image_limit_alerts);
      setAiflowFailureAlerts(next.aiflow_failure_alerts ?? false);
      setCustomerReplyAlerts(next.customer_reply_alerts ?? false);
      setUnassignedBookingAlerts(next.unassigned_booking_alerts ?? true);
      setOptOutSmsAlerts(next.opt_out_sms_alerts ?? true);
      setContradictionAlerts(next.knowledge_contradiction_alerts ?? true); // pragma: allowlist secret
      setCategoryLeads(next.category_leads ?? true);
      setCategoryTeam(next.category_team ?? true);
      setCategorySystem(next.category_system ?? true);
      setPhone(next.phone_number ?? "");
      setAlertEmails(emailRowsFromStored(next.alert_email));
      setDigestEmailDaily(emailRowsFromStored(next.digest_email_daily));
      setDigestEmailWeekly(emailRowsFromStored(next.digest_email_weekly));
      setEmailInvalid({ alert: false, daily: false, weekly: false });
      setUnsubscribedAt(next.unsubscribed_at);
    })();
  }, [initial]);

  function applyResponse(prefs: NotificationPreferencesRow) {
    setSmsUrgent(prefs.sms_urgent);
    setWhatsappUrgent(prefs.whatsapp_urgent ?? true);
    setWhatsappReplacesSms(prefs.whatsapp_replaces_sms ?? false);
    setSlackUrgent(prefs.slack_urgent ?? true);
    setTelegramUrgent(prefs.telegram_urgent ?? true);
    setTeamsUrgent(prefs.teams_urgent ?? true);
    setGoogleChatUrgent(prefs.google_chat_urgent ?? true);
    setSlackDigest(prefs.slack_digest ?? true);
    setPushUrgent(prefs.push_urgent ?? true);
    setPushReplacesSms(prefs.push_replaces_sms ?? null);
    setEmailDigest(prefs.email_digest);
    setEmailDigestWeekly(prefs.email_digest_weekly);
    setEmailMonthlyRecap(prefs.email_monthly_recap ?? true);
    setDigestCustomerFacingOnly(prefs.digest_customer_facing_only ?? false);
    setEmailUrgent(prefs.email_urgent);
    setDashboardAlerts(prefs.dashboard_alerts);
    setSmsWarmTransfer(prefs.sms_warm_transfer);
    setImageLimitAlerts(prefs.image_limit_alerts);
    setAiflowFailureAlerts(prefs.aiflow_failure_alerts ?? false);
    setCustomerReplyAlerts(prefs.customer_reply_alerts ?? false);
    setUnassignedBookingAlerts(prefs.unassigned_booking_alerts ?? true);
    setOptOutSmsAlerts(prefs.opt_out_sms_alerts ?? true);
    setContradictionAlerts(prefs.knowledge_contradiction_alerts ?? true); // pragma: allowlist secret
    setCategoryLeads(prefs.category_leads ?? true);
    setCategoryTeam(prefs.category_team ?? true);
    setCategorySystem(prefs.category_system ?? true);
    setPhone(prefs.phone_number ?? "");
    setAlertEmails(emailRowsFromStored(prefs.alert_email));
    setDigestEmailDaily(emailRowsFromStored(prefs.digest_email_daily));
    setDigestEmailWeekly(emailRowsFromStored(prefs.digest_email_weekly));
    setEmailInvalid({ alert: false, daily: false, weekly: false });
    setUnsubscribedAt(prefs.unsubscribed_at);
  }

  async function save() {
    const alertParsed = parseNotificationEmailInput(alertEmails);
    const dailyParsed = parseNotificationEmailInput(digestEmailDaily);
    const weeklyParsed = parseNotificationEmailInput(digestEmailWeekly);
    if (!alertParsed.ok || !dailyParsed.ok || !weeklyParsed.ok) {
      setEmailInvalid({
        alert: !alertParsed.ok,
        daily: !dailyParsed.ok,
        weekly: !weeklyParsed.ok
      });
      setMessage(tPage("invalidEmail"));
      return;
    }
    setEmailInvalid({ alert: false, daily: false, weekly: false });
    setLoading(true);
    setMessage(null);
    try {
      const res = await fetch("/api/notifications/preferences", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          businessId,
          sms_urgent: smsUrgent,
          whatsapp_urgent: whatsappUrgent,
          whatsapp_replaces_sms: whatsappReplacesSms,
          slack_urgent: slackUrgent,
          telegram_urgent: telegramUrgent,
          teams_urgent: teamsUrgent,
          google_chat_urgent: googleChatUrgent,
          slack_digest: slackDigest,
          push_urgent: pushUrgent,
          // Omitted entirely while undecided: sending false here is what
          // turned an untouched form into an owner decision.
          ...(pushReplacesSms === null ? {} : { push_replaces_sms: pushReplacesSms }),
          email_digest: emailDigest,
          email_digest_weekly: emailDigestWeekly,
          email_monthly_recap: emailMonthlyRecap,
          digest_customer_facing_only: digestCustomerFacingOnly,
          email_urgent: emailUrgent,
          dashboard_alerts: dashboardAlerts,
          sms_warm_transfer: smsWarmTransfer,
          image_limit_alerts: imageLimitAlerts,
          aiflow_failure_alerts: aiflowFailureAlerts,
          customer_reply_alerts: customerReplyAlerts,
          unassigned_booking_alerts: unassignedBookingAlerts,
          opt_out_sms_alerts: optOutSmsAlerts,
          knowledge_contradiction_alerts: contradictionAlerts,
          category_leads: categoryLeads,
          category_team: categoryTeam,
          category_system: categorySystem,
          phone_number: phone.trim() || null,
          alert_email: alertParsed.emails,
          digest_email_daily: dailyParsed.emails,
          digest_email_weekly: weeklyParsed.emails
        })
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        setMessage(json.error?.message ?? "Save failed");
        return;
      }
      applyResponse(json.data as NotificationPreferencesRow);
      setMessage("Saved");
      setTimeout(() => setMessage(null), 2500);
    } catch {
      setMessage("Network error");
    } finally {
      setLoading(false);
    }
  }

  async function unsubscribeAll() {
    setUnsubscribing(true);
    setMessage(null);
    try {
      const res = await fetch("/api/notifications/preferences", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          businessId,
          // Shared with the one-click unsubscribe link in our email footers,
          // which used to clear a different set. Hand-listing them here is
          // what left email_monthly_recap ON under the unsubscribed banner.
          ...allChannelTogglesOff(),
          unsubscribed_at: "now"
        })
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        setMessage(json.error?.message ?? "Unsubscribe failed");
        return;
      }
      applyResponse(json.data as NotificationPreferencesRow);
      setConfirmingUnsub(false);
      setMessage("Unsubscribed from all notifications");
      setTimeout(() => setMessage(null), 4000);
    } catch {
      setMessage("Network error");
    } finally {
      setUnsubscribing(false);
    }
  }

  return (
    <div className="space-y-6">
      {unsubscribedAt && (
        <div
          data-testid="unsubscribed-banner"
          className="rounded-lg border border-spark-orange/30 bg-spark-orange/10 px-4 py-3 text-sm text-parchment/80"
        >
          You unsubscribed on {new Date(unsubscribedAt).toLocaleDateString()}. Re-enable any
          channel below to start receiving notifications again.
        </div>
      )}

      <div className="space-y-4">
        <ToggleRow
          label="SMS: urgent alerts"
          description="Text when your coworker flags something critical."
          checked={smsUrgent}
          onChange={setSmsUrgent}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="WhatsApp: urgent alerts"
          description="Also deliver urgent alerts on WhatsApp (requires the WhatsApp integration under Integrations)."
          checked={whatsappUrgent}
          onChange={setWhatsappUrgent}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="WhatsApp instead of SMS"
          description={
            whatsappConnected
              ? "Urgent alerts skip the SMS text and arrive on WhatsApp only. The SMS leg returns automatically if WhatsApp is ever disconnected or its urgent toggle is off."
              : "Connect WhatsApp under Integrations first; until then urgent alerts keep arriving by SMS."
          }
          checked={whatsappReplacesSms}
          onChange={setWhatsappReplacesSms}
          disabled={loading || unsubscribing || !whatsappConnected}
        />
        <ToggleRow
          label="Slack: urgent alerts"
          description="Post urgent alerts to your picked Slack channel (requires the Slack integration under Integrations)."
          checked={slackUrgent}
          onChange={setSlackUrgent}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Slack: digests"
          description="Post the daily and weekly digests to the same Slack channel."
          checked={slackDigest}
          onChange={setSlackDigest}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Telegram: urgent alerts"
          description="Send urgent alerts to your business's Telegram bot (requires the Telegram integration under Integrations)."
          checked={telegramUrgent}
          onChange={setTelegramUrgent}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Microsoft Teams: urgent alerts"
          description="Send urgent alerts to your Teams conversation (requires the Microsoft Teams integration under Integrations)."
          checked={teamsUrgent}
          onChange={setTeamsUrgent}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Google Chat: urgent alerts"
          description="Send urgent alerts to your Google Chat space (requires the Google Chat integration under Integrations)."
          checked={googleChatUrgent}
          onChange={setGoogleChatUrgent}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Push instead of text"
          description="Send the push and skip the text when a device can be reached. Turns itself on if we can see you reading pushes and ignoring texts, and stays exactly as you set it once you touch it."
          checked={pushReplacesSms === true}
          onChange={setPushReplacesSms}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Push: urgent alerts"
          description="Show a banner on every device where you turned on notifications for this dashboard."
          checked={pushUrgent}
          onChange={setPushUrgent}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Email: daily digest"
          description="Summary of activity sent to your inbox each morning."
          checked={emailDigest}
          onChange={setEmailDigest}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Email: weekly digest"
          description="Roll-up of the past week's activity, sent Monday mornings."
          checked={emailDigestWeekly}
          onChange={setEmailDigestWeekly}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Email: monthly recap"
          description="Once a month, what your coworker handled: leads, texts, calls and minutes, next to the month before."
          checked={emailMonthlyRecap}
          onChange={setEmailMonthlyRecap}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Digests: customer activity only"
          description="Only send a summary email when customers actually reached your business (texts, calls, new customers, urgent alerts). Skips summaries of routine background work. Off unless you opt in."
          checked={digestCustomerFacingOnly}
          onChange={setDigestCustomerFacingOnly}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Email: urgent alerts"
          description="Immediate email for high-priority events."
          checked={emailUrgent}
          onChange={setEmailUrgent}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Dashboard alerts"
          description="Show notifications inside this dashboard."
          checked={dashboardAlerts}
          onChange={setDashboardAlerts}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Warm transfer SMS"
          description="Text the recipient (and you) when a call is warm-transferred to a person."
          checked={smsWarmTransfer}
          onChange={setSmsWarmTransfer}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Image limit alerts"
          description="Alert you when a coworker hits its image generation limit (3 per conversation)."
          checked={imageLimitAlerts}
          onChange={setImageLimitAlerts}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="AiFlow failure alerts"
          description="Alert you when a lead-intake AiFlow run fails permanently, so a dead automation is never silent. Off unless you opt in."
          checked={aiflowFailureAlerts}
          onChange={setAiflowFailureAlerts}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Client reply alerts"
          description="Alert you the moment a client texts your business number, with a preview of what they said. At most one alert per client every few minutes. Off unless you opt in."
          checked={customerReplyAlerts}
          onChange={setCustomerReplyAlerts}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Unassigned booking alerts"
          description="Alert you when your AI coworker books an appointment for a lead no teammate owns yet, so someone always shows up. On by default."
          checked={unassignedBookingAlerts}
          onChange={setUnassignedBookingAlerts}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Text me when a contact opts out (STOP)"
          description="Opt-outs always show in your dashboard, alert email and daily summary."
          checked={optOutSmsAlerts}
          onChange={setOptOutSmsAlerts}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Contradiction alerts"
          description="Get a message when your AI finds facts that disagree (like two different prices)."
          checked={contradictionAlerts}
          onChange={setContradictionAlerts}
          disabled={loading || unsubscribing}
        />
      </div>

      <div className="space-y-4">
        <div>
          <h3 className="text-sm font-semibold text-parchment">Alert categories</h3>
          <p className="text-xs text-parchment/45">
            Choose which kinds of events reach you. Generic urgent alerts always come through.
          </p>
        </div>
        <ToggleRow
          label="New leads"
          description="When your coworker captures a new lead's contact details."
          checked={categoryLeads}
          onChange={setCategoryLeads}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="Team activity"
          description="When your coworker notifies or routes work to a team member."
          checked={categoryTeam}
          onChange={setCategoryTeam}
          disabled={loading || unsubscribing}
        />
        <ToggleRow
          label="System events"
          description="Platform events like number-port progress."
          checked={categorySystem}
          onChange={setCategorySystem}
          disabled={loading || unsubscribing}
        />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <Input
            label="Alert phone (SMS)"
            type="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="+1…"
            disabled={loading || unsubscribing}
          />
          {phoneWarning && (
            <p className="text-xs text-spark-orange mt-1" role="alert">
              {phoneWarning}
            </p>
          )}
          {phoneWarning && !whatsappConnected && (
            <p className="text-xs text-parchment/60 mt-1">
              <Link
                href="/dashboard/integrations/whatsapp"
                className="text-signal-teal hover:underline"
              >
                {tDeliverability("connectWhatsAppCta")}
              </Link>
            </p>
          )}
          {phoneWarning && whatsappConnected && !whatsappReplacesSms && (
            <p className="text-xs text-parchment/60 mt-1">
              {tDeliverability("preferWhatsAppTip")}
            </p>
          )}
        </div>
        <EmailAddressList
          idPrefix="alert-email"
          label="Alert email"
          rows={alertEmails}
          onChange={(rows) => {
            setAlertEmails(rows);
            setEmailInvalid((current) => ({ ...current, alert: false }));
          }}
          placeholder="you@company.com"
          disabled={loading || unsubscribing}
          addLabel={tPage("addAnotherEmail")}
          removeLabel={tPage("removeEmail")}
          invalidLabel={tPage("invalidEmail")}
          showInvalid={emailInvalid.alert}
        />
        <EmailAddressList
          idPrefix="digest-email-daily"
          label="Daily digest email (optional)"
          rows={digestEmailDaily}
          onChange={(rows) => {
            setDigestEmailDaily(rows);
            setEmailInvalid((current) => ({ ...current, daily: false }));
          }}
          placeholder={alertEmails.map((row) => row.trim()).find(Boolean) || "defaults to alert email"}
          disabled={loading || unsubscribing}
          addLabel={tPage("addAnotherEmail")}
          removeLabel={tPage("removeEmail")}
          invalidLabel={tPage("invalidEmail")}
          showInvalid={emailInvalid.daily}
        />
        <EmailAddressList
          idPrefix="digest-email-weekly"
          label="Weekly digest email (optional)"
          rows={digestEmailWeekly}
          onChange={(rows) => {
            setDigestEmailWeekly(rows);
            setEmailInvalid((current) => ({ ...current, weekly: false }));
          }}
          placeholder={alertEmails.map((row) => row.trim()).find(Boolean) || "defaults to alert email"}
          disabled={loading || unsubscribing}
          addLabel={tPage("addAnotherEmail")}
          removeLabel={tPage("removeEmail")}
          invalidLabel={tPage("invalidEmail")}
          showInvalid={emailInvalid.weekly}
        />
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" onClick={save} loading={loading} disabled={unsubscribing}>
          Save preferences
        </Button>
        {!confirmingUnsub ? (
          <Button
            type="button"
            variant="ghost"
            onClick={() => setConfirmingUnsub(true)}
            disabled={loading || unsubscribing}
          >
            Unsubscribe from all
          </Button>
        ) : (
          <div
            data-testid="unsubscribe-confirm"
            className="flex flex-wrap items-center gap-2 rounded-lg border border-spark-orange/40 bg-spark-orange/5 px-3 py-2 text-sm text-parchment"
          >
            <span>Stop all email and SMS alerts?</span>
            <Button
              type="button"
              variant="danger"
              size="sm"
              onClick={unsubscribeAll}
              loading={unsubscribing}
            >
              Yes, unsubscribe
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setConfirmingUnsub(false)}
              disabled={unsubscribing}
            >
              Cancel
            </Button>
          </div>
        )}
        {message && (
          <span
            className={
              message === "Saved" || message.startsWith("Unsubscribed")
                ? "text-sm text-claw-green"
                : "text-sm text-spark-orange"
            }
          >
            {message}
          </span>
        )}
      </div>
    </div>
  );
}
