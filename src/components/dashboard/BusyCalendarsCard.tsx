"use client";

/**
 * Bookings setting: which calendars the coworker reads, and which extra
 * calendars also receive a copy of a new booking.
 *
 * Read is on for every connected calendar until the owner unchecks it.
 * Write is on for the booking calendar only, until the owner checks
 * another Google, Outlook, or CalDAV calendar.
 */

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Card } from "@/components/ui/Card";

type AccountWarning = { ref: string; reason: "unreadable" };

type Account = {
  ref: string;
  provider: string;
  label: string;
  email: string | null;
  alwaysIncluded: boolean;
  selected: boolean;
  write: boolean;
  canWrite: boolean;
  needsReauth: boolean;
};

type WriteChoice = {
  ref: string;
  email: string | null;
  provider: string;
  label: string;
};

type Loaded = {
  accountEmail: string | null;
  accounts: Account[];
  accountWarnings: AccountWarning[];
  staleAccounts: boolean;
  writeCalendarId: string | null;
  writeCalendarName: string | null;
  writeAccountEmail: string | null;
  writeAccountRef: string | null;
  chosenWriteAccountRef: string | null;
  busyReadRef: string | null;
  mismatch: boolean;
  ownerCopy: boolean;
  ownerWriteSuppressed: boolean;
  writeAccountChoices: WriteChoice[];
};

