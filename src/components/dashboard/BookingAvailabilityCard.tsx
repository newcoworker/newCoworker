"use client";

/**
 * Edit availability: two plain links to the pages where booking-link
 * availability is actually edited (business hours, employee schedules).
 * Presentational only: no fetch, no save, no new API, no new tables.
 */

import Link from "next/link";
import { useTranslations } from "next-intl";
import { Card } from "@/components/ui/Card";

export function BookingAvailabilityCard() {
  const t = useTranslations("dashboard.bookings");
  return (
    <Card>
      <h2 className="text-base font-semibold text-parchment">{t("availabilityTitle")}</h2>
      <p className="mt-1 text-sm text-parchment/60">{t("availabilitySubtitle")}</p>
      <div className="mt-4 flex flex-wrap gap-2">
        <Link
          href="/dashboard/settings/business#business-hours"
          className="rounded-md border border-parchment/20 px-3 py-2 text-sm text-parchment hover:border-parchment/40"
        >
          {t("availabilityEditBusinessHours")}
        </Link>
        <Link
          href="/dashboard/employees"
          className="rounded-md border border-parchment/20 px-3 py-2 text-sm text-parchment hover:border-parchment/40"
        >
          {t("availabilityEditEmployeeAvailability")}
        </Link>
      </div>
    </Card>
  );
}
