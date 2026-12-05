"use client";

/**
 * Client half of the public booking page: two-panel layout (business
 * details left; month calendar, then time list, then confirm form right).
 * Slots come from POST /api/book/slots as raw ISO starts; all grouping and
 * rendering happens in the visitor's selected timezone, so the server
 * never needs to know it.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";

import { LinkifiedText } from "@/components/booking/LinkifiedText";
import { brandCopyColor, readableTextColor } from "@/lib/booking-page/branding";

/** The question shape the server passes down (already validated). */
export type IntakeQuestionView = {
  id: string;
  label: string;
  help?: string;
  type: "choice" | "multi" | "text" | "textarea";
  options?: string[];
  required: boolean;
};

export type PublicBookingStrings = {
  eventTitle: string;
  durationMinutes: string;
  videoCallNote: string;
  selectDateTime: string;
  timezoneLabel: string;
  noSlotsThisMonth: string;
  loadingSlots: string;
  slotsUnavailable: string;
  backToCalendar: string;
  confirmHeading: string;
  nameLabel: string;
  phoneLabel: string;
  emailLabel: string;
  noteLabel: string;
  intakePickOne: string;
  intakeAnswerRequired: string;
  notifyEarlierLabel: string;
  submitButton: string;
  submitting: string;
  payFullNote: string;
  payDepositNote: string;
  submitPayButton: string;
  submittingPay: string;
  paymentUnavailable: string;
  slotTaken: string;
  alreadyBooked: string;
  submitFailed: string;
  checkDetails: string;
  bookedHeading: string;
  bookedBody: string;
  bookedBodyNoInvite: string;
  bookedVideoNote: string;
  bookedVideoLinkLabel: string;
  bookedManageLinkLabel: string;
  poweredBy: string;
  weekdaysShort: string[];
};

type Props = {
  token: string;
  businessName: string;
  /** The page logo URL, or null when the page has none. */
  logoUrl?: string | null;
  /** Hide the "Powered by New Coworker" footer on this page. */
  hidePoweredBy?: boolean;
  /** The page's own colors, each null when unset. Null reads as today's palette. */
  brandColors?: { primary: string | null; text: string | null; background: string | null };
  description: string | null;
  allowedDurations: number[];
  videoCall: boolean;
  /** Provider mode sends a calendar invite email; platform mode does not. */
  sendsInvite: boolean;
  /** Active page locale, carried into the confirmation email. */
  locale: string;
  /** Owner-defined intake questions, already parsed server-side. */
  intakeQuestions: IntakeQuestionView[];
  /**
   * The meeting being booked (/book/<page>/<typeSlug>). When set, the type
   * owns the length, so the duration picker is gone and every fetch
   * carries the slug.
   */
  meetingTypeSlug?: string | null;
  /**
   * Set when this meeting charges. canCollect is false when Square is not
   * connected, and the form explains that instead of booking for free.
   */
  payment?: {
    required: boolean;
    canCollect: boolean;
    kind: "full" | "deposit";
    priceLabel: string | null;
  } | null;
  strings: PublicBookingStrings;
};

type Slot = { startIso: string; endIso: string };

type BookedState = {
  startLocal: string | null;
  startIso: string;
  videoJoinUrl: string | null;
  /** Self-serve reschedule/cancel path for this booking, when it has one. */
  manageLink: string | null;
};

/** "YYYY-MM-DD" of an instant in a timezone. */
function isoDateInZone(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date(iso));
}

function timeLabelInZone(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit"
  }).format(new Date(iso));
}

function monthLabel(year: number, month: number): string {
  return new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric" }).format(
    new Date(Date.UTC(year, month, 15))
  );
}

/**
 * Render a CIVIL date (already computed in the visitor's zone) without any
 * second timezone conversion: formatting `${isoDate}T12:00:00Z` in the
 * visitor zone shifts far-ahead zones (UTC+13/+14) onto the wrong day.
 */
function fullDayLabel(isoDate: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "long",
    month: "long",
    day: "numeric"
  }).format(new Date(`${isoDate}T00:00:00Z`));
}