export function BusyCalendarsCard({ businessId }: { businessId: string }) {
  const t = useTranslations("dashboard.bookings");
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [pending, setPending] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);

  const api = `/api/dashboard/booking-page/busy-calendars?businessId=${encodeURIComponent(businessId)}`;

  const applyBody = useCallback((data: Record<string, unknown>) => {
    setLoaded({
      accountEmail: typeof data.accountEmail === "string" ? data.accountEmail : null,
      accounts: Array.isArray(data.accounts) ? (data.accounts as Account[]) : [],
      accountWarnings: Array.isArray(data.accountWarnings)
        ? (data.accountWarnings as AccountWarning[])
        : [],
      staleAccounts: data.staleAccounts === true,
      writeCalendarId: typeof data.writeCalendarId === "string" ? data.writeCalendarId : null,
      writeCalendarName: typeof data.writeCalendarName === "string" ? data.writeCalendarName : null,
      writeAccountEmail: typeof data.writeAccountEmail === "string" ? data.writeAccountEmail : null,
      writeAccountRef: typeof data.writeAccountRef === "string" ? data.writeAccountRef : null,
      chosenWriteAccountRef:
        typeof data.chosenWriteAccountRef === "string" ? data.chosenWriteAccountRef : null,
      busyReadRef: typeof data.busyReadRef === "string" ? data.busyReadRef : null,
      mismatch: data.mismatch === true,
      ownerCopy: data.ownerCopy === true,
      ownerWriteSuppressed: data.ownerWriteSuppressed === true,
      writeAccountChoices: Array.isArray(data.writeAccountChoices)
        ? (data.writeAccountChoices as WriteChoice[])
        : []
    });
  }, []);

  const load = useCallback(async () => {
    setLoadFailed(false);
    setPending(true);
    try {
      const res = await fetch(api);
      const body = await res.json();
      if (!res.ok || !body.ok) throw new Error("load failed");
      applyBody(body.data ?? {});
    } catch {
      setLoadFailed(true);
    } finally {
      setPending(false);
    }
  }, [api, applyBody]);

  useEffect(() => {
    void (async () => {
      await load();
    })();
  }, [load]);

  const save = useCallback(
    async (body: {
      readExclusions: string[];
      writeExtras: string[];
      writeAccountRef?: string | null;
      ownerWriteSuppressed?: boolean;
    }) => {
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
        applyBody(payload.data ?? {});
        setSavedNote(t("busyCalendarsSaved"));
      } catch {
        setError(t("busyCalendarsSaveFailed"));
      } finally {
        setSaving(false);
      }
    },
    [api, applyBody, t]
  );

  const listsFrom = (accounts: Account[], busyReadRef: string | null) => ({
    readExclusions: accounts.filter((row) => !row.alwaysIncluded && !row.selected).map((row) => row.ref),
    // The busy-read account's checkbox is the owner-copy switch. It is not
    // a write extra, or a later choice of that account would book it twice.
    writeExtras: accounts
      .filter((row) => row.canWrite && row.write && row.ref !== busyReadRef)
      .map((row) => row.ref)
  });

  const settingsFrom = (accounts: Account[], loadedNow: Loaded) => ({
    ...listsFrom(accounts, loadedNow.busyReadRef),
    writeAccountRef: loadedNow.chosenWriteAccountRef,
    ownerWriteSuppressed: loadedNow.ownerWriteSuppressed
  });

  const toggleRead = (account: Account) => {
    if (!loaded || account.alwaysIncluded) return;
    if (account.needsReauth && !account.selected) return;
    const accounts = loaded.accounts.map((row) => {
      if (row.ref !== account.ref) return row;
      const selected = !row.selected;
      return { ...row, selected, write: selected ? row.write : false };
    });
    void save(settingsFrom(accounts, loaded));
  };

  const toggleWrite = (account: Account) => {
    if (!loaded || !account.canWrite) return;
    if (account.needsReauth && !account.write) return;
    const turningOn = !account.write;
    const accounts = loaded.accounts.map((row) => {
      if (row.ref !== account.ref) return row;
      return { ...row, write: turningOn, selected: turningOn ? true : row.selected };
    });
    const ownerWriteSuppressed =
      loaded.busyReadRef && account.ref === loaded.busyReadRef
        ? !turningOn
        : loaded.ownerWriteSuppressed;
    void save({
      ...listsFrom(accounts, loaded.busyReadRef),
      writeAccountRef: loaded.chosenWriteAccountRef,
      ownerWriteSuppressed
    });
  };

  const chooseWriteAccount = (ref: string) => {
    if (!loaded) return;
    void save({
      ...listsFrom(loaded.accounts, loaded.busyReadRef),
      writeAccountRef: ref.length > 0 ? ref : null,
      ownerWriteSuppressed: loaded.ownerWriteSuppressed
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

  const warningForAccount = (ref: string) =>
    loaded.accountWarnings.find((warning) => warning.ref === ref);

  return (
    <Card>
      <h2 className="text-base font-semibold text-parchment">{t("busyCalendarsTitle")}</h2>
      <p className="mt-1 text-sm text-parchment/60">{t("busyCalendarsBody")}</p>
      {loaded.accountEmail ? (
        <p className="mt-2 text-sm text-parchment/80">
          {t("busyCalendarsAccount", { email: loaded.accountEmail })}
        </p>
      ) : null}
      <p className="mt-2 text-sm text-parchment/80">
        {loaded.writeCalendarName && loaded.writeAccountEmail
          ? t("busyCalendarsWriteTo", {
              calendar: loaded.writeCalendarName,
              email: loaded.writeAccountEmail
            })
          : loaded.writeAccountEmail
            ? t("busyCalendarsWriteToPrimary", { email: loaded.writeAccountEmail })
            : t("busyCalendarsWriteUnknown")}
      </p>
      {loaded.writeCalendarId ? (
        <p className="mt-1 text-xs text-parchment/50">
          {t("busyCalendarsCalendarId", { id: loaded.writeCalendarId })}
        </p>
      ) : null}
      {loaded.mismatch ? (
        <p className="mt-2 text-sm text-amber-200">{t("busyCalendarsMismatch")}</p>
      ) : null}
      {loaded.ownerCopy ? (
        <p className="mt-1 text-sm text-parchment/60">{t("busyCalendarsOwnerCopy")}</p>
      ) : null}
      {loaded.writeAccountChoices.length > 0 ? (
        <label className="mt-3 block text-sm text-parchment/80">
          {t("busyCalendarsWriteChoose")}
          <select
            className="mt-1 block w-full rounded-md border border-parchment/20 bg-transparent px-2 py-1.5 text-sm text-parchment"
            value={loaded.chosenWriteAccountRef ?? ""}
            disabled={saving}
            onChange={(event) => chooseWriteAccount(event.target.value)}
          >
            <option value="">{t("busyCalendarsWriteDefault")}</option>
            {loaded.writeAccountChoices.map((choice) => (
              <option key={choice.ref} value={choice.ref}>
                {choice.label}
              </option>
            ))}
          </select>
        </label>
      ) : null}

      {loaded.accounts.length === 0 ? (
        <p className="mt-3 text-sm text-parchment/60">
          {t("busyCalendarsNoneConnected")}{" "}
          <Link href="/dashboard/integrations" className="text-parchment underline">
            {t("busyCalendarsIntegrations")}
          </Link>
        </p>
      ) : (
        <fieldset className="mt-4 space-y-2" disabled={saving}>
          <legend className="text-sm font-medium text-parchment">{t("busyCalendarsAccounts")}</legend>
          {loaded.accounts.map((account) => {
            const accountWarning = warningForAccount(account.ref);
            return (
              <div
                key={account.ref}
                className="rounded-md border border-parchment/15 px-3 py-2"
              >
                <span className="block truncate text-sm text-parchment">{account.label}</span>
                <label className="mt-2 flex items-center gap-2 text-sm text-parchment/80">
                  <input
                    type="checkbox"
                    checked={account.alwaysIncluded || account.selected}
                    disabled={
                      saving || account.alwaysIncluded || (account.needsReauth && !account.selected)
                    }
                    onChange={() => toggleRead(account)}
                  />
                  {t("busyCalendarsRead")}
                  {account.alwaysIncluded ? (
                    <span className="text-xs text-parchment/40">{t("busyCalendarsReadLocked")}</span>
                  ) : null}
                </label>
                {account.canWrite || account.alwaysIncluded ? (
                  <label className="mt-1 flex items-center gap-2 text-sm text-parchment/80">
                    <input
                      type="checkbox"
                      checked={account.write}
                      disabled={
                        saving ||
                        account.alwaysIncluded ||
                        !account.canWrite ||
                        (account.needsReauth && !account.write)
                      }
                      onChange={() => toggleWrite(account)}
                    />
                    {t("busyCalendarsWrite")}
                    {account.alwaysIncluded ? (
                      <span className="text-xs text-parchment/40">{t("busyCalendarsWriteLocked")}</span>
                    ) : null}
                  </label>
                ) : null}
                {account.needsReauth ? (
                  <span className="mt-1 block text-xs text-red-300">{t("busyCalendarsNeedsReauth")}</span>
                ) : null}
                {accountWarning ? (
                  <span className="mt-1 block text-xs text-red-300">
                    {t("busyCalendarsUnreadableAccount")}
                  </span>
                ) : null}
              </div>
            );
          })}
        </fieldset>
      )}

      {loaded.staleAccounts ? (
        <div className="mt-3">
          <p className="text-sm text-red-300">{t("busyCalendarsStale")}</p>
          <button
            type="button"
            disabled={saving}
            onClick={() => void save(settingsFrom(loaded.accounts, loaded))}
            className="mt-2 rounded-md border border-parchment/20 px-3 py-1.5 text-xs text-parchment/70 hover:border-parchment/40 disabled:opacity-40"
          >
            {t("busyCalendarsClearStale")}
          </button>
        </div>
      ) : null}

      {error ? <p className="mt-3 text-sm text-red-400">{error}</p> : null}
      {savedNote ? <p className="mt-3 text-sm text-parchment/60">{savedNote}</p> : null}
    </Card>
  );
}
