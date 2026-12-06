"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Card } from "@/components/ui/Card";

type Props = {
  businessId: string;
  customerE164: string;
  /** Numbers an import carried for this contact that did not match its phone. */
  mismatches: string[];
};

type Action = "use" | "alias" | "dismiss";

/**
 * Review for imported phone numbers held off this contact (PR #2320).
 * Each number is review-only: it was never added to the contact and no flow
 * ever texts it. The owner picks per number: use it as the contact's number
 * (history kept, the old number becomes an alias), add it as a second
 * number (alias), or dismiss it. A refused "use" (opted out,
 * do-not-contact, owned by another contact) leaves the number listed with
 * the server's reason.
 */
export function ImportedPhoneReview(props: Props) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const mismatches = props.mismatches ?? [];
  if (mismatches.length === 0) return null;

  async function act(phone: string, action: Action) {
    if (action === "use") {
      const ok = window.confirm(
        `Use ${phone} as this contact's number?\n\nNotes, summary, and interaction counts stay on this profile, and ${props.customerE164} becomes a second number on it. This cannot be undone.`
      );
      if (!ok) return;
    }
    const key = `${action}:${phone}`;
    setBusy(key);
    setErrorMsg(null);
    try {
      const res = await fetch(
        `/api/dashboard/customers/${encodeURIComponent(
          props.customerE164
        )}/phone-mismatches?businessId=${encodeURIComponent(props.businessId)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, phone })
        }
      );
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        data?: { mismatches?: string[]; customerE164?: string };
        error?: { message?: string };
      } | null;
      if (!res.ok) {
        throw new Error(json?.error?.message || `HTTP ${res.status}`);
      }
      // A rekey moves the profile: land on its new page. The other actions
      // keep this page and refresh it so the list re-renders.
      if (action === "use" && json?.data?.customerE164 && json.data.customerE164 !== props.customerE164) {
        router.push(
          `/dashboard/customers/${encodeURIComponent(json.data.customerE164)}`
        );
      }
      router.refresh();
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card>
      <div id="imported-phones">
        <h2 className="text-sm font-semibold text-parchment">
          Imported phone numbers waiting for review
        </h2>
        <p className="text-xs text-parchment/50 mt-0.5">
          An import carried these numbers for this contact&apos;s email, but the
          contact already had a different phone. They were kept for review and
          never added, and no message ever goes to them until you pick one.
        </p>
      </div>
      {errorMsg && (
        <p className="mt-3 text-xs text-red-300 border border-red-400/30 bg-red-400/5 rounded-lg px-3 py-2">
          {errorMsg}
        </p>
      )}
      <ul className="mt-3 space-y-3">
        {mismatches.map((phone) => (
          <li key={phone} className="border-t border-parchment/10 pt-3 first:border-t-0 first:pt-0">
            <p className="text-sm text-parchment/90 font-mono">{phone}</p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void act(phone, "use")}
                disabled={busy !== null}
                className="rounded-lg bg-claw-green text-deep-ink px-3 py-1.5 text-xs font-semibold hover:bg-claw-green/90 transition-colors disabled:opacity-40"
              >
                {busy === `use:${phone}` ? "Using…" : "Use this number"}
              </button>
              <button
                type="button"
                onClick={() => void act(phone, "alias")}
                disabled={busy !== null}
                className="rounded-lg border border-parchment/20 text-parchment/80 px-3 py-1.5 text-xs hover:bg-parchment/5 transition-colors disabled:opacity-40"
              >
                {busy === `alias:${phone}` ? "Adding…" : "Add as second number"}
              </button>
              <button
                type="button"
                onClick={() => void act(phone, "dismiss")}
                disabled={busy !== null}
                className="rounded-lg border border-parchment/20 text-parchment/80 px-3 py-1.5 text-xs hover:bg-parchment/5 transition-colors disabled:opacity-40"
              >
                {busy === `dismiss:${phone}` ? "Dismissing…" : "Dismiss"}
              </button>
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}
