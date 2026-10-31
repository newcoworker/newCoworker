/**
 * New flow timezone fields follow the business, then the flow's own time
 * window, then America/New_York. A Phoenix browser must not leak into a
 * Toronto or New York tenant, and a zone already saved on the flow stays.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FLOW_TIMEZONE_LAST_RESORT,
  defaultEnabledCallWindow,
  defaultEnabledOfferWindow,
  defaultEnabledQuietHours,
  defaultEnabledTimeWindow,
  normalizeBusinessTimezone,
  resolveFlowEditorTimezone,
  savedOrEditorTimezone
} from "@/lib/ai-flows/editor-timezone";
import { HQ_QUIET_HOURS, initialLeadFollowUpTimezone } from "@/lib/follow-up/cadence";
import { defaultFirstWeekCadence } from "../supabase/functions/_shared/follow_up_cadence";

const ROOT = join(__dirname, "..");

const TORONTO = {
  businessTimezone: "America/Toronto"
};
const NEW_YORK = {
  businessTimezone: "America/New_York"
};

describe("resolveFlowEditorTimezone", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses the business timezone when the browser is America/Phoenix", () => {
    const resolved = vi.fn(() => ({ timeZone: "America/Phoenix" }));
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(
      () => ({ resolvedOptions: resolved }) as unknown as Intl.DateTimeFormat
    );

    expect(resolveFlowEditorTimezone(TORONTO)).toBe("America/Toronto");
    expect(resolveFlowEditorTimezone(NEW_YORK)).toBe("America/New_York");
    expect(resolveFlowEditorTimezone({ businessTimezone: "  America/Toronto  " })).toBe(
      "America/Toronto"
    );
    expect(resolved).not.toHaveBeenCalled();
  });

  it("falls back to the flow time window, then America/New_York", () => {
    expect(
      resolveFlowEditorTimezone({
        businessTimezone: "  ",
        timeWindowTimezone: "America/Toronto"
      })
    ).toBe("America/Toronto");
    expect(
      resolveFlowEditorTimezone({
        businessTimezone: null,
        timeWindowTimezone: "America/Chicago"
      })
    ).toBe("America/Chicago");
    expect(resolveFlowEditorTimezone({})).toBe(FLOW_TIMEZONE_LAST_RESORT);
    expect(resolveFlowEditorTimezone({ businessTimezone: "", timeWindowTimezone: "  " })).toBe(
      "America/New_York"
    );
    expect(FLOW_TIMEZONE_LAST_RESORT).toBe("America/New_York");
    expect(FLOW_TIMEZONE_LAST_RESORT).not.toBe("America/Phoenix");
  });

  it("prefers the business timezone over a Phoenix time window", () => {
    expect(
      resolveFlowEditorTimezone({
        businessTimezone: "America/New_York",
        timeWindowTimezone: "America/Phoenix"
      })
    ).toBe("America/New_York");
  });

  it("treats a missing zone as absent and keeps a real one", () => {
    expect(normalizeBusinessTimezone(undefined)).toBeNull();
    expect(normalizeBusinessTimezone(null)).toBeNull();
    expect(normalizeBusinessTimezone("")).toBeNull();
    expect(normalizeBusinessTimezone("   ")).toBeNull();
    expect(normalizeBusinessTimezone("America/Toronto")).toBe("America/Toronto");
  });
});

describe("editor window defaults", () => {
  it("stamps quiet hours, the offer window, the time window, and the call window from the business", () => {
    expect(defaultEnabledQuietHours(TORONTO)).toEqual({
      timezone: "America/Toronto",
      noSendAfter: "22:00",
      resumeAt: "08:30"
    });
    expect(defaultEnabledOfferWindow(NEW_YORK)).toEqual({
      timezone: "America/New_York",
      quietStart: "21:00",
      quietEnd: "08:30",
      graceMinutes: 10
    });
    expect(defaultEnabledTimeWindow(TORONTO)).toEqual({
      timezone: "America/Toronto",
      start: "09:00",
      end: "17:00"
    });
    expect(defaultEnabledCallWindow(NEW_YORK)).toEqual({
      timezone: "America/New_York",
      start: "08:30",
      end: "21:00",
      outside: "skip"
    });
  });

  it("uses the flow time window when the business has no timezone", () => {
    const input = { businessTimezone: null, timeWindowTimezone: "America/Toronto" };
    expect(defaultEnabledQuietHours(input).timezone).toBe("America/Toronto");
    expect(defaultEnabledOfferWindow(input).timezone).toBe("America/Toronto");
    expect(defaultEnabledCallWindow(input).timezone).toBe("America/Toronto");
  });

  it("uses America/New_York only when the business and the flow window are both blank", () => {
    expect(defaultEnabledQuietHours({}).timezone).toBe("America/New_York");
    expect(defaultEnabledOfferWindow({ businessTimezone: " " }).timezone).toBe("America/New_York");
    expect(defaultEnabledTimeWindow({}).timezone).toBe("America/New_York");
    expect(defaultEnabledCallWindow({ timeWindowTimezone: "" }).timezone).toBe("America/New_York");
  });

  it("keeps a timezone already saved on the flow", () => {
    expect(
      savedOrEditorTimezone("America/Phoenix", {
        businessTimezone: "America/Toronto"
      })
    ).toBe("America/Phoenix");
    expect(savedOrEditorTimezone("  ", TORONTO)).toBe("America/Toronto");
    expect(savedOrEditorTimezone(undefined, {})).toBe("America/New_York");
  });
});

describe("lead follow-up timezone default", () => {
  it("keeps a saved cadence zone, uses the business zone for everyone else, and leaves HQ on Phoenix", () => {
    expect(
      initialLeadFollowUpTimezone({
        savedTimezone: "America/Phoenix",
        isHq: false,
        businessTimezone: "America/Toronto"
      })
    ).toBe("America/Phoenix");
    expect(
      initialLeadFollowUpTimezone({
        savedTimezone: "  ",
        isHq: false,
        businessTimezone: "America/Toronto"
      })
    ).toBe("America/Toronto");
    expect(
      initialLeadFollowUpTimezone({
        savedTimezone: null,
        isHq: true,
        businessTimezone: "America/New_York"
      })
    ).toBe(HQ_QUIET_HOURS.timezone);
    expect(
      initialLeadFollowUpTimezone({
        isHq: false,
        businessTimezone: null
      })
    ).toBe("America/New_York");
  });

  it("builds the unsaved first-week cadence in the last-resort zone, not Phoenix", () => {
    const blank = defaultFirstWeekCadence({ timezone: "  ", brand: "Northwind" });
    expect(blank.quietHours.timezone).toBe(FLOW_TIMEZONE_LAST_RESORT);
    expect(blank.quietHours.timezone).not.toBe("America/Phoenix");
  });
});

describe("flow editor sources do not hardcode Phoenix or the browser zone", () => {
  it("wires the business timezone through the builder and the settings form", () => {
    const manager = readFileSync(
      join(ROOT, "src/components/dashboard/AiFlowsManager.tsx"),
      "utf8"
    );
    expect(manager).not.toContain("America/Phoenix");
    expect(manager).not.toContain("browserTimezone");
    expect(manager).not.toContain("resolvedOptions");
    expect(manager).toContain("defaultEnabledQuietHours");
    expect(manager).toContain("defaultEnabledOfferWindow");
    expect(manager).toContain("defaultEnabledTimeWindow");
    expect(manager).toContain("defaultEnabledCallWindow");
    expect(manager).toContain("savedOrEditorTimezone");
    expect(manager).toContain("resolveFlowEditorTimezone");

    const page = readFileSync(join(ROOT, "src/app/dashboard/aiflows/page.tsx"), "utf8");
    expect(page).toContain("timezone");
    expect(page).toContain("businessTimezone={businessTimezone}");

    const settings = readFileSync(
      join(ROOT, "src/app/dashboard/settings/business/page.tsx"),
      "utf8"
    );
    expect(settings).not.toContain("America/Phoenix");
    expect(settings).toContain("initialLeadFollowUpTimezone");
  });
});
