/**
 * Owner email for a stuck AiFlow queue and for a burst of calendar
 * precheck failures. The catalogs are messages/en.json and messages/es.json.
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

export function queueHealthEmail(
  kind: "queue" | "calendar" | "reclaim",
  locale: AppLocale,
  amount: number
): QueueHealthEmail {
  const copy = locale === "es" ? COPY.es : COPY.en;
  const value = String(amount);
  if (kind === "queue") {
    return {
      subject: copy.queueSubject,
      heading: copy.queueHeading,
      body: copy.queueBody.replaceAll("{minutes}", value),
      ctaLabel: copy.openFlows,
      ctaPath: "/dashboard/aiflows"
    };
  }
  if (kind === "reclaim") {
    return {
      subject: copy.reclaimSubject,
      heading: copy.reclaimHeading,
      body: copy.reclaimBody.replaceAll("{count}", value),
      ctaLabel: copy.openFlows,
      ctaPath: "/dashboard/aiflows"
    };
  }
  return {
    subject: copy.calendarSubject,
    heading: copy.calendarHeading,
    body: copy.calendarBody.replaceAll("{count}", value),
    ctaLabel: copy.openIntegrations,
    ctaPath: "/dashboard/integrations"
  };
}
