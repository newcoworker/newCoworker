"use client";

/**
 * Bookings setting: extra Google calendars whose busy time blocks the
 * public page and calendar_find_slots. The shared write calendar
 * stays the place new bookings are written.
 */

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Card } from "@/components/ui/Card";
import { normalizeBusyCalendarIdsForSave } from "@/lib/calendar-tools/busy-calendars";

type Warning = { id: string; reason: "not_shared" | "unreadable" };

type Loaded = {
  accountEmail: string | null;
  calendarIds: string[];
  warnings: Warning[];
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
      setLoaded({
        accountEmail: body.data.accountEmail ?? null,
        calendarIds: body.data.calendarIds ?? [],
        warnings: [],
        accessCheck: null
      });
    } catch {
      setLoadFailed(true);
    } finally {
      setPending(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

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
        setLoaded({
          accountEmail: body.data.accountEmail ?? null,
          calendarIds: body.data.calendarIds ?? [],
          warnings: Array.isArray(body.data.warnings) ? body.data.warnings : [],
          accessCheck
        });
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
    [api, t]
  );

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
    void save(normalized.ids);
  };

  const removeCalendar = (id: string) => {
    if (!loaded) return;
    void save(loaded.calendarIds.filter((existing) => existing.toLowerCase() !== id.toLowerCase()));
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
          {t("busyCalendarsTitle")}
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
      {error ? <p className="mt-2 text-sm text-red-400">{error}</p> : null}
      {savedNote ? <p className="mt-2 text-sm text-claw-green">{savedNote}</p> : null}
    </Card>
  );
}