export function PublicBookingPage({
  token,
  businessName,
  logoUrl,
  hidePoweredBy,
  brandColors,
  description,
  allowedDurations,
  videoCall,
  sendsInvite,
  locale,
  intakeQuestions,
  meetingTypeSlug,
  payment = null,
  strings
}: Props) {
  const browserZone = useMemo(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    []
  );
  const zoneChoices = useMemo(() => {
    const all =
      typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
    return all.includes(browserZone) || all.length === 0 ? all : [browserZone, ...all];
  }, [browserZone]);

  const [timezone, setTimezone] = useState(browserZone);
  const [duration, setDuration] = useState(allowedDurations[0]);
  const [slots, setSlots] = useState<Slot[] | null>(null);
  const [slotsError, setSlotsError] = useState(false);
  const [monthCursor, setMonthCursor] = useState<{ year: number; month: number } | null>(null);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [selectedSlot, setSelectedSlot] = useState<Slot | null>(null);
  const [form, setForm] = useState({ name: "", phone: "", email: "", note: "" });
  // Intake answers keyed by question id; multi answers are string arrays.
  const [intake, setIntake] = useState<Record<string, string | string[]>>({});
  // Question id blocking the submit (a required multi with nothing picked).
  const [intakeError, setIntakeError] = useState<string | null>(null);
  const [notifyEarlier, setNotifyEarlier] = useState(false);
  const [submitState, setSubmitState] = useState<
    "idle" | "submitting" | "slot_taken" | "already_booked" | "invalid" | "failed" | "payment"
  >("idle");
  const [booked, setBooked] = useState<BookedState | null>(null);

  // Monotonic fetch sequence: only the LATEST request may commit state, so
  // an overlapping fetch (duration switch, post-409 refresh) can never pair
  // a stale error banner with fresh slots or vice versa.
  const slotsRequestSeq = useRef(0);
  const loadSlots = useCallback(async () => {
    const seq = slotsRequestSeq.current + 1;
    slotsRequestSeq.current = seq;
    setSlots(null);
    setSlotsError(false);
    try {
      const res = await fetch("/api/book/slots", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token,
          durationMinutes: duration,
          ...(meetingTypeSlug ? { meetingTypeSlug } : {}),
          ...(meetingTypeSlug ? { meetingTypeSlug } : {})
        })
      });
      const body = await res.json();
      if (!res.ok || !body.ok) throw new Error("slots failed");
      if (seq !== slotsRequestSeq.current) return;
      setSlots(body.data.slots as Slot[]);
    } catch {
      if (seq === slotsRequestSeq.current) setSlotsError(true);
    }
  }, [token, duration, meetingTypeSlug]);

  useEffect(() => {
    void (async () => {
      await loadSlots();
    })();
  }, [loadSlots]);

  const slotsByDay = useMemo(() => {
    const map = new Map<string, Slot[]>();
    for (const slot of slots ?? []) {
      const day = isoDateInZone(slot.startIso, timezone);
      const list = map.get(day) ?? [];
      list.push(slot);
      map.set(day, list);
    }
    return map;
  }, [slots, timezone]);

  const firstBookableDay = useMemo(() => {
    const days = [...slotsByDay.keys()].sort();
    return days[0] ?? null;
  }, [slotsByDay]);

  const cursor = useMemo(() => {
    if (monthCursor) return monthCursor;
    const anchor = firstBookableDay ?? isoDateInZone(new Date().toISOString(), timezone);
    return { year: Number(anchor.slice(0, 4)), month: Number(anchor.slice(5, 7)) - 1 };
  }, [monthCursor, firstBookableDay, timezone]);

  const calendarCells = useMemo(() => {
    const first = new Date(Date.UTC(cursor.year, cursor.month, 1));
    const startPad = first.getUTCDay();
    const daysInMonth = new Date(Date.UTC(cursor.year, cursor.month + 1, 0)).getUTCDate();
    const cells: Array<{ isoDate: string; day: number } | null> = [];
    for (let i = 0; i < startPad; i += 1) cells.push(null);
    for (let d = 1; d <= daysInMonth; d += 1) {
      const iso = `${cursor.year}-${String(cursor.month + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      cells.push({ isoDate: iso, day: d });
    }
    return cells;
  }, [cursor]);

  const monthHasSlots = useMemo(
    () =>
      [...slotsByDay.keys()].some((day) => {
        return (
          Number(day.slice(0, 4)) === cursor.year && Number(day.slice(5, 7)) - 1 === cursor.month
        );
      }),
    [slotsByDay, cursor]
  );

  const submit = useCallback(async () => {
    if (!selectedSlot) return;
    setSubmitState("submitting");
    try {
      const res = await fetch("/api/book/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token,
          startIso: selectedSlot.startIso,
          durationMinutes: duration,
          ...(meetingTypeSlug ? { meetingTypeSlug } : {}),
          name: form.name,
          phone: form.phone,
          email: form.email,
          ...(form.note.trim() ? { note: form.note } : {}),
          ...(Object.keys(intake).length > 0 ? { intakeAnswers: intake } : {}),
          ...(notifyEarlier ? { notifyEarlier: true } : {}),
          // The confirmation email shows THEIR clock beside the business's,
          // and the browser is the only place that zone is known.
          visitorTimeZone: timezone,
          // The page's own language, so the email matches what they read.
          locale
        })
      });
      const body = await res.json();
      if (res.status === 409) {
        if (body?.error?.detail === "payment_required") {
          setSubmitState("payment");
          return;
        }
        setSubmitState("slot_taken");
        setSelectedSlot(null);
        void loadSlots();
        return;
      }
      if (res.status === 422) {
        setSubmitState("already_booked");
        return;
      }
      if (!res.ok || !body.ok) {
        setSubmitState(body?.error?.code === "VALIDATION_ERROR" ? "invalid" : "failed");
        return;
      }
      if (body.data?.paymentPending && typeof body.data.checkoutUrl === "string") {
        window.location.assign(body.data.checkoutUrl);
        return;
      }
      setBooked({
        startLocal: body.data.startLocal ?? null,
        startIso: body.data.startIso,
        videoJoinUrl: body.data.videoJoinUrl ?? null,
        manageLink: body.data.manageLink ?? null
      });
    } catch {
      setSubmitState("failed");
    }
  }, [
    selectedSlot,
    token,
    duration,
    form,
    notifyEarlier,
    timezone,
    locale,
    intake,
    meetingTypeSlug,
    loadSlots
  ]);

  const panel = "rounded-lg border border-parchment/10 bg-parchment/5";
  const label = "block text-xs uppercase tracking-wider text-parchment/40";
  const input =
    "mt-1 w-full rounded-md border border-parchment/20 bg-deep-ink px-3 py-2 text-sm " +
    "text-parchment placeholder:text-parchment/30 focus:border-claw-green focus:outline-none";
  // The inputs sit on a dark surface inside the panel, so their parchment
  // text keeps the theme value, not the panel's copy color.
  const inputParchmentStyle = { "--color-parchment": "var(--parchment)" } as CSSProperties;

  // The page's own colors ride as inline styles so they win over the
  // default palette without a class rewrite: background on the panel,
  // text on the brand name, primary on the submit button. Null reads as
  // today's palette everywhere.
  const copyColor = brandColors ? brandCopyColor(brandColors) : undefined;
  const panelStyle: CSSProperties | undefined =
    brandColors?.background || brandColors?.text
      ? {
          ...(brandColors.background ? { backgroundColor: brandColors.background } : {}),
          // The parchment utilities assume a dark panel. On a light brand
          // background they read invisible, so the copy color rides as the
          // panel color and a --color-parchment override: every parchment
          // utility inside (copy at every muted level, borders, the panel
          // tint) reads against the brand background. The dark inputs
          // reset the variable, so their parchment text stays on the dark
          // input surface.
          ...(copyColor
            ? ({ color: copyColor, "--color-parchment": copyColor } as CSSProperties)
            : {})
        }
      : undefined;
  const brandTextStyle = brandColors?.text ? { color: brandColors.text } : undefined;

  if (booked) {
    const localLine =
      booked.startLocal ??
      `${fullDayLabel(isoDateInZone(booked.startIso, timezone))}, ${timeLabelInZone(booked.startIso, timezone)}`;
    return (
      <div className={`${panel} mx-auto max-w-xl p-8 text-center`} style={panelStyle}>
        {logoUrl ? (
          <img
            src={logoUrl}
            alt={businessName}
            className="mx-auto mb-3 block max-h-16 w-auto max-w-56 object-contain"
          />
        ) : null}
        <p className="text-xs uppercase tracking-wider text-parchment/40" style={brandTextStyle}>
          {businessName}
        </p>
        <h1 className="mt-2 text-2xl font-bold text-claw-green">{strings.bookedHeading}</h1>
        <p className="mt-3 text-sm text-parchment/80">
          {sendsInvite ? strings.bookedBody : strings.bookedBodyNoInvite}
        </p>
        <p className="mt-4 rounded-md border border-claw-green/40 bg-claw-green/10 px-4 py-3 text-sm text-claw-green">
          {localLine}
        </p>
        {booked.videoJoinUrl ? (
          <div className="mt-3 space-y-2">
            {/* No invite email in platform mode: the join link must live
                on this screen, so it renders as a real anchor. */}
            <a
              href={booked.videoJoinUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-block rounded-md border border-claw-green/50 px-4 py-2 text-sm text-claw-green hover:bg-claw-green/10"
            >
              {strings.bookedVideoLinkLabel}
            </a>
            {sendsInvite ? (
              <p className="text-sm text-parchment/60">{strings.bookedVideoNote}</p>
            ) : null}
          </div>
        ) : null}
        {booked.manageLink ? (
          // Self-serve reschedule/cancel for this booking. Shown here (and
          // carried by the confirmation email) so a change never has to go
          // through a person.
          <p className="mt-4">
            <a
              href={booked.manageLink}
              className="text-sm text-parchment/60 underline hover:text-parchment/80"
            >
              {strings.bookedManageLinkLabel}
            </a>
          </p>
        ) : null}
        {hidePoweredBy ? null : (
          <p className="mt-8 text-xs text-parchment/30">{strings.poweredBy}</p>
        )}
      </div>
    );
  }


  return (
    <div
      className={`${panel} grid grid-cols-1 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]`}
      style={panelStyle}
    >
      {/* Left panel: business + event details */}
      <div className="border-b border-parchment/10 p-6 md:border-b-0 md:border-r">
        {logoUrl ? (
          <img
            src={logoUrl}
            alt={businessName}
            className="mb-3 block max-h-16 w-auto max-w-56 object-contain"
          />
        ) : null}
        <p
          className="text-xs uppercase tracking-wider text-parchment/40"
          style={brandTextStyle}
        >
          {businessName}
        </p>
        <h1 className="mt-2 text-xl font-bold text-parchment" style={brandTextStyle}>
          {strings.eventTitle}
        </h1>
        <div className="mt-4 space-y-2 text-sm text-parchment/60">
          {allowedDurations.length > 1 && !meetingTypeSlug ? (
            <div className="flex flex-wrap gap-2">
              {allowedDurations.map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => {
                    setDuration(d);
                    setSelectedDay(null);
                    setSelectedSlot(null);
                    setSubmitState("idle");
                  }}
                  className={`rounded-full border px-3 py-1 text-xs ${
                    d === duration
                      ? "border-claw-green bg-claw-green/10 text-claw-green"
                      : "border-parchment/20 text-parchment/60 hover:border-parchment/40"
                  }`}
                >
                  {d} {strings.durationMinutes}
                </button>
              ))}
            </div>
          ) : (
            <p>
              {duration} {strings.durationMinutes}
            </p>
          )}
          {videoCall ? <p>{strings.videoCallNote}</p> : null}
          {payment?.required && payment.priceLabel ? (
            <p>{payment.kind === "deposit" ? strings.payDepositNote : strings.payFullNote}</p>
          ) : null}
          {payment?.required && !payment.canCollect ? (
            <p className="text-amber-400">{strings.paymentUnavailable}</p>
          ) : null}
          {description ? (
            <p className="pt-2 leading-relaxed text-parchment/70">
              <LinkifiedText text={description} />
            </p>
          ) : null}
        </div>
        {hidePoweredBy ? null : (
          <p className="mt-8 hidden text-xs text-parchment/30 md:block">{strings.poweredBy}</p>
        )}
      </div>

      {/* Right panel: calendar → times → confirm */}
      <div className="p-6">
        {selectedSlot ? (
          <div>
            <button
              type="button"
              onClick={() => {
                setSelectedSlot(null);
                setSubmitState("idle");
              }}
              className="text-xs text-parchment/50 hover:text-parchment"
            >
              ← {strings.backToCalendar}
            </button>
            <h2 className="mt-3 text-lg font-semibold text-parchment">
              {strings.confirmHeading}
            </h2>
            <p className="mt-1 text-sm text-claw-green">
              {fullDayLabel(isoDateInZone(selectedSlot.startIso, timezone))},{" "}
              {timeLabelInZone(selectedSlot.startIso, timezone)}
            </p>
            <form
              className="mt-4 space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                // Required multi questions have no native `required` (they
                // are toggle buttons), so the browser cannot block an empty
                // pick; do it here and point at the exact question.
                const unanswered = intakeQuestions.find(
                  (q) =>
                    q.required &&
                    q.type === "multi" &&
                    !(Array.isArray(intake[q.id]) && (intake[q.id] as string[]).length > 0)
                );
                if (unanswered) {
                  setIntakeError(unanswered.id);
                  return;
                }
                setIntakeError(null);
                void submit();
              }}
            >
              <div>
                <label className={label} htmlFor="bk-name">
                  {strings.nameLabel}
                </label>
                <input
                  id="bk-name"
                  required
                  maxLength={200}
                  className={input}
                  style={inputParchmentStyle}
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                />
              </div>
              <div>
                <label className={label} htmlFor="bk-phone">
                  {strings.phoneLabel}
                </label>
                <input
                  id="bk-phone"
                  required
                  type="tel"
                  maxLength={40}
                  className={input}
                  style={inputParchmentStyle}
                  value={form.phone}
                  onChange={(e) => setForm({ ...form, phone: e.target.value })}
                />
              </div>
              <div>
                <label className={label} htmlFor="bk-email">
                  {strings.emailLabel}
                </label>
                <input
                  id="bk-email"
                  required
                  type="email"
                  maxLength={320}
                  className={input}
                  style={inputParchmentStyle}
                  value={form.email}
                  onChange={(e) => setForm({ ...form, email: e.target.value })}
                />
              </div>
              <div>
                <label className={label} htmlFor="bk-note">
                  {strings.noteLabel}
                </label>
                <textarea
                  id="bk-note"
                  maxLength={1000}
                  rows={3}
                  className={input}
                  style={inputParchmentStyle}
                  value={form.note}
                  onChange={(e) => setForm({ ...form, note: e.target.value })}
                />
              </div>
              {intakeQuestions.map((q) => (
                <div key={q.id}>
                  <label className={label} htmlFor={`bk-q-${q.id}`}>
                    <LinkifiedText text={q.label} />
                    {q.required ? <span className="ml-1 text-clay-red">*</span> : null}
                  </label>
                  {q.help ? (
                    <p className="text-xs text-parchment/45">
                      <LinkifiedText text={q.help} />
                    </p>
                  ) : null}
                  {intakeError === q.id ? (
                    <p className="text-xs text-clay-red">{strings.intakeAnswerRequired}</p>
                  ) : null}
                  {q.type === "choice" ? (
                    <select
                      id={`bk-q-${q.id}`}
                      required={q.required}
                      className={input}
                      style={inputParchmentStyle}
                      value={typeof intake[q.id] === "string" ? (intake[q.id] as string) : ""}
                      onChange={(e) =>
                        setIntake((prev) =>
                          e.target.value
                            ? { ...prev, [q.id]: e.target.value }
                            : (({ [q.id]: _dropped, ...rest }) => rest)(prev)
                        )
                      }
                    >
                      <option value="">{strings.intakePickOne}</option>
                      {(q.options ?? []).map((opt) => (
                        <option key={opt} value={opt}>
                          {opt}
                        </option>
                      ))}
                    </select>
                  ) : q.type === "multi" ? (
                    <div className="mt-1 flex flex-wrap gap-2">
                      {(q.options ?? []).map((opt) => {
                        const picked = Array.isArray(intake[q.id])
                          ? (intake[q.id] as string[])
                          : [];
                        const on = picked.includes(opt);
                        return (
                          <button
                            key={opt}
                            type="button"
                            className={`rounded-full border px-3 py-1.5 text-sm transition-colors ${
                              on
                                ? "border-claw-green bg-claw-green/15 text-claw-green"
                                : "border-parchment/20 text-parchment/70 hover:border-parchment/40"
                            }`}
                            onClick={() =>
                              setIntake((prev) => {
                                const next = on
                                  ? picked.filter((v) => v !== opt)
                                  : [...picked, opt];
                                if (next.length === 0) {
                                  const { [q.id]: _dropped, ...rest } = prev;
                                  return rest;
                                }
                                return { ...prev, [q.id]: next };
                              })
                            }
                          >
                            {opt}
                          </button>
                        );
                      })}
                    </div>
                  ) : q.type === "textarea" ? (
                    <textarea
                      id={`bk-q-${q.id}`}
                      required={q.required}
                      maxLength={500}
                      rows={3}
                      className={input}
                      style={inputParchmentStyle}
                      value={typeof intake[q.id] === "string" ? (intake[q.id] as string) : ""}
                      onChange={(e) =>
                        setIntake((prev) => ({ ...prev, [q.id]: e.target.value }))
                      }
                    />
                  ) : (
                    <input
                      id={`bk-q-${q.id}`}
                      required={q.required}
                      maxLength={500}
                      className={input}
                      style={inputParchmentStyle}
                      value={typeof intake[q.id] === "string" ? (intake[q.id] as string) : ""}
                      onChange={(e) =>
                        setIntake((prev) => ({ ...prev, [q.id]: e.target.value }))
                      }
                    />
                  )}
                </div>
              ))}
              <label
                className="flex cursor-pointer items-start gap-2 text-sm text-parchment/70"
                htmlFor="bk-notify-earlier"
              >
                <input
                  id="bk-notify-earlier"
                  type="checkbox"
                  className="mt-0.5 accent-claw-green"
                  checked={notifyEarlier}
                  onChange={(e) => setNotifyEarlier(e.target.checked)}
                />
                <span>{strings.notifyEarlierLabel}</span>
              </label>
              {submitState === "slot_taken" ? (
                <p className="text-sm text-amber-400">{strings.slotTaken}</p>
              ) : null}
              {submitState === "already_booked" ? (
                <p className="text-sm text-amber-400">{strings.alreadyBooked}</p>
              ) : null}
              {submitState === "invalid" ? (
                <p className="text-sm text-amber-400">{strings.checkDetails}</p>
              ) : null}
              {submitState === "failed" ? (
                <p className="text-sm text-red-400">{strings.submitFailed}</p>
              ) : null}
              {submitState === "payment" ? (
                <p className="text-sm text-amber-400">{strings.paymentUnavailable}</p>
              ) : null}
              <button
                type="submit"
                disabled={submitState === "submitting" || (payment?.required === true && !payment.canCollect)}
                className="w-full rounded-md bg-claw-green px-4 py-2 text-sm font-semibold text-deep-ink hover:opacity-90 disabled:opacity-50"
                style={
                  brandColors?.primary
                    ? {
                        backgroundColor: brandColors.primary,
                        color: readableTextColor(brandColors.primary)
                      }
                    : undefined
                }
              >
                {submitState === "submitting"
                  ? payment?.canCollect
                    ? strings.submittingPay
                    : strings.submitting
                  : payment?.canCollect
                    ? strings.submitPayButton
                    : strings.submitButton}
              </button>
            </form>
          </div>
        ) : (
          <div>
            <h2 className="text-lg font-semibold text-parchment">{strings.selectDateTime}</h2>
            {submitState === "slot_taken" ? (
              <p className="mt-2 text-sm text-amber-400">{strings.slotTaken}</p>
            ) : null}
            {slotsError ? (
              <p className="mt-2 text-sm text-red-400">{strings.slotsUnavailable}</p>
            ) : null}
            {slots === null && !slotsError ? (
              <p className="mt-4 text-sm text-parchment/50">{strings.loadingSlots}</p>
            ) : (
              // The month grid always renders, even when availability failed
              // to load: an empty dimmed calendar with the error notice reads
              // as a page, not an outage.
              <div className="mt-4 grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
                <div>
                  <div className="flex items-center justify-between">
                    <button
                      type="button"
                      aria-label="previous month"
                      onClick={() =>
                        setMonthCursor({
                          year: cursor.month === 0 ? cursor.year - 1 : cursor.year,
                          month: cursor.month === 0 ? 11 : cursor.month - 1
                        })
                      }
                      className="px-2 text-parchment/50 hover:text-parchment"
                    >
                      ‹
                    </button>
                    <p className="text-sm font-medium text-parchment">
                      {monthLabel(cursor.year, cursor.month)}
                    </p>
                    <button
                      type="button"
                      aria-label="next month"
                      onClick={() =>
                        setMonthCursor({
                          year: cursor.month === 11 ? cursor.year + 1 : cursor.year,
                          month: cursor.month === 11 ? 0 : cursor.month + 1
                        })
                      }
                      className="px-2 text-parchment/50 hover:text-parchment"
                    >
                      ›
                    </button>
                  </div>
                  <div className="mt-3 grid grid-cols-7 gap-1 text-center">
                    {strings.weekdaysShort.map((d) => (
                      <p key={d} className="text-[10px] uppercase text-parchment/40">
                        {d}
                      </p>
                    ))}
                    {calendarCells.map((cell, i) =>
                      cell === null ? (
                        <span key={`pad-${i}`} />
                      ) : slotsByDay.has(cell.isoDate) ? (
                        <button
                          key={cell.isoDate}
                          type="button"
                          onClick={() => setSelectedDay(cell.isoDate)}
                          className={`rounded-full py-1.5 text-sm ${
                            selectedDay === cell.isoDate
                              ? "bg-claw-green font-semibold text-deep-ink"
                              : "bg-claw-green/10 text-claw-green hover:bg-claw-green/20"
                          }`}
                        >
                          {cell.day}
                        </button>
                      ) : (
                        <span key={cell.isoDate} className="py-1.5 text-sm text-parchment/25">
                          {cell.day}
                        </span>
                      )
                    )}
                  </div>
                  {!monthHasSlots && !slotsError ? (
                    <p className="mt-3 text-xs text-parchment/40">{strings.noSlotsThisMonth}</p>
                  ) : null}
                  <div className="mt-5">
                    <label className={label} htmlFor="bk-tz">
                      {strings.timezoneLabel}
                    </label>
                    {zoneChoices.length > 0 ? (
                      <select
                        id="bk-tz"
                        className={input}
                        style={inputParchmentStyle}
                        value={timezone}
                        onChange={(e) => {
                          setTimezone(e.target.value);
                          setSelectedDay(null);
                        }}
                      >
                        {zoneChoices.map((z) => (
                          <option key={z} value={z}>
                            {z.replaceAll("_", " ")}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <p className="mt-1 text-sm text-parchment/60">{timezone}</p>
                    )}
                  </div>
                </div>
                <div>
                  {selectedDay ? (
                    <div>
                      <p className="text-sm font-medium text-parchment">
                        {fullDayLabel(selectedDay)}
                      </p>
                      <div className="mt-3 flex max-h-80 flex-col gap-2 overflow-y-auto pr-1">
                        {(slotsByDay.get(selectedDay) ?? []).map((slot) => (
                          <button
                            key={slot.startIso}
                            type="button"
                            onClick={() => {
                              setSelectedSlot(slot);
                              setSubmitState("idle");
                            }}
                            className="rounded-md border border-claw-green/40 px-3 py-2 text-sm text-claw-green hover:bg-claw-green/10"
                          >
                            {timeLabelInZone(slot.startIso, timezone)}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
