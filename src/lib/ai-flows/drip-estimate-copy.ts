/**
 * The drip-queue sentence, from the same catalogs the dashboard renders.
 * MCP and the flow page call this so the owner hears one wording.
 */
import type { AppLocale } from "@/i18n/routing";
import { getBusiness } from "@/lib/db/businesses";
import { resolveOwnerUiLocaleForEmail } from "@/lib/i18n/owner-locale";
import {
  dripQueuePhrase,
  type DripQueueView
} from "@/lib/ai-flows/drip-queue-phrase";
import en from "../../../messages/en.json";
import es from "../../../messages/es.json";

const COPY = {
  en: en.dashboard.dripQueue,
  es: es.dashboard.dripQueue
} as const;

function fill(template: string, vars: Record<string, string>): string {
  let out = template;
  for (const [name, value] of Object.entries(vars)) {
    out = out.replaceAll(`{${name}}`, value);
  }
  return out;
}

function formatDripQueueSentence(
  view: DripQueueView,
  locale: AppLocale,
  nowMs: number
): string {
  const copy = locale === "es" ? COPY.es : COPY.en;
  const phrase = dripQueuePhrase(view, locale, nowMs, {
    today: copy.today,
    tomorrow: copy.tomorrow
  });
  if (phrase.kind === "one") {
    return fill(copy.one, { count: String(phrase.count), when: phrase.when });
  }
  return fill(copy.many, {
    count: String(phrase.count),
    first: phrase.first,
    last: phrase.last
  });
}

/**
 * The owner's saved UI locale, English when they have not chosen one or the
 * lookup fails. A sentence is still owed if the preference read blips.
 */
export async function dripQueueSummaryForOwner(
  businessId: string,
  view: DripQueueView,
  nowMs: number
): Promise<string> {
  let locale: AppLocale = "en";
  try {
    const business = await getBusiness(businessId);
    const raw =
      business && typeof business.owner_email === "string" ? business.owner_email : "";
    const email = raw.trim();
    if (email) locale = await resolveOwnerUiLocaleForEmail(email);
  } catch (err) {
    console.error("dripQueueSummaryForOwner", err);
  }
  return formatDripQueueSentence(view, locale, nowMs);
}
