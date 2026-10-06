"use client";

/**
 * Bookings setting: which calendars block open times.
 *
 * The primary action connects another Google account. That account's main
 * calendar blocks open times without a share step or a pasted id. New
 * bookings still go to the shared write calendar on the booking connection.
 *
 * Pasting a calendar id stays available, collapsed, for a calendar the
 * booking account can already see.
 */

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { normalizeBusyCalendarIdsForSave } from "@/lib/calendar-tools/busy-calendars";

type Warning = { id: string; reason: "not_shared" | "unreadable" };
type BusyStatus = "ok" | "unreadable" | "needs_reauth";
type BusyAccount = { id: string; email: string | null; status: BusyStatus };

type Loaded = {
  accountEmail: string | null;
  calendarIds: string[];
  warnings: Warning[];
  accessCheck: "ok" | "unavailable" | null;
  busyAccounts: BusyAccount[];
};

const BUSY_ACCOUNT_CODES = [
  "connected",
  "cancelled",
  "failed",
  "already_booking",
  "limit",
  "not_google"
] as const;

type BusyAccountCode = (typeof BUSY_ACCOUNT_CODES)[number];

function isBusyAccountCode(value: string): value is BusyAccountCode {
  return (BUSY_ACCOUNT_CODES as readonly string[]).includes(value);
}

