/**
 * Owner email for a stuck AiFlow queue and for a burst of calendar
 * precheck failures. The catalogs are messages/en.json and messages/es.json.
 *
 * A warning and a system error use the same channel. The subject says
 * which one it is. An escalation is the same incident promoted because
 * it did not clear, so the body says that.
 */
import type { AppLocale } from "@/i18n/routing";
import en from "../../../messages/en.json";
import es from "../../../messages/es.json";

const COPY = {
  en: en.queueHealth,
  es: es.queueHealth
} as const;

export type QueueHealthEmail = {
  subject: string;
  heading: string;
  body: string;
  ctaLabel: string;
  ctaPath: string;
};

type HealthSeverity = "warn" | "error";

type KindFields = {
  subject: string;
  warningSubject: string;
  heading: string;
  warningHeading: string;
  body: string;
  escalationBody: string;
  ctaLabel: string;
  ctaPath: string;
};

function kindFields(
  copy: (typeof COPY)["en"],
  kind: "queue" | "calendar" | "reclaim" | "sms_trigger",
  amount: number
): KindFields {
  const value = String(amount);
  if (kind === "queue") {
    return {
      subject: copy.queueSubject,
      warningSubject: copy.queueWarningSubject,
      heading: copy.queueHeading,
      warningHeading: copy.queueWarningHeading,
      body: copy.queueBody.replaceAll("{minutes}", value),
      escalationBody: copy.queueEscalationBody.replaceAll("{minutes}", value),
      ctaLabel: copy.openFlows,
      ctaPath: "/dashboard/aiflows"
    };
  }
  if (kind === "reclaim") {
    return {
      subject: copy.reclaimSubject,
      warningSubject: copy.reclaimWarningSubject,
      heading: copy.reclaimHeading,
      warningHeading: copy.reclaimWarningHeading,
      body: copy.reclaimBody.replaceAll("{count}", value),
      escalationBody: copy.reclaimEscalationBody.replaceAll("{count}", value),
      ctaLabel: copy.openFlows,
      ctaPath: "/dashboard/aiflows"
    };
  }
  if (kind === "sms_trigger") {
    return {
      subject: copy.smsTriggerSubject,
      warningSubject: copy.smsTriggerWarningSubject,
      heading: copy.smsTriggerHeading,
      warningHeading: copy.smsTriggerWarningHeading,
      body: copy.smsTriggerBody.replaceAll("{count}", value),
      escalationBody: copy.smsTriggerEscalationBody.replaceAll("{count}", value),
      ctaLabel: copy.openFlows,
      ctaPath: "/dashboard/aiflows"
    };
  }
  return {
    subject: copy.calendarSubject,
    warningSubject: copy.calendarWarningSubject,
    heading: copy.calendarHeading,
    warningHeading: copy.calendarWarningHeading,
    body: copy.calendarBody.replaceAll("{count}", value),
    escalationBody: copy.calendarEscalationBody.replaceAll("{count}", value),
    ctaLabel: copy.openIntegrations,
    ctaPath: "/dashboard/integrations"
  };
}

export function queueHealthEmail(
  kind: "queue" | "calendar" | "reclaim" | "sms_trigger",
  locale: AppLocale,
  amount: number,
  severity: HealthSeverity,
  escalated: boolean
): QueueHealthEmail {
  const copy = locale === "es" ? COPY.es : COPY.en;
  const fields = kindFields(copy, kind, amount);
  const warning = severity === "warn";
  return {
    subject: warning ? fields.warningSubject : fields.subject,
    heading: warning ? fields.warningHeading : fields.heading,
    body: escalated ? fields.escalationBody : fields.body,
    ctaLabel: fields.ctaLabel,
    ctaPath: fields.ctaPath
  };
}

/**
 * SMS and dashboard summary. Warning is prefixed. An escalation replaces
 * the sentence so the second page is visibly the one that did not clear.
 * The first letter is lowercased only for the warning prefix.
 */
export function healthAlertSummary(
  sentence: string,
  escalation: string,
  severity: HealthSeverity,
  escalated: boolean
): string {
  if (escalated) return escalation;
  if (severity === "warn") {
    return `Warning: ${sentence.charAt(0).toLowerCase()}${sentence.slice(1)}`;
  }
  return sentence;
}
