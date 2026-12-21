/**
 * Booking analytics cards for /dashboard/analytics: outcomes (C1),
 * breakdowns by page/source/assignee/ref (C2), and promo-tag plus
 * tracked-SMS-link attribution (C3). Pure server-renderable markup like
 * ReportCards; data shaping lives in src/lib/analytics/booking-analytics.ts.
 * Each card hides itself when its population is empty.
 */

import { Card } from "@/components/ui/Card";
import type {
  BookingAnalyticsOverview,
  BookingBreakdownRow
} from "@/lib/analytics/booking-analytics";

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-parchment/10 px-2 py-2 text-center">
      <p className="text-lg font-bold text-parchment">{value}</p>
      <p className="text-[10px] uppercase tracking-wide text-parchment/40">{label}</p>
    </div>
  );
}

function BreakdownTable({ title, rows }: { title: string; rows: BookingBreakdownRow[] }) {
  if (rows.length === 0) return null;
  return (
    <div className="mt-4">
      <h3 className="text-xs font-semibold text-parchment/80">{title}</h3>
      <table className="mt-1 w-full text-xs">
        <thead>
          <tr className="text-left text-parchment/40">
            <th className="py-1 pr-2 font-normal"> </th>
            <th className="py-1 pr-2 font-normal">Booked</th>
            <th className="py-1 pr-2 font-normal">Attended</th>
            <th className="py-1 pr-2 font-normal">No-show</th>
            <th className="py-1 pr-2 font-normal">Cancelled</th>
            <th className="py-1 font-normal">Upcoming</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-parchment/10">
          {rows.map((row) => (
            <tr key={row.label} className="text-parchment/80">
              <td className="py-1 pr-2 text-parchment/90">{row.label}</td>
              <td className="py-1 pr-2">{row.booked}</td>
              <td className="py-1 pr-2">{row.attended}</td>
              <td className="py-1 pr-2">{row.noShow}</td>
              <td className="py-1 pr-2">{row.cancelled}</td>
              <td className="py-1">{row.upcoming}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function BookingOutcomesCard({ view }: { view: BookingAnalyticsOverview }) {
  if (view.booked === 0 && view.upcoming === 0) return null;
  const rate =
    view.cancellationRate === null ? "n/a" : `${Math.round(view.cancellationRate * 100)}%`;
  return (
    <Card>
      <h2 className="text-sm font-semibold text-parchment">Bookings (30 days)</h2>
      <p className="text-xs text-parchment/50 mt-0.5 mb-3">
        Appointments starting in the last {view.windowDays} days, cancelled included
        {view.clipped ? " (most recent only, volume clipped the scan)" : ""}
      </p>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat label="Booked" value={String(view.booked)} />
        <Stat label="Upcoming" value={String(view.upcoming)} />
        <Stat label="Attended" value={String(view.attended)} />
        <Stat label="No-show" value={String(view.noShow)} />
        <Stat label="Not marked" value={String(view.notMarked)} />
        <Stat label="Cancelled" value={`${view.cancelled} (${rate})`} />
        <Stat label="New / returning" value={`${view.newAttendees} / ${view.returningAttendees}`} />
        <Stat
          label="Rebooked"
          value={`${view.rebookingNumerator} of ${view.rebookingDenominator}`}
        />
      </div>
      {view.attendanceAllUnmarked && (
        <p className="text-xs text-parchment/40 mt-3">
          No attendance is marked yet, so attended and no-show read zero. Mark attendance on
          the Bookings page (or connect Zoom) and these fill in.
        </p>
      )}
    </Card>
  );
}

export function BookingBreakdownsCard({ view }: { view: BookingAnalyticsOverview }) {
  if (
    view.byPage.length === 0 &&
    view.bySource.length === 0 &&
    view.byAssignee.length === 0 &&
    view.byRef.length === 0
  ) {
    return null;
  }
  return (
    <Card>
      <h2 className="text-sm font-semibold text-parchment">Bookings by page, source, and campaign</h2>
      <p className="text-xs text-parchment/50 mt-0.5">
        Last {view.windowDays} days plus upcoming. Campaign is the ?ref= or ?utm_campaign= on
        the booking link.
      </p>
      <BreakdownTable title="Booking page" rows={view.byPage} />
      <BreakdownTable title="Source" rows={view.bySource} />
      <BreakdownTable title="Assignee" rows={view.byAssignee} />
      <BreakdownTable title="Campaign ref" rows={view.byRef} />
    </Card>
  );
}

export function BookingAttributionCard({ view }: { view: BookingAnalyticsOverview }) {
  if (view.byTag.length === 0 && view.smsLinkGroups.length === 0) return null;
  return (
    <Card>
      <h2 className="text-sm font-semibold text-parchment">Booking attribution</h2>
      <p className="text-xs text-parchment/50 mt-0.5">
        Promo tags on the booked contact, and tracked texts that link to your booking page.
      </p>
      {view.byTag.length > 0 && (
        <div className="mt-4">
          <h3 className="text-xs font-semibold text-parchment/80">By contact tag</h3>
          <table className="mt-1 w-full text-xs">
            <thead>
              <tr className="text-left text-parchment/40">
                <th className="py-1 pr-2 font-normal">Tag</th>
                <th className="py-1 pr-2 font-normal">Bookings</th>
                <th className="py-1 pr-2 font-normal">Attended</th>
                <th className="py-1 pr-2 font-normal">Cancelled</th>
                <th className="py-1 pr-2 font-normal">Contacts</th>
                <th className="py-1 font-normal">Purchases</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-parchment/10">
              {view.byTag.map((row) => (
                <tr key={row.tag} className="text-parchment/80">
                  <td className="py-1 pr-2 text-parchment/90">{row.tag}</td>
                  <td className="py-1 pr-2">{row.bookings}</td>
                  <td className="py-1 pr-2">{row.attended}</td>
                  <td className="py-1 pr-2">{row.cancelled}</td>
                  <td className="py-1 pr-2">{row.distinctContacts}</td>
                  <td className="py-1">{row.purchases}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {view.smsLinkGroups.length > 0 && (
        <div className="mt-4">
          <h3 className="text-xs font-semibold text-parchment/80">Booking-page texts</h3>
          <table className="mt-1 w-full text-xs">
            <thead>
              <tr className="text-left text-parchment/40">
                <th className="py-1 pr-2 font-normal">Flow / source</th>
                <th className="py-1 pr-2 font-normal">Sent</th>
                <th className="py-1 pr-2 font-normal">Clicks</th>
                <th className="py-1 pr-2 font-normal">Booked via link</th>
                <th className="py-1 font-normal">Booked after text</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-parchment/10">
              {view.smsLinkGroups.map((row) => (
                <tr key={row.label} className="text-parchment/80">
                  <td className="py-1 pr-2 text-parchment/90">{row.label}</td>
                  <td className="py-1 pr-2">{row.sent}</td>
                  <td className="py-1 pr-2">{row.clicks}</td>
                  <td className="py-1 pr-2">{row.attributed}</td>
                  <td className="py-1">{row.inferred}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="text-[11px] text-parchment/40 mt-2">
            Clicks exclude delivery-time previews. Booked after text means the recipient
            booked within 30 days without the link stamp, so it is inferred, not proven.
          </p>
        </div>
      )}
    </Card>
  );
}
