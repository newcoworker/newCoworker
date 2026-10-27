/**
 * Provider matrix for the send-time availability guard. The unit suite and
 * tests/e2e/availability-confirmation.e2e.test.ts both run this. Lookups are
 * injected so the four behaviors do not depend on a live model or a live
 * calendar. Google, Microsoft, and CalDAV busy cases feed slots from the
 * real computeFreeSlots walk.
 */
import { expect } from "vitest";
import { DEFAULT_BUSINESS_HOURS } from "@/lib/business-profile/hours-window";
import { computeFreeSlots } from "@/lib/calendar-tools/handlers";
import { guardOutgoingTimeConfirmation } from "@/lib/calendar-tools/availability-guard";
import {
  OWNER_TIME_HANDOFF_REPLY,
  UNVERIFIED_TIME_REPLY
} from "../supabase/functions/_shared/availability_confirmation";
import { autoResponderVerdict } from "../supabase/functions/_shared/sms_auto_responder";
import type { FindSlotsArgs } from "@/lib/calendar-tools/handlers";
import type { CalendarToolResult } from "@/lib/calendar-tools/handlers";

export const AVAILABILITY_PROVIDERS = [
  "google",
  "microsoft",
  "calendly",
  "cal",
  "caldav",
  "vagaro",
  "acuity",
  "setmore",
  "setmore-link",
  "native",
  "zoom"
] as const;

export type AvailabilityProvider = (typeof AVAILABILITY_PROVIDERS)[number];

const NOW = new Date("2026-10-26T15:29:00.000Z");
const CUSTOMER = "Hi James! Do you have time this afternoon? Perhaps 5pm PST?";
const CONFIRM =
  "That time works for James. You can grab it right here: https://calendly.com/d/d2pq-qhf-6wf";
const ZOOM_CONFIRM = "That time works, I'll send a Zoom link: https://zoom.us/j/123456789";
const REQUESTED = "2026-10-27T00:00:00.000Z";
const ALT = "2026-10-27T13:00:00.000Z";
const FIVE_PM_EASTERN = "2026-10-26T21:00:00.000Z";
const BUSINESS_TZ = "America/New_York";

type Mode = "busy" | "open" | "tz-match" | "tz-miss" | "fail" | "none-today";

const LOOKAHEAD_MS = 14 * 24 * 60 * 60 * 1000;
const LEAD_ZONE = "America/Los_Angeles";

function label(provider: AvailabilityProvider): string {
  if (provider === "zoom") return "google";
  if (provider === "setmore-link") return "setmore";
  if (provider === "native") return "native";
  return provider;
}

function realFreeSlots(): Array<{ startIso: string; endIso: string }> {
  const requested = new Date(REQUESTED);
  return computeFreeSlots(
    new Date("2026-10-26T16:00:00.000Z"),
    new Date("2026-10-28T00:00:00.000Z"),
    [{ start: new Date(requested.getTime() - 15 * 60_000), end: new Date(requested.getTime() + 45 * 60_000) }],
    30 * 60_000,
    3,
    "America/Los_Angeles"
  );
}

/** Rest of the lead's local day is busy. Next openings are later weekdays. */
function nextOpenAfterToday(): Array<{ startIso: string; endIso: string }> {
  const endOfLeadDay = new Date("2026-10-27T07:00:00.000Z");
  return computeFreeSlots(
    NOW,
    new Date(NOW.getTime() + LOOKAHEAD_MS),
    [{ start: NOW, end: endOfLeadDay }],
    30 * 60_000,
    3,
    LEAD_ZONE,
    { hours: DEFAULT_BUSINESS_HOURS, timeZone: LEAD_ZONE }
  );
}

function slotLabel(iso: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: LEAD_ZONE,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short"
  }).format(new Date(iso));
}

function leadDay(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: LEAD_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date(iso));
}

function scriptedSlots(provider: AvailabilityProvider, mode: Mode): Array<{ startIso: string; endIso: string }> {
  if (mode === "none-today") return nextOpenAfterToday();
  if ((provider === "google" || provider === "microsoft" || provider === "caldav") && mode === "busy") {
    return realFreeSlots();
  }
  if (mode === "open" || mode === "tz-match") {
    return [{ startIso: REQUESTED, endIso: "2026-10-27T00:30:00.000Z" }];
  }
  if (mode === "tz-miss") {
    return [{ startIso: FIVE_PM_EASTERN, endIso: "2026-10-26T21:30:00.000Z" }];
  }
  return [{ startIso: ALT, endIso: "2026-10-27T13:30:00.000Z" }];
}