export function BusyCalendarsCard({ businessId }: { businessId: string }) {
  const t = useTranslations("dashboard.bookings");
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [connectNote, setConnectNote] = useState<{ tone: "ok" | "bad"; text: string } | null>(
    null
  );
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const api = `/api/dashboard/booking-page/busy-calendars?businessId=${encodeURIComponent(businessId)}`;

  const connectMessage = useCallback(
    (code: string): { tone: "ok" | "bad"; text: string } => {
      switch (code) {
        case "connected":
          return { tone: "ok", text: t("busyAccountsConnected") };
        case "cancelled":
          return { tone: "bad", text: t("busyAccountsCancelled") };
        case "already_booking":
          return { tone: "bad", text: t("busyAccountsAlreadyBooking") };
        case "limit":
          return { tone: "bad", text: t("busyAccountsLimit") };
        case "not_google":
          return { tone: "bad", text: t("busyAccountsNotGoogle") };
        default:
          return { tone: "bad", text: t("busyAccountsFailed") };
      }
    },
    [t]
  );

  const applyLoaded = useCallback((data: {
    accountEmail?: string | null;
    calendarIds?: string[];
    warnings?: Warning[];
    accessCheck?: string | null;
    busyAccounts?: BusyAccount[];
  }) => {
    const calendarIds = data.calendarIds ?? [];
    const busyAccounts = Array.isArray(data.busyAccounts) ? data.busyAccounts : [];
    setLoaded({
      accountEmail: data.accountEmail ?? null,
      calendarIds,
      warnings: Array.isArray(data.warnings) ? data.warnings : [],
      accessCheck: data.accessCheck === "unavailable" ? "unavailable" : data.accessCheck === "ok" ? "ok" : null,
      busyAccounts
    });
    if (calendarIds.length > 0) setAdvancedOpen(true);
  }, []);

  const load = useCallback(async () => {
    setLoadFailed(false);
    setPending(true);
    try {
      const res = await fetch(api);
      const body = await res.json();
      if (!res.ok || !body.ok) throw new Error("load failed");
      if (body.data.provider !== "google") {
        setLoaded(null);
        return;
      }
      applyLoaded(body.data);
    } catch {
      setLoadFailed(true);
    } finally {
      setPending(false);
    }
  }, [api, applyLoaded]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get("busyAccount");
    if (!code) return;
    setConnectNote(connectMessage(isBusyAccountCode(code) ? code : "failed"));
    params.delete("busyAccount");
    const next = params.toString();
    const path = `${window.location.pathname}${next ? `?${next}` : ""}${window.location.hash}`;
    window.history.replaceState(null, "", path);
  }, [connectMessage]);

  const save = useCallback(
    async (calendarIds: string[]) => {
      setSaving(true);
      setError(null);
      setSavedNote(null);
      try {
        const res = await fetch(api, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ calendarIds })
        });
        const body = await res.json();
        if (!res.ok || !body.ok) {
          setError(t("busyCalendarsSaveFailed"));
          return;
        }
        const accessCheck = body.data.accessCheck === "unavailable" ? "unavailable" : "ok";
        applyLoaded({ ...body.data, accessCheck });
        if (Array.isArray(body.data.warnings) && body.data.warnings.length > 0) {
          setAdvancedOpen(true);
        }
        setDraft("");
        setSavedNote(
          accessCheck === "unavailable" ? t("busyCalendarsProbeFailed") : t("busyCalendarsSaved")
        );
      } catch {
        setError(t("busyCalendarsSaveFailed"));
      } finally {
        setSaving(false);
      }
    },
    [api, applyLoaded, t]
  );

  const addCalendar = () => {
    if (!loaded) return;
    const next = [...loaded.calendarIds, draft];
    const normalized = normalizeBusyCalendarIdsForSave(next);
    if (!normalized.ok) {
      setError(
        normalized.detail === "too_many" ? t("busyCalendarsLimit") : t("busyCalendarsInvalid")
      );
      setAdvancedOpen(true);
      return;
    }
    if (normalized.ids.length === loaded.calendarIds.length) return;
    void save(normalized.ids);
  };

  const removeCalendar = (id: string) => {
    if (!loaded) return;
    void save(loaded.calendarIds.filter((existing) => existing.toLowerCase() !== id.toLowerCase()));
  };

  const disconnectAccount = async (id: string) => {
    setSaving(true);
    setError(null);
    setSavedNote(null);
    try {
      const res = await fetch(api, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id })
      });
      const body = await res.json();
      if (!res.ok || !body.ok) {
        setError(t("busyAccountsDisconnectFailed"));
        return;
      }
      await load();
    } catch {
      setError(t("busyAccountsDisconnectFailed"));
    } finally {
      setSaving(false);
    }
  };

  const startConnect = () => {
    // Full document load: the connect route 302s to Google's consent screen.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.href = `/api/integrations/google/busy-connect?businessId=${encodeURIComponent(businessId)}`;
  };

  if (loadFailed) {
    return (
      <Card>
        <p className="text-sm text-red-400">{t("busyCalendarsLoadFailed")}</p>
      </Card>
    );
  }
  if (pending || !loaded) {
    if (pending) {
      return (
        <Card>
          <p className="text-sm text-parchment/50">{t("loading")}</p>
        </Card>
      );
    }
    return null;
  }

  const warningFor = (id: string) =>
    loaded.warnings.find((warning) => warning.id.toLowerCase() === id.toLowerCase());

  const accountStatus = (status: BusyStatus) => {
    if (status === "needs_reauth") return t("busyAccountsNeedsReauth");
    if (status === "unreadable") return t("busyAccountsUnreadable");
    return null;
  };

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

      <div className="mt-4 space-y-2">
        <Button type="button" variant="primary" size="sm" onClick={startConnect} disabled={saving}>
          {t("busyAccountsConnect")}
        </Button>
        <p className="text-xs text-parchment/40">{t("busyAccountsHelp")}</p>
      </div>

      {loaded.busyAccounts.length === 0 ? (
        <p className="mt-4 text-sm text-parchment/50">{t("busyAccountsEmpty")}</p>
      ) : (
        <ul className="mt-4 space-y-2">
          {loaded.busyAccounts.map((account) => {
            const status = accountStatus(account.status);
            return (
              <li
                key={account.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-parchment/15 px-3 py-2"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm text-parchment">
                    {account.email ?? t("busyAccountsUnknown")}
                  </p>
                  {status ? <p className="mt-1 text-xs text-red-300">{status}</p> : null}
                </div>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void disconnectAccount(account.id)}
                  className="rounded-md border border-parchment/20 px-3 py-1.5 text-xs text-parchment/60 hover:border-parchment/40 disabled:opacity-40"
                >
                  {t("busyAccountsDisconnect")}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {connectNote ? (
        <p className={`mt-2 text-sm ${connectNote.tone === "ok" ? "text-claw-green" : "text-red-400"}`}>
          {connectNote.text}
        </p>
      ) : null}
      {error ? <p className="mt-2 text-sm text-red-400">{error}</p> : null}

      <details
        className="mt-6 border-t border-parchment/10 pt-4"
        open={advancedOpen}
        onToggle={(event) => setAdvancedOpen((event.target as HTMLDetailsElement).open)}
      >
        <summary className="cursor-pointer text-sm text-parchment/50">
          {t("busyCalendarsAdvanced")}
        </summary>
        <p className="mt-2 text-xs text-parchment/40">{t("busyCalendarsHow")}</p>

        {loaded.calendarIds.length === 0 ? (
          <p className="mt-4 text-sm text-parchment/50">{t("busyCalendarsEmpty")}</p>
        ) : (
          <ul className="mt-4 space-y-2">
            {loaded.calendarIds.map((id) => {
              const warning = warningFor(id);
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
          className="mt-4 flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            addCalendar();
          }}
        >
          <label className="sr-only" htmlFor="busy-calendar-id">
            {t("busyCalendarsAdvanced")}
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
            className="rounded-md border border-claw-green/50 px-3 py-2 text-xs text-claw-green hover:bg-claw-green/10 disabled:opacity-40"
          >
            {t("busyCalendarsAdd")}
          </button>
        </form>
        {savedNote ? <p className="mt-2 text-sm text-claw-green">{savedNote}</p> : null}
      </details>
    </Card>
  );
}
