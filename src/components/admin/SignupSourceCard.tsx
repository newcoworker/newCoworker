import { Card } from "@/components/ui/Card";
import {
  describeSignupSource,
  parseStoredAttribution
} from "@/lib/marketing/signup-attribution";

/**
 * Admin answer to "did this customer come from a Meta ad?".
 * Reads businesses.signup_attribution. A missing value is a real answer
 * (this signup predates capture, or the browser sent no cookie).
 */
export function SignupSourceCard({ attribution }: { attribution: unknown }) {
  const view = describeSignupSource(parseStoredAttribution(attribution));
  return (
    <Card>
      <h2 className="text-xs font-semibold text-parchment/40 uppercase tracking-wider mb-4">
        Signup source
      </h2>
      <p className="text-sm text-parchment mb-3">
        Meta ad:{" "}
        <span className={view.metaAd ? "text-claw-green font-medium" : "text-parchment/70"}>
          {view.metaAd ? "Yes" : "No"}
        </span>
        {view.metaReason ? <span className="text-parchment/60"> {view.metaReason}</span> : null}
      </p>
      {!view.recorded ? (
        <p className="text-xs text-parchment/40">
          No signup source was recorded for this customer.
        </p>
      ) : (
        <dl className="divide-y divide-parchment/8">
          {view.rows.map((row) => (
            <div key={row.label} className="py-1.5 flex items-start justify-between gap-3">
              <dt className="text-xs text-parchment/50 shrink-0">{row.label}</dt>
              <dd className="text-xs text-parchment text-right break-all">{row.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </Card>
  );
}