function replyFor(provider: AvailabilityProvider): string {
  return provider === "zoom" ? ZOOM_CONFIRM : CONFIRM;
}

export async function runAvailabilityProvider(provider: AvailabilityProvider): Promise<void> {
  await runOne(provider, "busy");
  await runOne(provider, "open");
  await runOne(provider, "tz-match");
  await runOne(provider, "tz-miss");
  await runOne(provider, "fail");
  await runOne(provider, "none-today");
}

export async function runAvailabilityProviderMatrix(): Promise<void> {
  const free = realFreeSlots();
  expect(free.some((slot) => Math.abs(Date.parse(slot.startIso) - Date.parse(REQUESTED)) < 120_000)).toBe(
    false
  );
  expect(free.length).toBeGreaterThan(0);

  for (const provider of AVAILABILITY_PROVIDERS) {
    await runAvailabilityProvider(provider);
  }
}

async function runOne(provider: AvailabilityProvider, mode: Mode): Promise<void> {
  const calls: FindSlotsArgs[] = [];
  const findSlots = async (_businessId: string, args: FindSlotsArgs): Promise<CalendarToolResult> => {
    calls.push(args);
    if (mode === "fail") return { ok: false, detail: "calendar_lookup_failed" };
    if (provider === "native") return { ok: false, detail: "calendar_not_connected" };
    if (provider === "setmore-link") {
      return {
        ok: true,
        detail: "setmore_link_only",
        data: { provider: "setmore", bookingLink: "https://setmore.com/book/acme", slots: [] }
      };
    }
    const tight =
      args.earliest !== undefined &&
      args.latest !== undefined &&
      Date.parse(args.latest) - Date.parse(args.earliest) <= 31 * 60_000;
    const slots = scriptedSlots(provider, mode);
    if ((mode === "busy" || mode === "none-today") && tight) {
      return { ok: true, data: { provider: label(provider), slots: [], schedulingUrl: "https://calendly.com/acme/intro" } };
    }
    return {
      ok: true,
      data: {
        provider: label(provider),
        slots,
        schedulingUrl: "https://calendly.com/acme/intro"
      }
    };
  };
  const nativeSlots = async () => {
    const slots = scriptedSlots("native", mode);
    return { ok: true as const, timezone: "America/Los_Angeles", slots };
  };

  const result = await guardOutgoingTimeConfirmation(
    {
      businessId: "11111111-1111-4111-8111-111111111111",
      reply: replyFor(provider),
      customerText: CUSTOMER,
      now: NOW,
      timezone: BUSINESS_TZ
    },
    { findSlots, nativeSlots }
  );

  if (provider !== "native" && provider !== "setmore-link" && mode !== "fail") {
    expect(calls[0]?.timezone, provider).toBe("America/Los_Angeles");
  }

  if (mode === "fail") {
    expect(result.rewritten, provider).toBe(true);
    expect(result.reply).toContain("can't confirm that time");
    expect(result.reply.toLowerCase()).not.toContain("that time works");
    return;
  }

  if (provider === "setmore-link") {
    expect(result.rewritten, `${provider} ${mode}`).toBe(true);
    expect(result.reply).toContain("https://setmore.com/book/acme");
    expect(result.reply.toLowerCase()).not.toContain("that time works");
    if (mode === "none-today") {
      // A link-only page has no slot list, so a closed day cannot invent times.
      expect(result.reply).not.toMatch(/\d{1,2}:\d{2}/);
    }
    return;
  }

  if (mode === "open" || mode === "tz-match") {
    expect(result.rewritten, `${provider} ${mode}`).toBe(false);
    expect(result.reply).toBe(replyFor(provider));
    return;
  }

  if (mode === "none-today") {
    const offered = nextOpenAfterToday();
    expect(offered.length, provider).toBeGreaterThanOrEqual(2);
    expect(offered.length, provider).toBeLessThanOrEqual(3);
    expect(result.rewritten, provider).toBe(true);
    expect(result.reply.toLowerCase(), provider).not.toContain("that time works");
    expect(result.reply, provider).toContain("can't confirm that time");
    for (const slot of offered) {
      expect(leadDay(slot.startIso) > "2026-10-26", provider).toBe(true);
      expect(result.reply, provider).toContain(slotLabel(slot.startIso));
    }
    expect(result.reply, provider).not.toContain("5:00 PM");
    if (provider !== "native") {
      const wide = calls[1];
      expect(wide?.earliest, provider).toBe(NOW.toISOString());
      expect(Date.parse(wide?.latest ?? "") - Date.parse(wide?.earliest ?? ""), provider).toBe(LOOKAHEAD_MS);
      expect(wide?.timezone, provider).toBe(LEAD_ZONE);
    }
    return;
  }

  expect(result.rewritten, `${provider} ${mode}`).toBe(true);
  expect(result.reply.toLowerCase()).not.toContain("that time works");
  expect(result.reply).toContain("can't confirm that time");
  if (mode === "busy") {
    const offered = scriptedSlots(provider, "busy");
    const formatted = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short"
    }).format(new Date(offered[0].startIso));
    expect(result.reply, provider).toContain(formatted);
  }
}

