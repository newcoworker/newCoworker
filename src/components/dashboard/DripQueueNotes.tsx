"use client";

import { useLocale, useTranslations } from "next-intl";
import type { AppLocale } from "@/i18n/routing";
import {
  dripQueuePhrase,
  type DripQueueView
} from "@/lib/ai-flows/drip-queue-phrase";

function appLocale(value: string): AppLocale {
  return value === "es" ? "es" : "en";
}

/** Queued count, first send, and estimated last send, in the flow's timezone. */
export function DripQueueNotes({
  views,
  showName = false
}: {
  views: DripQueueView[];
  showName?: boolean;
}) {
  const t = useTranslations("dashboard.dripQueue");
  const locale = appLocale(useLocale());
  if (views.length === 0) return null;
  return (
    <div className="space-y-1" role="status">
      {views.map((view) => {
        const phrase = dripQueuePhrase(view, locale, Date.parse(view.estimatedAt), {
          today: t("today"),
          tomorrow: t("tomorrow")
        });
        const sentence =
          phrase.kind === "one"
            ? t("one", { count: String(phrase.count), when: phrase.when })
            : t("many", {
                count: String(phrase.count),
                first: phrase.first,
                last: phrase.last
              });
        return (
          <p key={view.flowId} className="text-xs text-parchment/80">
            {showName ? (
              <span className="font-semibold text-parchment">{view.flowName}. </span>
            ) : null}
            {sentence}
          </p>
        );
      })}
    </div>
  );
}
