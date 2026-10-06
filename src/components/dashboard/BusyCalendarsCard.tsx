"use client";

/**
 * Bookings setting: which connected accounts block open times.
 *
 * The account list is the primary path. A collapsed paste box remains for
 * a calendar id the booking Google account can already see. New bookings
 * still write to the shared booking calendar.
 */

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Card } from "@/components/ui/Card";
import { normalizeBusyCalendarIdsForSave } from "@/lib/calendar-tools/busy-calendars";

type PasteWarning = { id: string; reason: "not_shared" | "unreadable" };
type AccountWarning = { ref: string; reason: "unreadable" };

type Account = {
  ref: string;
  provider: "google" | "microsoft" | "caldav";
  label: string;
  email: string | null;
  alwaysIncluded: boolean;
  selected: boolean;
  needsReauth: boolean;
};

type Loaded = {
  provider: string | null;
  accountEmail: string | null;
  accounts: Account[];
  accountWarnings: AccountWarning[];
  staleAccounts: boolean;
  calendarIds: string[];
  warnings: PasteWarning[];
  accessCheck: "ok" | "unavailable" | null;
};

export function BusyCalendarsCard({ businessId }: { businessId: string }) {
  const t = useTranslations("dashboard.bookings");
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);

  const api = `/api/dashboard/booking-page/busy-calendars?businessId=${encodeURIComponent(businessId)}`;

  const applyBody = useCallback((data: Record<string, unknown>, keepNotes: boolean) => {
    const accessCheck =
      data.accessCheck === "unavailable" ? "unavailable" : data.accessCheck === "ok" ? "ok" : null;
    setLoaded({
      provider: typeof data.provider === "string" ? data.provider : null,
      accountEmail: typeof data.accountEmail === "string" ? data.accountEmail : null,
      accounts: Array.isArray(data.accounts) ? (data.accounts as Account[]) : [],
      accountWarnings: Array.isArray(data.accountWarnings)
        ? (data.accountWarnings as AccountWarning[])
        : [],
      staleAccounts: data.staleAccounts === true,
      calendarIds: Array.isArray(data.calendarIds) ? (data.calendarIds as string[]) : [],
      warnings: Array.isArray(data.warnings) ? (data.warnings as PasteWarning[]) : [],
      accessCheck
    });
    if (!keepNotes) return;
    if (accessCheck === "unavailable") setSavedNote(t("busyCalendarsProbeFailed"));
  }, [t]);

  const load = useCallback(async () => {
    setLoadFailed(false);
    setPending(true);
    try {
      const res = await fetch(api);
      const body = await res.json();
      if (!res.ok || !body.ok) throw new Error("load failed");
      applyBody(body.data ?? {}, false);
    } catch {
      setLoadFailed(true);
    } finally {
      setPending(false);
    }
  }, [api, applyBody]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = useCallback(
    async (body: { connectionRefs?: string[]; calendarIds?: string[] }) => {
      setSaving(true);
      setError(null);
      setSavedNote(null);
      try {
        const res = await fetch(api, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body)
        });
        const payload = await res.json();
        if (!res.ok || !payload.ok) {
          setError(t("busyCalendarsSaveFailed"));
          return;
        }
        applyBody(payload.data ?? {}, true);
        if (body.calendarIds) setDraft("");
        if (payload.data?.accessCheck !== "unavailable") setSavedNote(t("busyCalendarsSaved"));
      } catch {
        setError(t("busyCalendarsSaveFailed"));
      } finally {
        setSaving(false);
      }
    },
    [api, applyBody, t]
  );

  const toggleAccount = (account: Account) => {
    if (!loaded || account.alwaysIncluded) return;
    if (account.needsReauth && !account.selected) return;
    const current = loaded.accounts
      .filter((row) => row.selected && !row.alwaysIncluded)
      .map((row) => row.ref);
    const next = account.selected
      ? current.filter((ref) => ref !== account.ref)
      : [...current, account.ref];
    void save({ connectionRefs: next });
  };

  const addCalendar = () => {
    if (!loaded) return;
    const next = [...loaded.calendarIds, draft];
    const normalized = normalizeBusyCalendarIdsForSave(next);
    if (!normalized.ok) {
      setError(
        normalized.detail === "too_many" ? t("busyCalendarsLimit") : t("busyCalendarsInvalid")
      );
      return;
    }
    if (normalized.ids.length === loaded.calendarIds.length) return;
    void save({ calendarIds: normalized.ids });
  };

  const removeCalendar = (id: string) => {
    if (!loaded) return;
    void save({
      calendarIds: loaded.calendarIds.filter((existing) => existing.toLowerCase() !== id.toLowerCase())
    });
  };

  if (loadFailed) {
    return (
      <Card>
        <p className="text-sm text-red-400">{t("busyCalendarsLoadFailed")}</p>
      </Card>
    );
  }
  if (pending || !loaded) {
    return (
      <Card>
        <p className="text-sm text-parchment/50">{t("loading")}</p>
      </Card>
    );
  }

  const extras = loaded.accounts.filter((account) => !account.alwaysIncluded);
  const warningForPaste = (id: string) =>
    loaded.warnings.find((warning) => warning.id.toLowerCase() === id.toLowerCase());
  const warningForAccount = (ref: string) =>
    loaded.accountWarnings.find((warning) => warning.ref === ref);

  return (
    <Card>
      <h2 className="text-base font-semibold text-parchment">{t("busyCalendarsTitle")}</h2>
      <p className="mt-1 text-sm text-parchment/60">{t("busyCalendarsBody")}</p>
      <p className="mt-2 text-sm text-parchment/60">{t("busyCalendarsAlways")}</p>
      {loaded.accountEmail ? (
        <p className="mt-2 text-sm text-parchment/80">
          {t("busyCalendarsAccount", { email: loaded.accountEmail })}
        </p>
      ) : null}

      <fieldset className="mt-4 space-y-2" disabled={saving}>
        <legend className="text-sm font-medium text-parchment">{t("busyCalendarsAccounts")}</legend>
        {loaded.accounts.map((account) => {
            const accountWarning = warningForAccount(account.ref);
            return (
              <label
                key={account.ref}
                className="flex items-start gap-3 rounded-md border border-parchment/15 px-3 py-2"
              >
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={account.alwaysIncluded || account.selected}
                  disabled={
                    saving || account.alwaysIncluded || (account.needsReauth && !account.selected)
                  }
                  onChange={() => toggleAccount(account)}
                />
                <span className="min-w-0">
                  <span className="block truncate text-sm text-parchment">{account.label}</span>
                  {account.alwaysIncluded ? (
                    <span className="mt-1 block text-xs text-parchment/40">
                      {t("busyCalendarsAlwaysAccount")}
                    </span>
                  ) : null}
                  {account.needsReauth ? (
                    <span className="mt-1 block text-xs text-red-300">
                      {t("busyCalendarsNeedsReauth")}
                    </span>
                  ) : null}
                  {accountWarning ? (
                    <span className="mt-1 block text-xs text-red-300">
                      {t("busyCalendarsUnreadableAccount")}
                    </span>
                  ) : null}
                </span>
              </label>
            );
          })}
      </fieldset>

      {loaded.staleAccounts ? (
        <div className="mt-3">
          <p className="text-sm text-red-300">{t("busyCalendarsStale")}</p>
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              const next = loaded.accounts
                .filter((account) => account.selected && !account.alwaysIncluded)
                .map((account) => account.ref);
              void save({ connectionRefs: next });
            }}
            className="mt-2 rounded-md border border-parchment/20 px-3 py-1.5 text-xs text-parchment/70 hover:border-parchment/40 disabled:opacity-40"
          >
            {t("busyCalendarsClearStale")}
          </button>
        </div>
      ) : null}

      {extras.length === 0 ? (
        <p className="mt-3 text-sm text-parchment/60">
          {loaded.accounts.length === 0
            ? t("busyCalendarsNoneConnected")
            : t("busyCalendarsOnlyBooking")}{" "}
          <Link href="/dashboard/integrations" className="text-claw-green hover:underline">
            {t("busyCalendarsIntegrations")}
          </Link>
        </p>
      ) : null}

      {loaded.provider === "google" ? (
        <details className="mt-4">
          <summary className="cursor-pointer text-sm text-parchment/70">
            {t("busyCalendarsPasteSummary")}
            {loaded.calendarIds.length > 0 ? ` (${loaded.calendarIds.length})` : ""}
          </summary>
          <p className="mt-2 text-xs text-parchment/40">{t("busyCalendarsHow")}</p>
          {loaded.calendarIds.length === 0 ? (
            <p className="mt-3 text-sm text-parchment/50">{t("busyCalendarsEmpty")}</p>
          ) : (
            <ul className="mt-3 space-y-2">
              {loaded.calendarIds.map((id) => {
                const warning = warningForPaste(id);
                return (
                  <li
                    key={id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-parchment/15 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm text-parchment">{id}</p>
                      {warning ? (
                        <p className="mt-1 text-xs text-red-300">
                          {warning.reason === "not_shared"
                            ? t("busyCalendarsNotShared")
                            : t("busyCalendarsUnreadable")}
                        </p>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => removeCalendar(id)}
                      className="rounded-md border border-parchment/20 px-3 py-1.5 text-xs text-parchment/60 hover:border-parchment/40 disabled:opacity-40"
                    >
                      {t("busyCalendarsRemove")}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <form
            className="mt-3 flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              addCalendar();
            }}
          >
            <label className="sr-only" htmlFor="busy-calendar-id">
              {t("busyCalendarsPasteSummary")}
            </label>
            <input
              id="busy-calendar-id"
              type="text"
              value={draft}
              maxLength={256}
              placeholder={t("busyCalendarsPlaceholder")}
              disabled={saving}
              onChange={(event) => setDraft(event.target.value)}
              className="min-w-0 flex-1 rounded-md border border-parchment/20 bg-deep-ink px-3 py-2 text-sm text-parchment placeholder:text-parchment/30"
            />
            <button
              type="submit"
              disabled={saving || draft.trim().length === 0}
              className="rounded-md border border-parchment/20 px-3 py-2 text-xs text-parchment/70 hover:border-parchment/40 disabled:opacity-40"
            >
              {t("busyCalendarsAdd")}
            </button>
          </form>
        </details>
      ) : null}

      {error ? <p className="mt-2 text-sm text-red-400">{error}</p> : null}
      {savedNote ? <p className="mt-2 text-sm text-claw-green">{savedNote}</p> : null}
    </Card>
  );
}