const BIZ = "056034a7-e84c-444d-8d15-747eeb1fa899";
const JAMES = "https://calendly.com/james-kyp-ads/30min";
const LIZ = "https://calendly.com/elizabethastone/30min";
const NINE_AM_PT = "2026-10-26T16:00:00.000Z";
const WED = "2026-10-28T16:00:00.000Z";
const ACCEPT = "9:00 AM PT works for you.";
const OFFERED = "Owner: How about 9:00 AM PT?\n9 ok";

/**
 * KYP Ads, Oct 27 2026. James's Calendly needed a reconnect. The lead
 * accepted 9:00 AM PT twice. The coworker must stay on James's calendar.
 */
export async function runPrimaryCalendarIncident(): Promise<void> {
  const alerts: string[] = [];
  const failed = await guardOutgoingTimeConfirmation(
    {
      businessId: BIZ,
      reply: ACCEPT,
      customerText: OFFERED,
      now: NOW,
      timezone: "America/Los_Angeles"
    },
    {
      findSlots: async () => ({ ok: false, detail: "calendar_lookup_failed" }),
      notifyTeam: async (_id, reason) => {
        alerts.push(reason);
      }
    }
  );
  expect(failed.reply).toBe(UNVERIFIED_TIME_REPLY);
  expect(failed.reply).not.toContain("not an open slot");
  expect(failed.reply).not.toContain(LIZ);
  expect(alerts).toEqual(["calendar_lookup_failed"]);

  const open = await guardOutgoingTimeConfirmation(
    {
      businessId: BIZ,
      reply: ACCEPT,
      customerText: "9:00 AM PT works",
      now: NOW,
      timezone: "America/Los_Angeles"
    },
    {
      findSlots: async () => ({
        ok: true,
        data: { provider: "calendly", slots: [{ startIso: NINE_AM_PT }], schedulingUrl: JAMES }
      })
    }
  );
  expect(open.rewritten).toBe(false);
  expect(open.reply).not.toContain(LIZ);

  const busy = await guardOutgoingTimeConfirmation(
    {
      businessId: BIZ,
      reply: ACCEPT,
      customerText: "9:00 AM PT works",
      now: NOW,
      timezone: "America/Los_Angeles"
    },
    {
      findSlots: async () => ({
        ok: true,
        data: { provider: "calendly", slots: [{ startIso: WED }], schedulingUrl: JAMES }
      })
    }
  );
  expect(busy.reply).toContain(JAMES);
  expect(busy.reply).not.toContain(LIZ);
  expect(busy.reply).toContain("not an open slot");

  const owner = await guardOutgoingTimeConfirmation(
    {
      businessId: BIZ,
      reply: ACCEPT,
      customerText: OFFERED,
      now: NOW,
      timezone: "America/Los_Angeles"
    },
    {
      findSlots: async () => ({
        ok: true,
        data: { slots: [{ startIso: WED }], schedulingUrl: LIZ }
      })
    }
  );
  expect(owner.reply).toBe(OWNER_TIME_HANDOFF_REPLY);
  expect(owner.reply).not.toContain(LIZ);

  expect(
    autoResponderVerdict(
      [{ text: "9 ok", atMs: 0, id: "a" }],
      { text: "9 ok!", atMs: 2_000, id: "b" }
    )
  ).toEqual({ suppress: true, reason: "duplicate_delivery" });
}
