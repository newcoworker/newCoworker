"use client";

/**
 * Staff and equipment the booking page can share.
 *
 * A red-light bed with quantity 5 can be booked five times in one slot.
 * A laser with quantity 1 cannot. A meeting that also names Ana waits
 * until Ana is on shift. A meeting that names only the bed does not.
 *
 * A second page is the other brand at the same location. It starts empty
 * and shows only the meetings pointed at it.
 */

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Card } from "@/components/ui/Card";

type ResourceRow = {
  id: string;
  name: string;
  kind: "equipment" | "staff";
  quantity: number;
  employee_id: string | null;
  calendar_ref: string | null;
  active: boolean;
};

type RequirementRow = {
  meeting_type_id: string;
  resource_id: string;
  quantity: number;
};

type MeetingRow = { id: string; name: string; page_id?: string | null };

type PageRow = {
  id: string;
  slug: string | null;
  token: string;
  brand_name: string | null;
  logo_url: string | null;
  logo_url_light: string | null;
  logo_url_wide: string | null;
  logo_url_wide_light: string | null;
  favicon_url: string | null;
  hide_powered_by: boolean;
  brand_primary_color: string | null;
  brand_text_color: string | null;
  brand_background_color: string | null;
  sender_display_name: string | null;
  reply_to_email: string | null;
  confirmation_text: string | null;
  reminder_text: string | null;
  is_primary: boolean;
};

type Account = { ref: string; label: string; email: string | null };

type RosterMember = { id: string; name: string };

const field = "mt-1 w-full rounded-md border border-parchment/15 bg-ink-900 px-3 py-2 text-sm text-parchment";
const label = "block text-xs uppercase tracking-wider text-parchment/40";

