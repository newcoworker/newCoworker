"use client";

/**
 * Admin "Retry payment & reinstate" for one business.
 *
 * Loads the open subscription invoice (or a pasted invoice id), shows the
 * amount, period, and last decline, then confirms before the server charges
 * the card on file exactly once.
 */

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { LocalDateTime } from "@/components/dashboard/LocalDateTime";

type Preview = {
  invoiceId: string;
  amountLabel: string;
  periodStart: string | null;
  periodEnd: string | null;
  status: string;
  hostedInvoiceUrl: string | null;
  declineCode: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  adviceCode: string | null;
  cardBrand: string | null;
  cardLast4: string | null;
  stripeSubscriptionStatus: string | null;
  alreadyPaid: boolean;
  blocker: string | null;
};

type Decline = {
  invoiceId: string;
  declineCode: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  adviceCode: string | null;
  cardBrand: string | null;
  cardLast4: string | null;
  hostedInvoiceUrl: string | null;
};

function cardLine(brand: string | null, last4: string | null): string | null {
  if (brand && last4) return `${brand} ending ${last4}`;
  if (last4) return `card ending ${last4}`;
  if (brand) return brand;
  return null;
}

export function RetryPaymentReinstatePanel({ businessId }: { businessId: string }) {
  const router = useRouter();
  const [invoiceId, setInvoiceId] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [emptyMessage, setEmptyMessage] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [decline, setDecline] = useState<Decline | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  async function loadPreview(explicitId?: string) {
    setBusy(true);
    setError(null);
    setDecline(null);
    setSuccess(null);
    setCopied(false);
    setConfirming(false);
    try {
      const params = new URLSearchParams({ businessId });
      const id = (explicitId ?? invoiceId).trim();
      if (id) params.set("invoiceId", id);
      const res = await fetch(`/api/admin/retry-payment?${params.toString()}`);
      const json = await res.json();
      if (!res.ok) {
        setPreview(null);
        setEmptyMessage(null);
        setError(json.error?.message ?? "Could not load the invoice");
        return;
      }
      setPreview(json.data?.preview ?? null);
      setEmptyMessage(json.data?.emptyMessage ?? null);
    } catch {
      setError("Network error");
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    if (!preview) return;
    setBusy(true);
    setError(null);
    setDecline(null);
    setCopied(false);
    try {
      const res = await fetch("/api/admin/retry-payment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          businessId,
          invoiceId: preview.invoiceId,
          attemptId: crypto.randomUUID()
        })
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error?.message ?? "Retry failed");
        return;
      }
      if (json.data?.outcome === "declined") {
        setDecline(json.data.decline as Decline);
        setConfirming(false);
        return;
      }
      const warning = json.data?.vpsWarning ? ` ${json.data.vpsWarning}` : "";
      setSuccess(`${json.data?.message ?? "Payment received."}${warning}`);
      setConfirming(false);
      setPreview(null);
      router.refresh();
    } catch {
      setError("Network error");
    } finally {
      setBusy(false);
    }
  }

  async function copyUrl(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      setError("Could not copy. Select the link below instead.");
    }
  }

  const declineCard = decline ? cardLine(decline.cardBrand, decline.cardLast4) : null;
  const previewCard = preview ? cardLine(preview.cardBrand, preview.cardLast4) : null;

  return (
    <div className="space-y-3">
      <h3 className="text-xs font-medium text-parchment/60">Retry payment and reinstate</h3>
      <p className="text-xs text-parchment/50">
        Charges the card on file for the open subscription invoice, once. If the charge
        lands, a live subscription is cleared, and one that was canceled for a failed
        payment is replaced through the paid period so that period is not billed twice.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs text-parchment/40" htmlFor="retry-invoice-id">
          Invoice id (optional)
        </label>
        <input
          id="retry-invoice-id"
          value={invoiceId}
          onChange={(e) => setInvoiceId(e.target.value)}
          placeholder="in_..."
          className="rounded-lg border border-parchment/20 bg-transparent px-3 py-1.5 text-sm text-parchment focus:border-signal-teal focus:outline-none"
        />
        <Button size="sm" variant="secondary" onClick={() => loadPreview()} loading={busy && !confirming}>
          Look up invoice
        </Button>
      </div>

      {emptyMessage && <p className="text-xs text-parchment/50">{emptyMessage}</p>}
      {error && <p className="text-xs text-spark-orange">{error}</p>}
      {success && <p className="text-xs text-claw-green">{success}</p>}

      {preview && (
        <div className="space-y-2 rounded-lg border border-parchment/15 p-3 text-xs text-parchment/80">
          <p>
            <span className="text-parchment/40">Invoice </span>
            <span className="font-mono">{preview.invoiceId}</span>
            <span className="text-parchment/40"> · {preview.status}</span>
            {preview.stripeSubscriptionStatus ? (
              <span className="text-parchment/40"> · sub {preview.stripeSubscriptionStatus}</span>
            ) : null}
          </p>
          <p>
            <span className="text-parchment/40">Amount </span>
            {preview.amountLabel}
          </p>
          <p>
            <span className="text-parchment/40">Period </span>
            {preview.periodStart ? <LocalDateTime iso={preview.periodStart} style="date" /> : "unknown"}
            {" through "}
            {preview.periodEnd ? <LocalDateTime iso={preview.periodEnd} style="date" /> : "unknown"}
          </p>
          {(preview.declineCode || preview.failureMessage || previewCard) && (
            <p>
              <span className="text-parchment/40">Last decline </span>
              {[preview.failureCode, preview.declineCode, preview.adviceCode].filter(Boolean).join(" / ") ||
                preview.failureMessage}
              {previewCard ? ` on ${previewCard}` : ""}
              {preview.failureMessage ? `. ${preview.failureMessage}` : ""}
            </p>
          )}
          {preview.blocker && <p className="text-spark-orange">{preview.blocker}</p>}
          {!preview.blocker && !confirming && (
            <Button size="sm" onClick={() => setConfirming(true)}>
              {preview.alreadyPaid ? "Reinstate paid invoice" : "Retry payment & reinstate"}
            </Button>
          )}
          {confirming && (
            <div className="space-y-2 rounded-lg border border-spark-orange/30 bg-spark-orange/5 p-3">
              <p>
                {preview.alreadyPaid
                  ? `This invoice is already paid (${preview.amountLabel}). Restore service for the paid period?`
                  : `Charge the card on file ${preview.amountLabel} once, then restore service if it goes through?`}
              </p>
              <div className="flex gap-2">
                <Button size="sm" onClick={confirm} loading={busy}>
                  Confirm
                </Button>
                <Button size="sm" variant="secondary" onClick={() => setConfirming(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {decline && (
        <div className="space-y-2 rounded-lg border border-spark-orange/30 p-3 text-xs text-parchment/80">
          <p>The card was declined. Nothing else was changed.</p>
          <p>
            {[decline.failureCode, decline.declineCode, decline.adviceCode].filter(Boolean).join(" / ")}
            {declineCard ? ` on ${declineCard}` : ""}
            {decline.failureMessage ? `. ${decline.failureMessage}` : ""}
          </p>
          {decline.hostedInvoiceUrl && (
            <div className="space-y-1">
              <textarea
                readOnly
                value={decline.hostedInvoiceUrl}
                rows={2}
                onFocus={(e) => e.currentTarget.select()}
                className="w-full rounded border border-parchment/10 bg-ink/40 p-2 font-mono text-[10px] text-parchment/80"
              />
              <Button size="sm" variant="secondary" onClick={() => copyUrl(decline.hostedInvoiceUrl as string)}>
                {copied ? "Copied" : "Copy payment link"}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
