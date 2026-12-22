/**
 * Square revenue card for /dashboard/analytics (owner-only, money).
 * Pure server-renderable markup like BookingAnalyticsCards; data shaping
 * lives in src/lib/analytics/square-revenue.ts. The page only fetches it
 * for owner viewers and the fetcher returns null without a Square
 * connection or synced payments, so this card never renders empty for a
 * business that does not use Square.
 */

import { Card } from "@/components/ui/Card";
import type {
  RevenueAttributionRow,
  SquareRevenueOverview
} from "@/lib/analytics/square-revenue";

function money(cents: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency
    }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency}`;
  }
}

function AttributionTable({
  title,
  rows
}: {
  title: string;
  rows: RevenueAttributionRow[];
}) {
  if (rows.length === 0) return null;
  return (
    <div className="mt-4">
      <h3 className="text-xs font-semibold text-parchment/80">{title}</h3>
      <table className="mt-1 w-full text-xs">
        <thead>
          <tr className="text-left text-parchment/40">
            <th className="py-1 pr-2 font-normal"> </th>
            <th className="py-1 pr-2 font-normal">Payments</th>
            <th className="py-1 pr-2 font-normal">Gross</th>
            <th className="py-1 pr-2 font-normal">Refunds</th>
            <th className="py-1 font-normal">Net</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-parchment/10">
          {rows.map((row) => (
            <tr key={`${row.currency}-${row.label}`} className="text-parchment/80">
              <td className="py-1 pr-2 text-parchment/90">
                {row.label}
                {rows.some((r) => r.currency !== row.currency) ? ` (${row.currency})` : ""}
              </td>
              <td className="py-1 pr-2">{row.payments}</td>
              <td className="py-1 pr-2">{money(row.grossCents, row.currency)}</td>
              <td className="py-1 pr-2">{money(row.refundedCents, row.currency)}</td>
              <td className="py-1">{money(row.netCents, row.currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function SquareRevenueCard({ view }: { view: SquareRevenueOverview }) {
  return (
    <Card>
      <h2 className="text-sm font-semibold text-parchment">
        Square revenue ({view.windowDays} days), owner view
      </h2>
      <p className="text-xs text-parchment/50 mt-0.5">
        Collected on Square, online booking checkout and in-person sales
        {view.clipped ? " (most recent only, volume clipped the scan)" : ""}
        {view.lastSyncedAt
          ? `. Last synced ${view.lastSyncedAt.slice(0, 16).replace("T", " ")} UTC`
          : ""}
      </p>
      {view.needsReconnect && (
        <p className="text-xs text-amber-300/90 mt-2">
          Reconnect Square to include in-person sales. The current connection
          cannot list payments, so only online booking checkouts can appear here.
        </p>
      )}
      {view.currencies.length === 0 ? (
        <p className="text-sm text-parchment/60 mt-3">
          No completed Square payments in the last {view.windowDays} days.
        </p>
      ) : (
        view.currencies.map((totals) => (
          <div key={totals.currency} className="mt-3">
            {view.currencies.length > 1 && (
              <h3 className="text-xs font-semibold text-parchment/80">{totals.currency}</h3>
            )}
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 mt-1">
              {(
                [
                  ["Gross collected", totals.grossCents],
                  ["Refunds", totals.refundedCents],
                  ["Net", totals.netCents],
                  ["Tips included", totals.tipCents]
                ] as const
              ).map(([label, cents]) => (
                <div
                  key={label}
                  className="rounded-lg border border-parchment/10 px-2 py-2 text-center"
                >
                  <p className="text-lg font-bold text-parchment">
                    {money(cents, totals.currency)}
                  </p>
                  <p className="text-[10px] uppercase tracking-wide text-parchment/40">
                    {label}
                  </p>
                </div>
              ))}
            </div>
            <table className="mt-2 w-full text-xs">
              <tbody className="divide-y divide-parchment/10">
                {(
                  [
                    ["Online booking checkout", totals.online],
                    ["In-person / POS", totals.inPerson],
                    ["Deposits (online, balance owed in person)", totals.deposits]
                  ] as const
                ).map(([label, channel]) => (
                  <tr key={label} className="text-parchment/80">
                    <td className="py-1 pr-2 text-parchment/90">{label}</td>
                    <td className="py-1 pr-2">
                      {channel.payments} payment{channel.payments === 1 ? "" : "s"}
                    </td>
                    <td className="py-1 pr-2">{money(channel.grossCents, totals.currency)}</td>
                    <td className="py-1">net {money(channel.netCents, totals.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))
      )}
      <AttributionTable title="Revenue by campaign ref" rows={view.byRef} />
      <AttributionTable title="Revenue by contact tag" rows={view.byTag} />
      <AttributionTable title="Unattributed" rows={view.unattributed} />
      {(view.byTag.length > 0 || view.unattributed.length > 0) && (
        <p className="text-[11px] text-parchment/40 mt-2">
          A payment counts once per tag on its contact, so tag rows can add up
          to more than the total. Unattributed payments matched no campaign
          ref and no tagged contact.
        </p>
      )}
    </Card>
  );
}
