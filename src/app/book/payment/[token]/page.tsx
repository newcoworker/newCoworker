/**
 * Where Square sends the visitor after checkout. The appointment is
 * written by the webhook, so this page only reports the row's status.
 */
import type { Metadata } from "next";
import { getLocale, getTranslations } from "next-intl/server";
import { getSquarePaymentByResume } from "@/lib/db/square-payments";
import { formatSquareMoney, publicPaymentPhase } from "@/lib/square/payloads";

export const dynamic = "force-dynamic";

/** Wall clock stays out of the component body. The page is dynamic, so each request reads a fresh time. */
function phaseAt(status: string, expiresAt: string) {
  return publicPaymentPhase(status, Date.parse(expiresAt), Date.now());
}

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("bookingPage");
  return { title: t("paymentPendingTitle"), robots: { index: false } };
}

export default async function SquarePaymentStatusPage({
  params
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const t = await getTranslations("bookingPage");
  const locale = await getLocale();
  const row = await getSquarePaymentByResume(token);

  if (!row) {
    return (
      <main className="mx-auto w-full max-w-lg px-4 pt-16 text-center">
        <h1 className="text-xl font-semibold text-parchment">{t("paymentMissing")}</h1>
      </main>
    );
  }

  const phase = phaseAt(row.status, row.expires_at);
  const price = formatSquareMoney(row.amount_cents, row.currency, locale);
  const copy =
    phase === "booked"
      ? { title: t("paymentBookedTitle"), body: t("paymentBookedBody") }
      : phase === "pending"
        ? { title: t("paymentPendingTitle"), body: t("paymentPendingBody") }
        : phase === "expired"
          ? { title: t("paymentExpired"), body: "" }
          : phase === "canceled"
            ? { title: t("paymentCanceled"), body: "" }
            : phase === "refunding"
              ? { title: t("paymentRefunding"), body: "" }
              : { title: t("paymentFailed"), body: "" };

  return (
    <main className="mx-auto w-full max-w-lg px-4 pt-16 text-center">
      {phase === "pending" ? <meta httpEquiv="refresh" content="4" /> : null}
      <h1 className="text-xl font-semibold text-parchment">{copy.title}</h1>
      <p className="mt-3 text-sm text-parchment/70">{price}</p>
      {copy.body ? <p className="mt-3 text-sm text-parchment/70">{copy.body}</p> : null}
      {phase === "booked" && row.manage_link ? (
        <p className="mt-6">
          <a className="text-sm text-claw-green underline" href={row.manage_link}>
            {t("bookedManageLinkLabel")}
          </a>
        </p>
      ) : null}
    </main>
  );
}
