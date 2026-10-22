"use client";

/**
 * Book a live meeting for one existing contact.
 *
 * Two entry points share this dialog. The contact page already knows the
 * person, so it passes `contact` and the owner picks a meeting. The bookings
 * page already knows the meeting, so it passes `meeting` and the owner
 * searches for a contact. Either way the confirm call is the contact book
 * route, which reads the saved name, phone, and email and does not create
 * a contact.
 */

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/Button";
import { isDialableContactKey } from "../../../supabase/functions/_shared/contact_key";

export type BookableContact = {
  customerE164: string;
  name: string;
  email: string | null;
};

export type BookableMeeting = {
  id: string;
  name: string;
  durationMinutes: number;
};

type MeetingType = BookableMeeting & { description: string | null };

type Slot = { startIso: string; endIso: string };

type Booked = {
  startLocal: string | null;
  startIso: string;
  videoJoinUrl: string | null;
  manageLink: string | null;
};

type ApiError = {
  code?: string;
  message?: string;
  detail?: string;
  missing?: "name" | "email" | "phone" | null;
  existingStartLocal?: string | null;
};

type ContactHit = {
  id: string;
  customerE164: string;
  displayName: string | null;
  email: string | null;
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function formatInZone(iso: string, timeZone: string, options: Intl.DateTimeFormatOptions): string {
  try {
    return new Intl.DateTimeFormat(undefined, { ...options, timeZone }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function bookEndpoint(businessId: string, customerE164: string): string {
  return `/api/dashboard/customers/${encodeURIComponent(customerE164)}/book?businessId=${encodeURIComponent(businessId)}`;
}

/** Why this saved contact cannot be booked yet, or null when they can. */
function contactGap(contact: BookableContact): "name" | "email" | "phone" | null {
  if (!isDialableContactKey(contact.customerE164)) return "phone";
  if (contact.name.trim().length === 0) return "name";
  const email = contact.email?.trim() ?? "";
  if (!EMAIL_RE.test(email)) return "email";
  return null;
}

export function ContactBookDialog({
  businessId,
  contact,
  meeting
}: {
  businessId: string;
  /** The contact page's person. Null when the owner must search. */
  contact: BookableContact | null;
  /** The meetings-list row. Null when the owner must pick a meeting. */
  meeting: BookableMeeting | null;
}) {
  const t = useTranslations("dashboard.contactBook");
  const router = useRouter();
  const [picked, setPicked] = useState<BookableContact | null>(contact);
  const [search, setSearch] = useState("");
  const [hits, setHits] = useState<ContactHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [loadingMeetings, setLoadingMeetings] = useState(Boolean(contact) && !meeting);
  const [meetings, setMeetings] = useState<MeetingType[] | null>(null);
  const [meetingId, setMeetingId] = useState<string | null>(meeting?.id ?? null);
  const [loadingSlots, setLoadingSlots] = useState(false);
  const [timezone, setTimezone] = useState("UTC");
  const [slots, setSlots] = useState<Slot[] | null>(null);
  const [slotIso, setSlotIso] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [booked, setBooked] = useState<Booked | null>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchGen = useRef(0);
  const slotGen = useRef(0);
  const meetingsLoaded = useRef(false);

  const active = contact ?? picked;
  const gap = active ? contactGap(active) : null;
  const ready = active !== null && gap === null;

  async function loadMeetings(customerE164: string) {
    setError(null);
    try {
      const res = await fetch(bookEndpoint(businessId, customerE164));
      const json = (await res.json()) as {
        ok?: boolean;
        data?: { meetingTypes?: MeetingType[] };
        error?: ApiError;
      };
      if (!json.ok || !json.data?.meetingTypes) {
        setError(json.error?.message ?? t("loadFailed"));
        setMeetings([]);
        return;
      }
      setMeetings(json.data.meetingTypes);
      const first = json.data.meetingTypes[0];
      if (first) {
        setMeetingId(first.id);
        await loadSlots(first.id, customerE164);
      }
    } catch {
      setError(t("loadFailed"));
      setMeetings([]);
    } finally {
      setLoadingMeetings(false);
    }
  }

  async function loadSlots(id: string, customerE164: string) {
    // The meeting picker is usable while the first type's slots are still
    // loading. A slower response must not overwrite the type the owner
    // switched to, or clear that newer request's spinner.
    const gen = ++slotGen.current;
    setLoadingSlots(true);
    setSlots(null);
    setSlotIso(null);
    setWarning(null);
    setBooked(null);
    try {
      const res = await fetch(
        `${bookEndpoint(businessId, customerE164)}&meetingTypeId=${encodeURIComponent(id)}`
      );
      if (slotGen.current !== gen) return;
      const json = (await res.json()) as {
        ok?: boolean;
        data?: { timezone?: string; slots?: Slot[] };
        error?: ApiError;
      };
      if (slotGen.current !== gen) return;
      if (!json.ok || !json.data?.slots) {
        setError(json.error?.detail === "payment_required" ? t("paymentRequired") : t("slotsFailed"));
        setSlots([]);
        return;
      }
      setError(null);
      setTimezone(json.data.timezone ?? "UTC");
      setSlots(json.data.slots);
    } catch {
      if (slotGen.current !== gen) return;
      setError(t("slotsFailed"));
      setSlots([]);
    } finally {
      if (slotGen.current === gen) setLoadingSlots(false);
    }
  }

  async function confirm(allowAdditional: boolean) {
    if (!active || !meetingId || !slotIso || gap) return;
    setSubmitting(true);
    setError(null);
    if (!allowAdditional) setWarning(null);
    try {
      const res = await fetch(bookEndpoint(businessId, active.customerE164), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          meetingTypeId: meetingId,
          startIso: slotIso,
          ...(note.trim() ? { note: note.trim() } : {}),
          ...(allowAdditional ? { allowAdditional: true } : {})
        })
      });
      const json = (await res.json()) as {
        ok?: boolean;
        data?: Booked;
        error?: ApiError;
      };
      if (!json.ok || !json.data) {
        const detail = json.error?.detail;
        if (detail === "already_booked") {
          const when = json.error?.existingStartLocal?.trim();
          setWarning(when ? t("alreadyBody", { name: active.name, when }) : t("alreadyBodyNoTime", { name: active.name }));
          return;
        }
        if (detail === "contact_incomplete") {
          const missing = json.error?.missing;
          setError(
            missing === "email" ? t("needsEmail") : missing === "phone" ? t("needsPhone") : t("needsName")
          );
          return;
        }
        if (detail === "slot_taken") {
          setError(t("slotTaken"));
          if (meetingId) await loadSlots(meetingId, active.customerE164);
          return;
        }
        if (detail === "payment_required") {
          setError(t("paymentRequired"));
          return;
        }
        setError(json.error?.message ?? t("failed"));
        return;
      }
      setBooked(json.data);
      setWarning(null);
      router.refresh();
    } catch {
      setError(t("failed"));
    } finally {
      setSubmitting(false);
    }
  }

  useEffect(() => {
    if (!contact || meeting || meetingsLoaded.current) return;
    meetingsLoaded.current = true;
    void loadMeetings(contact.customerE164);
    // The contact page mounts this once per open. Reloading on every render
    // would discard the slot the owner just picked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contact, meeting]);

  useEffect(() => {
    if (contact) return;
    if (searchTimer.current) clearTimeout(searchTimer.current);
    const q = search.trim().slice(0, 100);
    const gen = ++searchGen.current;
    searchTimer.current = setTimeout(() => {
      if (!q) {
        setHits(null);
        setSearching(false);
        setSearchError(null);
        return;
      }
      setSearching(true);
      setSearchError(null);
      void fetch(
        `/api/dashboard/customers?businessId=${encodeURIComponent(businessId)}&search=${encodeURIComponent(q)}&limit=8`,
        { cache: "no-store" }
      )
        .then(async (res) => {
          if (searchGen.current !== gen) return;
          const json = (await res.json()) as {
            ok?: boolean;
            data?: { customers?: ContactHit[] };
          };
          if (searchGen.current !== gen) return;
          if (!json.ok || !json.data?.customers) {
            setHits([]);
            setSearchError(t("searchFailed"));
            return;
          }
          setHits(json.data.customers);
        })
        .catch(() => {
          if (searchGen.current !== gen) return;
          setHits([]);
          setSearchError(t("searchFailed"));
        })
        .finally(() => {
          if (searchGen.current === gen) setSearching(false);
        });
    }, 250);
    return () => {
      if (searchTimer.current) clearTimeout(searchTimer.current);
    };
  }, [search, businessId, contact, t]);

  function chooseContact(hit: ContactHit) {
    const next: BookableContact = {
      customerE164: hit.customerE164,
      name: (hit.displayName ?? "").trim(),
      email: hit.email
    };
    setPicked(next);
    setSearch("");
    setHits(null);
    setSearchError(null);
    setError(null);
    setWarning(null);
    setBooked(null);
    setSlots(null);
    setSlotIso(null);
    if (meeting && contactGap(next) === null) void loadSlots(meeting.id, next.customerE164);
  }

  const days = new Map<string, Slot[]>();
  for (const slot of slots ?? []) {
    const key = formatInZone(slot.startIso, timezone, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    });
    const list = days.get(key);
    if (list) list.push(slot);
    else days.set(key, [slot]);
  }

  const shownMeetings = meeting ? [meeting] : (meetings ?? []);

  return (
    <div className="space-y-3">
      {meeting ? (
        <p className="text-xs text-parchment/70">{t("forMeeting", { meeting: meeting.name })}</p>
      ) : null}

      {!contact && !picked ? (
        <label className="block text-xs text-parchment/70">
          {t("searchLabel")}
          <input
            className="mt-1 w-full rounded-md border border-parchment/15 bg-deep-ink/40 px-3 py-2 text-sm text-parchment placeholder:text-parchment/30 focus:border-signal-teal focus:outline-none"
            value={search}
            maxLength={100}
            placeholder={t("searchPlaceholder")}
            aria-label={t("searchLabel")}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
      ) : null}

      {searching ? <p className="text-xs text-parchment/50">{t("searching")}</p> : null}
      {searchError ? (
        <p className="text-xs text-spark-orange" role="alert">
          {searchError}
        </p>
      ) : null}
      {hits && hits.length === 0 && !searching && !searchError ? (
        <p className="text-xs text-parchment/70">{t("searchEmpty")}</p>
      ) : null}
      {hits && hits.length > 0 ? (
        <ul className="max-h-40 overflow-y-auto rounded-md border border-parchment/15">
          {hits.map((hit) => (
            <li key={hit.id}>
              <button
                type="button"
                className="block w-full px-3 py-2 text-left text-xs text-parchment/80 hover:bg-parchment/10"
                onClick={() => chooseContact(hit)}
              >
                <span className="font-semibold text-parchment">
                  {hit.displayName?.trim() || hit.customerE164}
                </span>
                <span className="mt-0.5 block text-parchment/50">
                  {hit.customerE164}
                  {hit.email ? ` · ${hit.email}` : ""}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {active && !contact ? (
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-parchment/70">
            {active.name || active.customerE164}
            {active.email ? ` · ${active.email}` : ""}
          </p>
          <button
            type="button"
            className="text-xs text-parchment/50 hover:text-parchment"
            onClick={() => {
              slotGen.current += 1;
              setLoadingSlots(false);
              setPicked(null);
              setSlots(null);
              setSlotIso(null);
              setWarning(null);
              setBooked(null);
              setError(null);
            }}
          >
            {t("changeContact")}
          </button>
        </div>
      ) : null}

      {active && gap ? (
        <p className="text-xs text-parchment/70" role="status">
          {gap === "email" ? t("needsEmail") : gap === "phone" ? t("needsPhone") : t("needsName")}
        </p>
      ) : null}

      {ready && active ? (
        <p className="text-xs text-parchment/70">
          {t("forContact", {
            name: active.name,
            phone: active.customerE164,
            email: active.email ?? ""
          })}
        </p>
      ) : null}

      {loadingMeetings ? <p className="text-xs text-parchment/50">{t("loadingMeetings")}</p> : null}

      {!meeting && meetings && meetings.length === 0 && !loadingMeetings ? (
        <p className="text-xs text-parchment/70">
          {t("noMeetings")}{" "}
          <a href="/dashboard/bookings" className="text-claw-green hover:underline">
            {t("openBookings")}
          </a>
        </p>
      ) : null}

      {!meeting && shownMeetings.length > 0 ? (
        <label className="block text-xs text-parchment/70">
          {t("meetingLabel")}
          <select
            className="mt-1 w-full rounded-md border border-parchment/15 bg-deep-ink/40 px-3 py-2 text-sm text-parchment focus:border-signal-teal focus:outline-none"
            value={meetingId ?? ""}
            onChange={(e) => {
              const id = e.target.value;
              setMeetingId(id);
              setError(null);
              if (active) void loadSlots(id, active.customerE164);
            }}
          >
            {shownMeetings.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name} ({t("minutes", { count: item.durationMinutes })})
              </option>
            ))}
          </select>
        </label>
      ) : null}

      {loadingSlots ? <p className="text-xs text-parchment/50">{t("loadingSlots")}</p> : null}

      {slots && slots.length === 0 && !loadingSlots ? (
        <p className="text-xs text-parchment/70">{t("noSlots")}</p>
      ) : null}

      {slots && slots.length > 0 ? (
        <div className="max-h-64 space-y-3 overflow-y-auto pr-1">
          {[...days.entries()].map(([day, daySlots]) => (
            <div key={day}>
              <p className="mb-1 text-[11px] uppercase tracking-wide text-parchment/40">
                {formatInZone(daySlots[0].startIso, timezone, {
                  weekday: "short",
                  month: "short",
                  day: "numeric"
                })}
              </p>
              <div className="flex flex-wrap gap-2">
                {daySlots.map((slot) => {
                  const selected = slot.startIso === slotIso;
                  return (
                    <button
                      key={slot.startIso}
                      type="button"
                      onClick={() => {
                        setSlotIso(slot.startIso);
                        setWarning(null);
                        setBooked(null);
                      }}
                      className={
                        selected
                          ? "rounded-md bg-claw-green px-2.5 py-1 text-xs font-semibold text-deep-ink"
                          : "rounded-md border border-parchment/20 px-2.5 py-1 text-xs text-parchment/80 hover:border-signal-teal"
                      }
                    >
                      {formatInZone(slot.startIso, timezone, {
                        hour: "numeric",
                        minute: "2-digit"
                      })}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {slotIso && !booked ? (
        <label className="block text-xs text-parchment/70">
          {t("noteLabel")}
          <textarea
            className="mt-1 min-h-16 w-full rounded-md border border-parchment/15 bg-deep-ink/40 px-3 py-2 text-sm text-parchment placeholder:text-parchment/30 focus:border-signal-teal focus:outline-none"
            value={note}
            maxLength={1000}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
      ) : null}

      {warning ? (
        <div className="rounded-md border border-spark-orange/40 px-3 py-2" role="alert">
          <p className="text-xs font-semibold text-parchment">{t("alreadyTitle")}</p>
          <p className="mt-1 text-xs text-parchment/70">{warning}</p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="mt-2"
            loading={submitting}
            onClick={() => void confirm(true)}
          >
            {t("bookAnyway")}
          </Button>
        </div>
      ) : null}

      {slotIso && !booked && !warning ? (
        <Button
          type="button"
          variant="primary"
          size="sm"
          loading={submitting}
          onClick={() => void confirm(false)}
        >
          {submitting ? t("booking") : t("confirm")}
        </Button>
      ) : null}

      {booked ? (
        <div className="space-y-1 text-xs text-parchment/80" role="status">
          <p className="text-claw-green">{t("booked", { when: booked.startLocal ?? booked.startIso })}</p>
          {booked.videoJoinUrl ? (
            <a
              href={booked.videoJoinUrl}
              className="text-claw-green hover:underline"
              target="_blank"
              rel="noopener noreferrer"
            >
              {t("videoLink")}
            </a>
          ) : null}
          {booked.manageLink ? (
            <a href={booked.manageLink} className="block text-claw-green hover:underline">
              {t("manageLink")}
            </a>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <p className="text-xs text-spark-orange" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