export function BookingCapacityCard({
  businessId,
  roster
}: {
  businessId: string;
  roster: RosterMember[];
}) {
  const t = useTranslations("dashboard.bookings");
  const [resources, setResources] = useState<ResourceRow[] | null>(null);
  const [meetings, setMeetings] = useState<MeetingRow[]>([]);
  const [pages, setPages] = useState<PageRow[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [needs, setNeeds] = useState<Record<string, Record<string, number>>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"equipment" | "staff">("equipment");
  const [quantity, setQuantity] = useState(1);
  const [employeeId, setEmployeeId] = useState("");
  const [calendarRef, setCalendarRef] = useState("");
  const [brandName, setBrandName] = useState("");
  const [logoUrl, setLogoUrl] = useState("");
  const [logoUrlLight, setLogoUrlLight] = useState("");
  const [logoUrlWide, setLogoUrlWide] = useState("");
  const [logoUrlWideLight, setLogoUrlWideLight] = useState("");
  const [faviconUrl, setFaviconUrl] = useState("");
  const [hidePoweredBy, setHidePoweredBy] = useState(false);
  const [primaryColor, setPrimaryColor] = useState("");
  const [textColor, setTextColor] = useState("");
  const [backgroundColor, setBackgroundColor] = useState("");
  const [senderName, setSenderName] = useState("");
  const [replyTo, setReplyTo] = useState("");
  const [confirmationText, setConfirmationText] = useState("");
  const [reminderText, setReminderText] = useState("");
  const [secondName, setSecondName] = useState("");
  const [secondSlug, setSecondSlug] = useState("");
  const [secondLogoUrl, setSecondLogoUrl] = useState("");
  const [secondLogoUrlLight, setSecondLogoUrlLight] = useState("");
  const [secondLogoUrlWide, setSecondLogoUrlWide] = useState("");
  const [secondLogoUrlWideLight, setSecondLogoUrlWideLight] = useState("");
  const [secondFaviconUrl, setSecondFaviconUrl] = useState("");
  const [secondHidePoweredBy, setSecondHidePoweredBy] = useState(false);
  const [secondPrimaryColor, setSecondPrimaryColor] = useState("");
  const [secondTextColor, setSecondTextColor] = useState("");
  const [secondBackgroundColor, setSecondBackgroundColor] = useState("");
  const [secondSenderName, setSecondSenderName] = useState("");
  const [secondReplyTo, setSecondReplyTo] = useState("");
  const [secondConfirmationText, setSecondConfirmationText] = useState("");
  const [secondReminderText, setSecondReminderText] = useState("");

  const api = `/api/dashboard/booking-page/resources?businessId=${encodeURIComponent(businessId)}`;
  const meetingsApi = `/api/dashboard/booking-page/meeting-types?businessId=${encodeURIComponent(businessId)}`;
  const pageApi = `/api/dashboard/booking-page?businessId=${encodeURIComponent(businessId)}`;

  const load = useCallback(async () => {
    try {
      const [res, meetingsRes, calendarsRes] = await Promise.all([
        fetch(api),
        fetch(meetingsApi),
        fetch(`/api/dashboard/booking-page/busy-calendars?businessId=${encodeURIComponent(businessId)}`)
      ]);
      const body = await res.json();
      if (!res.ok || !body.ok) {
        setError(t("saveFailed"));
        return;
      }
      const rows = body.data.resources as ResourceRow[];
      const reqs = body.data.requirements as RequirementRow[];
      const pageRows = body.data.pages as PageRow[];
      setResources(rows);
      setPages(pageRows);
      const primary = pageRows.find((page) => page.is_primary) ?? pageRows[0];
      setBrandName(primary?.brand_name ?? "");
      setLogoUrl(primary?.logo_url ?? "");
      setLogoUrlLight(primary?.logo_url_light ?? "");
      setLogoUrlWide(primary?.logo_url_wide ?? "");
      setLogoUrlWideLight(primary?.logo_url_wide_light ?? "");
      setFaviconUrl(primary?.favicon_url ?? "");
      setHidePoweredBy(primary?.hide_powered_by ?? false);
      setPrimaryColor(primary?.brand_primary_color ?? "");
      setTextColor(primary?.brand_text_color ?? "");
      setBackgroundColor(primary?.brand_background_color ?? "");
      setSenderName(primary?.sender_display_name ?? "");
      setReplyTo(primary?.reply_to_email ?? "");
      setConfirmationText(primary?.confirmation_text ?? "");
      setReminderText(primary?.reminder_text ?? "");
      const second = pageRows.find((page) => !page.is_primary);
      setSecondLogoUrl(second?.logo_url ?? "");
      setSecondLogoUrlLight(second?.logo_url_light ?? "");
      setSecondLogoUrlWide(second?.logo_url_wide ?? "");
      setSecondLogoUrlWideLight(second?.logo_url_wide_light ?? "");
      setSecondFaviconUrl(second?.favicon_url ?? "");
      setSecondHidePoweredBy(second?.hide_powered_by ?? false);
      setSecondPrimaryColor(second?.brand_primary_color ?? "");
      setSecondTextColor(second?.brand_text_color ?? "");
      setSecondBackgroundColor(second?.brand_background_color ?? "");
      setSecondSenderName(second?.sender_display_name ?? "");
      setSecondReplyTo(second?.reply_to_email ?? "");
      setSecondConfirmationText(second?.confirmation_text ?? "");
      setSecondReminderText(second?.reminder_text ?? "");
      const next: Record<string, Record<string, number>> = {};
      for (const req of reqs) {
        next[req.meeting_type_id] = next[req.meeting_type_id] ?? {};
        next[req.meeting_type_id][req.resource_id] = req.quantity;
      }
      setNeeds(next);
      setError(null);
      if (meetingsRes.ok) {
        const meetingsBody = await meetingsRes.json();
        if (meetingsBody.ok) setMeetings(meetingsBody.data.meetingTypes as MeetingRow[]);
      }
      if (calendarsRes.ok) {
        const calendarsBody = await calendarsRes.json();
        if (calendarsBody.ok && Array.isArray(calendarsBody.data.accounts)) {
          setAccounts(
            (calendarsBody.data.accounts as Account[]).filter((account) => account.ref)
          );
        }
      }
    } catch {
      setError(t("saveFailed"));
    }
  }, [api, businessId, meetingsApi, t]);

  useEffect(() => {
    void (async () => {
      await load();
    })();
  }, [load]);

  async function send(init: RequestInit, url = api): Promise<boolean> {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(url, {
        headers: { "Content-Type": "application/json" },
        ...init
      });
      const body = await res.json();
      if (!res.ok || !body.ok) {
        setError(body?.error?.message ?? t("saveFailed"));
        return false;
      }
      await load();
      return true;
    } catch {
      setError(t("saveFailed"));
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function addResource() {
    const named = kind === "staff" && employeeId;
    await send({
      method: "POST",
      body: JSON.stringify({
        name,
        kind,
        quantity: named ? 1 : quantity,
        employeeId: named ? employeeId : null,
        calendarRef: calendarRef || null,
        active: true
      })
    });
    setName("");
    setQuantity(1);
    setEmployeeId("");
    setCalendarRef("");
  }

  function resourceBody(row: ResourceRow, patch: Partial<ResourceRow>) {
    const next = { ...row, ...patch };
    return {
      name: next.name,
      kind: next.kind,
      quantity: next.employee_id ? 1 : next.quantity,
      employeeId: next.employee_id,
      calendarRef: next.calendar_ref,
      active: next.active
    };
  }

  const primary = pages.find((page) => page.is_primary) ?? pages[0] ?? null;
  const second = pages.find((page) => !page.is_primary) ?? null;

  return (
    <Card>
      <h2 className="text-base font-semibold text-parchment">{t("capacityTitle")}</h2>
      <p className="mt-1 text-sm text-parchment/60">{t("capacitySubtitle")}</p>

      {resources && resources.length === 0 ? (
        <p className="mt-3 text-sm text-parchment/50">{t("capacityNone")}</p>
      ) : null}

      <ul className="mt-4 space-y-3">
        {(resources ?? []).map((row) => (
          <li
            key={row.id}
            className="flex flex-wrap items-center gap-3 rounded-md border border-parchment/10 px-3 py-2"
          >
            <span className="min-w-32 text-sm text-parchment">{row.name}</span>
            <span className="text-xs text-parchment/50">
              {row.kind === "staff" ? t("capacityStaff") : t("capacityEquipment")}
            </span>
            <label className="text-xs text-parchment/50">
              {t("capacityQuantity")}
              <input
                type="number"
                min={1}
                max={500}
                disabled={saving || Boolean(row.employee_id)}
                className="ml-2 w-16 rounded-md border border-parchment/15 bg-ink-900 px-2 py-1 text-sm text-parchment"
                value={row.quantity}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setResources((list) =>
                    (list ?? []).map((item) =>
                      item.id === row.id ? { ...item, quantity: next } : item
                    )
                  );
                }}
                onBlur={() => {
                  if (!Number.isInteger(row.quantity) || row.quantity < 1) return;
                  void send(
                    {
                      method: "PATCH",
                      body: JSON.stringify(resourceBody(row, {}))
                    },
                    `${api}&id=${encodeURIComponent(row.id)}`
                  );
                }}
              />
            </label>
            <label className="flex items-center gap-2 text-xs text-parchment/60">
              <input
                type="checkbox"
                checked={row.active}
                disabled={saving}
                onChange={(e) =>
                  void send(
                    {
                      method: "PATCH",
                      body: JSON.stringify(resourceBody(row, { active: e.target.checked }))
                    },
                    `${api}&id=${encodeURIComponent(row.id)}`
                  )
                }
              />
              {t("capacityActive")}
            </label>
            <button
              type="button"
              disabled={saving}
              className="text-xs text-parchment/50 hover:text-parchment"
              onClick={() =>
                void send({ method: "DELETE" }, `${api}&id=${encodeURIComponent(row.id)}`)
              }
            >
              {t("capacityRemove")}
            </button>
          </li>
        ))}
      </ul>

      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <label className={label} htmlFor="cap-name">
            {t("capacityName")}
          </label>
          <input
            id="cap-name"
            className={field}
            maxLength={80}
            placeholder={t("capacityNamePlaceholder")}
            value={name}
            disabled={saving}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div>
          <label className={label} htmlFor="cap-kind">
            {t("capacityKind")}
          </label>
          <select
            id="cap-kind"
            className={field}
            value={kind}
            disabled={saving}
            onChange={(e) => setKind(e.target.value as "equipment" | "staff")}
          >
            <option value="equipment">{t("capacityEquipment")}</option>
            <option value="staff">{t("capacityStaff")}</option>
          </select>
        </div>
        <div>
          <label className={label} htmlFor="cap-qty">
            {t("capacityQuantity")}
          </label>
          <input
            id="cap-qty"
            type="number"
            min={1}
            max={500}
            className={field}
            disabled={saving || (kind === "staff" && Boolean(employeeId))}
            value={kind === "staff" && employeeId ? 1 : quantity}
            onChange={(e) => setQuantity(Number(e.target.value))}
          />
        </div>
        {kind === "staff" ? (
          <div>
            <label className={label} htmlFor="cap-person">
              {t("capacityPerson")}
            </label>
            <select
              id="cap-person"
              className={field}
              value={employeeId}
              disabled={saving}
              onChange={(e) => setEmployeeId(e.target.value)}
            >
              <option value="">{t("capacityPersonNone")}</option>
              {roster.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.name}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        <div>
          <label className={label} htmlFor="cap-cal">
            {t("capacityCalendar")}
          </label>
          {accounts.length > 0 ? (
            <select
              id="cap-cal"
              className={field}
              value={calendarRef}
              disabled={saving}
              onChange={(e) => setCalendarRef(e.target.value)}
            >
              <option value="">{t("capacityCalendarNone")}</option>
              {accounts.map((account) => (
                <option key={account.ref} value={account.ref}>
                  {account.label || account.email || account.ref}
                </option>
              ))}
            </select>
          ) : (
            <input
              id="cap-cal"
              className={field}
              maxLength={200}
              placeholder={t("capacityCalendarNone")}
              value={calendarRef}
              disabled={saving}
              onChange={(e) => setCalendarRef(e.target.value)}
            />
          )}
        </div>
        <div className="flex items-end">
          <button
            type="button"
            disabled={saving || name.trim() === ""}
            className="rounded-md border border-parchment/20 px-3 py-2 text-sm text-parchment hover:border-parchment/40"
            onClick={() => void addResource()}
          >
            {t("capacityAdd")}
          </button>
        </div>
      </div>

      {meetings.length > 0 && (resources?.length ?? 0) > 0 ? (
        <div className="mt-6">
          <h3 className="text-sm font-semibold text-parchment">{t("capacityNeeds")}</h3>
          <p className="mt-1 text-sm text-parchment/60">{t("capacityNeedsHint")}</p>
          <ul className="mt-3 space-y-4">
            {meetings.map((meeting) => (
              <li key={meeting.id}>
                <div className="text-sm text-parchment">{meeting.name}</div>
                <div className="mt-2 flex flex-wrap gap-3">
                  {(resources ?? []).map((row) => (
                    <label key={row.id} className="text-xs text-parchment/60">
                      {row.name}
                      <input
                        type="number"
                        min={0}
                        max={row.quantity}
                        disabled={saving}
                        className="ml-2 w-14 rounded-md border border-parchment/15 bg-ink-900 px-2 py-1 text-sm text-parchment"
                        value={needs[meeting.id]?.[row.id] ?? 0}
                        onChange={(e) => {
                          const next = Number(e.target.value);
                          setNeeds((current) => ({
                            ...current,
                            [meeting.id]: { ...current[meeting.id], [row.id]: next }
                          }));
                        }}
                      />
                    </label>
                  ))}
                  <button
                    type="button"
                    disabled={saving}
                    className="text-xs text-parchment/70 hover:text-parchment"
                    onClick={() => {
                      const chosen = Object.entries(needs[meeting.id] ?? {})
                        .filter(([, qty]) => qty > 0)
                        .map(([resourceId, qty]) => ({ resourceId, quantity: qty }));
                      void send({
                        method: "PUT",
                        body: JSON.stringify({ meetingTypeId: meeting.id, requirements: chosen })
                      });
                    }}
                  >
                    {t("capacitySaveNeeds")}
                  </button>
                </div>
                {pages.length > 1 && primary ? (
                  <label className="mt-2 block text-xs text-parchment/50">
                    {t("brandAssign")}
                    <select
                      className="ml-2 rounded-md border border-parchment/15 bg-ink-900 px-2 py-1 text-sm text-parchment"
                      disabled={saving}
                      value={meeting.page_id && meeting.page_id !== primary.id ? meeting.page_id : primary.id}
                      onChange={(e) =>
                        void send(
                          {
                            method: "PATCH",
                            body: JSON.stringify({
                              pageId: e.target.value === primary.id ? null : e.target.value
                            })
                          },
                          `${meetingsApi}&id=${encodeURIComponent(meeting.id)}`
                        )
                      }
                    >
                      <option value={primary.id}>
                        {primary.brand_name || t("brandMainPage")}
                      </option>
                      {second ? (
                        <option value={second.id}>{second.brand_name || second.slug}</option>
                      ) : null}
                    </select>
                  </label>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {primary ? (
        <div className="mt-6 border-t border-parchment/10 pt-4">
          <h3 className="text-sm font-semibold text-parchment">{t("brandTitle")}</h3>
          <p className="mt-1 text-sm text-parchment/60">{t("brandSubtitle")}</p>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <div>
              <label className={label} htmlFor="cap-brand">
                {t("brandNameLabel")}
              </label>
              <input
                id="cap-brand"
                className={field}
                maxLength={80}
                placeholder={t("brandNamePlaceholder")}
                value={brandName}
                disabled={saving}
                onChange={(e) => setBrandName(e.target.value)}
              />
            </div>
            <div>
              <label className={label} htmlFor="cap-logo">
                {t("brandLogoLabel")}
              </label>
              <input
                id="cap-logo"
                className={field}
                maxLength={500}
                type="url"
                placeholder={t("brandLogoPlaceholder")}
                value={logoUrl}
                disabled={saving}
                onChange={(e) => setLogoUrl(e.target.value)}
              />
            </div>
            <label className="flex items-center gap-2 text-sm text-parchment/70">
              <input
                type="checkbox"
                checked={hidePoweredBy}
                disabled={saving}
                onChange={(e) => setHidePoweredBy(e.target.checked)}
              />
              {t("brandHideFooterLabel")}
            </label>
          </div>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <div>
              <label className={label} htmlFor="cap-logo-light">
                {t("brandLogoLightLabel")}
              </label>
              <input
                id="cap-logo-light"
                className={field}
                maxLength={500}
                type="url"
                placeholder={t("brandLogoPlaceholder")}
                value={logoUrlLight}
                disabled={saving}
                onChange={(e) => setLogoUrlLight(e.target.value)}
              />
            </div>
            <div>
              <label className={label} htmlFor="cap-logo-wide">
                {t("brandLogoWideLabel")}
              </label>
              <input
                id="cap-logo-wide"
                className={field}
                maxLength={500}
                type="url"
                placeholder={t("brandLogoPlaceholder")}
                value={logoUrlWide}
                disabled={saving}
                onChange={(e) => setLogoUrlWide(e.target.value)}
              />
            </div>
            <div>
              <label className={label} htmlFor="cap-logo-wide-light">
                {t("brandLogoWideLightLabel")}
              </label>
              <input
                id="cap-logo-wide-light"
                className={field}
                maxLength={500}
                type="url"
                placeholder={t("brandLogoPlaceholder")}
                value={logoUrlWideLight}
                disabled={saving}
                onChange={(e) => setLogoUrlWideLight(e.target.value)}
              />
            </div>
            <div>
              <label className={label} htmlFor="cap-favicon">
                {t("brandFaviconLabel")}
              </label>
              <input
                id="cap-favicon"
                className={field}
                maxLength={500}
                type="url"
                placeholder={t("brandFaviconPlaceholder")}
                value={faviconUrl}
                disabled={saving}
                onChange={(e) => setFaviconUrl(e.target.value)}
              />
            </div>
          </div>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <div>
              <label className={label} htmlFor="cap-color-primary">
                {t("brandPrimaryColorLabel")}
              </label>
              <input
                id="cap-color-primary"
                className={field}
                maxLength={7}
                placeholder="#C6A34F"
                value={primaryColor}
                disabled={saving}
                onChange={(e) => setPrimaryColor(e.target.value)}
              />
            </div>
            <div>
              <label className={label} htmlFor="cap-color-text">
                {t("brandTextColorLabel")}
              </label>
              <input
                id="cap-color-text"
                className={field}
                maxLength={7}
                placeholder="#0B0B09"
                value={textColor}
                disabled={saving}
                onChange={(e) => setTextColor(e.target.value)}
              />
            </div>
            <div>
              <label className={label} htmlFor="cap-color-background">
                {t("brandBackgroundColorLabel")}
              </label>
              <input
                id="cap-color-background"
                className={field}
                maxLength={7}
                placeholder="#F3EFE6"
                value={backgroundColor}
                disabled={saving}
                onChange={(e) => setBackgroundColor(e.target.value)}
              />
            </div>
            <div>
              <label className={label} htmlFor="cap-sender">
                {t("brandSenderNameLabel")}
              </label>
              <input
                id="cap-sender"
                className={field}
                maxLength={120}
                placeholder={t("brandSenderNamePlaceholder")}
                value={senderName}
                disabled={saving}
                onChange={(e) => setSenderName(e.target.value)}
              />
            </div>
            <div>
              <label className={label} htmlFor="cap-reply-to">
                {t("brandReplyToLabel")}
              </label>
              <input
                id="cap-reply-to"
                className={field}
                maxLength={254}
                type="email"
                placeholder="hello@example.com"
                value={replyTo}
                disabled={saving}
                onChange={(e) => setReplyTo(e.target.value)}
              />
            </div>
          </div>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className={label} htmlFor="cap-confirmation-text">
                {t("brandConfirmationTextLabel")}
              </label>
              <textarea
                id="cap-confirmation-text"
                className={field}
                maxLength={2000}
                rows={3}
                placeholder={t("brandCopyPlaceholderHint")}
                value={confirmationText}
                disabled={saving}
                onChange={(e) => setConfirmationText(e.target.value)}
              />
            </div>
            <div>
              <label className={label} htmlFor="cap-reminder-text">
                {t("brandReminderTextLabel")}
              </label>
              <textarea
                id="cap-reminder-text"
                className={field}
                maxLength={2000}
                rows={3}
                placeholder={t("brandCopyPlaceholderHint")}
                value={reminderText}
                disabled={saving}
                onChange={(e) => setReminderText(e.target.value)}
              />
            </div>
          </div>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <button
              type="button"
              disabled={saving}
              className="rounded-md border border-parchment/20 px-3 py-2 text-sm text-parchment"
              onClick={() =>
                void send(
                  {
                    method: "PATCH",
                    body: JSON.stringify({
                      brandName: brandName.trim() || null,
                      logoUrl: logoUrl.trim() || null,
                      logoUrlLight: logoUrlLight.trim() || null,
                      logoUrlWide: logoUrlWide.trim() || null,
                      logoUrlWideLight: logoUrlWideLight.trim() || null,
                      faviconUrl: faviconUrl.trim() || null,
                      hidePoweredBy,
                      brandPrimaryColor: primaryColor.trim() || null,
                      brandTextColor: textColor.trim() || null,
                      brandBackgroundColor: backgroundColor.trim() || null,
                      senderDisplayName: senderName.trim() || null,
                      replyToEmail: replyTo.trim() || null,
                      confirmationText: confirmationText.trim() || null,
                      reminderText: reminderText.trim() || null
                    })
                  },
                  pageApi
                )
              }
            >
              {t("brandSave")}
            </button>
          </div>
          {second ? (
            <>
              <p className="mt-3 text-sm text-parchment/70">
                {t("brandPages")}: {second.brand_name} /{second.slug ?? second.token}
              </p>
              <div className="mt-3 flex flex-wrap items-end gap-3">
                <div>
                  <label className={label} htmlFor="cap-second-logo">
                    {t("brandLogoLabel")}
                  </label>
                  <input
                    id="cap-second-logo"
                    className={field}
                    maxLength={500}
                    type="url"
                    placeholder={t("brandLogoPlaceholder")}
                    value={secondLogoUrl}
                    disabled={saving}
                    onChange={(e) => setSecondLogoUrl(e.target.value)}
                  />
                </div>
                <label className="flex items-center gap-2 text-sm text-parchment/70">
                  <input
                    type="checkbox"
                    checked={secondHidePoweredBy}
                    disabled={saving}
                    onChange={(e) => setSecondHidePoweredBy(e.target.checked)}
                  />
                  {t("brandHideFooterLabel")}
                </label>
              </div>
              <div className="mt-3 flex flex-wrap items-end gap-3">
                <div>
                  <label className={label} htmlFor="cap-second-logo-light">
                    {t("brandLogoLightLabel")}
                  </label>
                  <input
                    id="cap-second-logo-light"
                    className={field}
                    maxLength={500}
                    type="url"
                    placeholder={t("brandLogoPlaceholder")}
                    value={secondLogoUrlLight}
                    disabled={saving}
                    onChange={(e) => setSecondLogoUrlLight(e.target.value)}
                  />
                </div>
                <div>
                  <label className={label} htmlFor="cap-second-logo-wide">
                    {t("brandLogoWideLabel")}
                  </label>
                  <input
                    id="cap-second-logo-wide"
                    className={field}
                    maxLength={500}
                    type="url"
                    placeholder={t("brandLogoPlaceholder")}
                    value={secondLogoUrlWide}
                    disabled={saving}
                    onChange={(e) => setSecondLogoUrlWide(e.target.value)}
                  />
                </div>
                <div>
                  <label className={label} htmlFor="cap-second-logo-wide-light">
                    {t("brandLogoWideLightLabel")}
                  </label>
                  <input
                    id="cap-second-logo-wide-light"
                    className={field}
                    maxLength={500}
                    type="url"
                    placeholder={t("brandLogoPlaceholder")}
                    value={secondLogoUrlWideLight}
                    disabled={saving}
                    onChange={(e) => setSecondLogoUrlWideLight(e.target.value)}
                  />
                </div>
                <div>
                  <label className={label} htmlFor="cap-second-favicon">
                    {t("brandFaviconLabel")}
                  </label>
                  <input
                    id="cap-second-favicon"
                    className={field}
                    maxLength={500}
                    type="url"
                    placeholder={t("brandFaviconPlaceholder")}
                    value={secondFaviconUrl}
                    disabled={saving}
                    onChange={(e) => setSecondFaviconUrl(e.target.value)}
                  />
                </div>
              </div>
              <div className="mt-3 flex flex-wrap items-end gap-3">
                <div>
                  <label className={label} htmlFor="cap-second-color-primary">
                    {t("brandPrimaryColorLabel")}
                  </label>
                  <input
                    id="cap-second-color-primary"
                    className={field}
                    maxLength={7}
                    placeholder="#C6A34F"
                    value={secondPrimaryColor}
                    disabled={saving}
                    onChange={(e) => setSecondPrimaryColor(e.target.value)}
                  />
                </div>
                <div>
                  <label className={label} htmlFor="cap-second-color-text">
                    {t("brandTextColorLabel")}
                  </label>
                  <input
                    id="cap-second-color-text"
                    className={field}
                    maxLength={7}
                    placeholder="#0B0B09"
                    value={secondTextColor}
                    disabled={saving}
                    onChange={(e) => setSecondTextColor(e.target.value)}
                  />
                </div>
                <div>
                  <label className={label} htmlFor="cap-second-color-background">
                    {t("brandBackgroundColorLabel")}
                  </label>
                  <input
                    id="cap-second-color-background"
                    className={field}
                    maxLength={7}
                    placeholder="#F3EFE6"
                    value={secondBackgroundColor}
                    disabled={saving}
                    onChange={(e) => setSecondBackgroundColor(e.target.value)}
                  />
                </div>
                <div>
                  <label className={label} htmlFor="cap-second-sender">
                    {t("brandSenderNameLabel")}
                  </label>
                  <input
                    id="cap-second-sender"
                    className={field}
                    maxLength={120}
                    placeholder={t("brandSenderNamePlaceholder")}
                    value={secondSenderName}
                    disabled={saving}
                    onChange={(e) => setSecondSenderName(e.target.value)}
                  />
                </div>
                <div>
                  <label className={label} htmlFor="cap-second-reply-to">
                    {t("brandReplyToLabel")}
                  </label>
                  <input
                    id="cap-second-reply-to"
                    className={field}
                    maxLength={254}
                    type="email"
                    placeholder="hello@example.com"
                    value={secondReplyTo}
                    disabled={saving}
                    onChange={(e) => setSecondReplyTo(e.target.value)}
                  />
                </div>
              </div>
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className={label} htmlFor="cap-second-confirmation-text">
                    {t("brandConfirmationTextLabel")}
                  </label>
                  <textarea
                    id="cap-second-confirmation-text"
                    className={field}
                    maxLength={2000}
                    rows={3}
                    placeholder={t("brandCopyPlaceholderHint")}
                    value={secondConfirmationText}
                    disabled={saving}
                    onChange={(e) => setSecondConfirmationText(e.target.value)}
                  />
                </div>
                <div>
                  <label className={label} htmlFor="cap-second-reminder-text">
                    {t("brandReminderTextLabel")}
                  </label>
                  <textarea
                    id="cap-second-reminder-text"
                    className={field}
                    maxLength={2000}
                    rows={3}
                    placeholder={t("brandCopyPlaceholderHint")}
                    value={secondReminderText}
                    disabled={saving}
                    onChange={(e) => setSecondReminderText(e.target.value)}
                  />
                </div>
              </div>
              <div className="mt-3 flex flex-wrap items-end gap-3">
                <button
                  type="button"
                  disabled={saving}
                  className="rounded-md border border-parchment/20 px-3 py-2 text-sm text-parchment"
                  onClick={() =>
                    void send(
                      {
                        method: "PATCH",
                        body: JSON.stringify({
                          pageId: second.id,
                          logoUrl: secondLogoUrl.trim() || null,
                          logoUrlLight: secondLogoUrlLight.trim() || null,
                          logoUrlWide: secondLogoUrlWide.trim() || null,
                          logoUrlWideLight: secondLogoUrlWideLight.trim() || null,
                          faviconUrl: secondFaviconUrl.trim() || null,
                          hidePoweredBy: secondHidePoweredBy,
                          brandPrimaryColor: secondPrimaryColor.trim() || null,
                          brandTextColor: secondTextColor.trim() || null,
                          brandBackgroundColor: secondBackgroundColor.trim() || null,
                          senderDisplayName: secondSenderName.trim() || null,
                          replyToEmail: secondReplyTo.trim() || null,
                          confirmationText: secondConfirmationText.trim() || null,
                          reminderText: secondReminderText.trim() || null
                        })
                      },
                      pageApi
                    )
                  }
                >
                  {t("brandSave")}
                </button>
              </div>
            </>
          ) : (
            <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className={label} htmlFor="cap-second-name">
                  {t("brandSecondName")}
                </label>
                <input
                  id="cap-second-name"
                  className={field}
                  maxLength={80}
                  value={secondName}
                  disabled={saving}
                  onChange={(e) => setSecondName(e.target.value)}
                />
              </div>
              <div>
                <label className={label} htmlFor="cap-second-slug">
                  {t("brandSecondSlug")}
                </label>
                <input
                  id="cap-second-slug"
                  className={field}
                  maxLength={60}
                  placeholder="aura-body-lab"
                  value={secondSlug}
                  disabled={saving}
                  onChange={(e) => setSecondSlug(e.target.value)}
                />
              </div>
              <div className="flex items-end">
                <button
                  type="button"
                  disabled={saving || secondName.trim() === "" || secondSlug.trim() === ""}
                  className="rounded-md border border-parchment/20 px-3 py-2 text-sm text-parchment"
                  onClick={() =>
                    void send(
                      {
                        method: "POST",
                        body: JSON.stringify({
                          action: "brand",
                          brandName: secondName.trim(),
                          slug: secondSlug.trim()
                        })
                      },
                      pageApi
                    )
                  }
                >
                  {t("brandCreate")}
                </button>
              </div>
            </div>
          )}
        </div>
      ) : null}

      {error ? <p className="mt-3 text-sm text-red-400">{error}</p> : null}
    </Card>
  );
}
