"use client";

/**
 * Book a live meeting for the contact open on this page.
 *
 * The owner picks a meeting type and an open slot. Name, phone, and email
 * come from the saved contact and are not collected again. Confirming goes
 * through the same booking write as the public page.
 */

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";

type MeetingType = {
  id: string;
  name: string;
  durationMinutes: number;
  description: string | null;
};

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

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function formatInZone(iso: string, timeZone: string, options: Intl.DateTimeFormatOptions): string {
  try {
    return new Intl.DateTimeFormat(undefined, { ...options, timeZone }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function ContactBookAction({
  businessId,
  customerE164,
  contactName,
  contactEmail
}: {
  businessId: string;
  customerE164: string;
  contactName: string;
  contactEmail: string | null;
}) {
  const t = useTranslations("dashboard.contactBook");
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [loadingMeetings, setLoadingMeetings] = useState(false);
  const [meetings, setMeetings] = useState<MeetingType[] | null>(null);
  const [meetingId, setMeetingId] = useState<string | null>(null);
  const [loadingSlots, setLoadingSlots] = useState(false);
  const [timezone, setTimezone] = useState("UTC");
  const [slots, setSlots] = useState<Slot[] | null>(null);
  const [slotIso, setSlotIso] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [booked, setBooked] = useState<Booked | null>(null);

  const name = contactName.trim();
  const email = contactEmail?.trim() ?? "";
  const ready = name.length > 0 && EMAIL_RE.test(email);
  const endpoint = `/api/dashboard/customers/${encodeURIComponent(customerE164)}/book?businessId=${encodeURIComponent(businessId)}`;

  async function loadMeetings() {
    setLoadingMeetings(true);
    setError(null);
    try {
      const res = await fetch(endpoint);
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
        await loadSlots(first.id);
      }
    } catch {
      setError(t("loadFailed"));
      setMeetings([]);
    } finally {
      setLoadingMeetings(false);
    }
  }

  async function loadSlots(id: string) {
    setLoadingSlots(true);
    setSlots(null);
    setSlotIso(null);
    setWarning(null);
    setBooked(null);
    try {
      const res = await fetch(`${endpoint}&meetingTypeId=${encodeURIComponent(id)}`);
      const json = (await res.json()) as {
        ok?: boolean;
        data?: { timezone?: string; slots?: Slot[] };
        error?: ApiError;
      };
      if (!json.ok || !json.data?.slots) {
        setError(json.error?.detail === "payment_required" ? t("paymentRequired") : t("slotsFailed"));
        setSlots([]);
        return;
      }
      setTimezone(json.data.timezone ?? "UTC");
      setSlots(json.data.slots);
    } catch {
      setError(t("slotsFailed"));
      setSlots([]);
    } finally {
      setLoadingSlots(false);
    }
  }

  async function confirm(allowAdditional: boolean) {
    if (!meetingId || !slotIso) return;
    setSubmitting(true);
    setError(null);
    if (!allowAdditional) setWarning(null);
    try {
      const res = await fetch(endpoint, {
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
          setWarning(
            when ? t("alreadyBody", { name, when }) : t("alreadyBodyNoTime", { name })
          );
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
          if (meetingId) await loadSlots(meetingId);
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

  function toggle() {
    const next = !open;
    setOpen(next);
    if (next && meetings === null && ready) void loadMeetings();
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

  return (
    <Card>
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-parchment">{t("title")}</h2>
          <p className="text-xs text-parchment/50 mt-0.5">{t("subtitle")}</p>
        </div>
        <Button type="button" variant="secondary" size="sm" onClick={toggle}>
          {open ? t("close") : t("book")}
        </Button>
      </div>

      {open && !ready && (
        <p className="mt-3 text-xs text-parchment/70" role="status">
          {name.length === 0 ? t("needsName") : t("needsEmail")}
        </p>
      )}

      {open && ready && (
        <div className="mt-3 space-y-3">
          <p className="text-xs text-parchment/70">
            {t("forContact", { name, phone: customerE164, email })}
          </p>

          {loadingMeetings && <p className="text-xs text-parchment/50">{t("loadingMeetings")}</p>}

          {meetings && meetings.length === 0 && !loadingMeetings && (
            <p className="text-xs text-parchment/70">
              {t("noMeetings")}{" "}
              <a href="/dashboard/bookings" className="text-claw-green hover:underline">
                {t("openBookings")}
              </a>
            </p>
          )}

          {meetings && meetings.length > 0 && (
            <label className="block text-xs text-parchment/70">
              {t("meetingLabel")}
              <select
                className="mt-1 w-full rounded-md border border-parchment/15 bg-deep-ink/40 px-3 py-2 text-sm text-parchment focus:border-signal-teal focus:outline-none"
                value={meetingId ?? ""}
                onChange={(e) => {
                  const id = e.target.value;
                  setMeetingId(id);
                  setError(null);
                  void loadSlots(id);
                }}
              >
                {meetings.map((meeting) => (
                  <option key={meeting.id} value={meeting.id}>
                    {meeting.name} ({t("minutes", { count: meeting.durationMinutes })})
                  </option>
                ))}
              </select>
            </label>
          )}

          {loadingSlots && <p className="text-xs text-parchment/50">{t("loadingSlots")}</p>}

          {slots && slots.length === 0 && !loadingSlots && (
            <p className="text-xs text-parchment/70">{t("noSlots")}</p>
          )}

          {slots && slots.length > 0 && (
            <div className="max-h-64 space-y-3 overflow-y-auto pr-1">
              {[...days.entries()].map(([day, daySlots]) => (
                <div key={day}>
                  <p className="text-[11px] uppercase tracking-wide text-parchment/40 mb-1">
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
          )}

          {slotIso && !booked && (
            <label className="block text-xs text-parchment/70">
              {t("noteLabel")}
              <textarea
                className="mt-1 w-full rounded-md border border-parchment/15 bg-deep-ink/40 px-3 py-2 text-sm text-parchment placeholder:text-parchment/30 focus:border-signal-teal focus:outline-none min-h-16"
                value={note}
                maxLength={1000}
                onChange={(e) => setNote(e.target.value)}
              />
            </label>
          )}

          {warning && (
            <div className="rounded-md border border-spark-orange/40 px-3 py-2" role="alert">
              <p className="text-xs font-semibold text-parchment">{t("alreadyTitle")}</p>
              <p className="text-xs text-parchment/70 mt-1">{warning}</p>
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
          )}

          {slotIso && !booked && !warning && (
            <Button
              type="button"
              variant="primary"
              size="sm"
              loading={submitting}
              onClick={() => void confirm(false)}
            >
              {submitting ? t("booking") : t("confirm")}
            </Button>
          )}

          {booked && (
            <div className="text-xs text-parchment/80 space-y-1" role="status">
              <p className="text-claw-green">
                {t("booked", { when: booked.startLocal ?? booked.startIso })}
              </p>
              {booked.videoJoinUrl && (
                <a
                  href={booked.videoJoinUrl}
                  className="text-claw-green hover:underline"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {t("videoLink")}
                </a>
              )}
              {booked.manageLink && (
                <a href={booked.manageLink} className="block text-claw-green hover:underline">
                  {t("manageLink")}
                </a>
              )}
            </div>
          )}

          {error && (
            <p className="text-xs text-spark-orange" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </Card>
  );
}
