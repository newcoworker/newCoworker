/**
 * Which Integrations connections can block booking open times, and how a
 * saved selection is parsed. Pure: no database, no tokens.
 */
import { describe, expect, it } from "vitest";
import {
  BUSY_SOURCE_REF_MAX,
  busySourceLabel,
  busySourceProviderLabel,
  busySourceRef,
  normalizeBusySourceRefsForSave,
  parseBusySourceRef,
  parseBusySourceRefList,
  workspaceConnectionCanSupplyBusy
} from "@/lib/calendar-tools/busy-sources";

const EXTRA = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const OTHER = "44444444-4444-4444-8444-444444444444";

describe("parseBusySourceRef", () => {
  it("accepts a workspace or caldav uuid and normalizes the kind", () => {
    expect(parseBusySourceRef(`  WORKSPACE:${EXTRA}  `)).toEqual({
      kind: "workspace",
      id: EXTRA
    });
    expect(parseBusySourceRef(`caldav:${OTHER.toUpperCase()}`)).toEqual({
      kind: "caldav",
      id: OTHER.toUpperCase()
    });
    expect(busySourceRef("workspace", EXTRA)).toBe(`workspace:${EXTRA}`);
  });

  it("rejects anything that is not one of those two refs", () => {
    expect(parseBusySourceRef(12)).toBeNull();
    expect(parseBusySourceRef(null)).toBeNull();
    expect(parseBusySourceRef("no-colon")).toBeNull();
    expect(parseBusySourceRef(":missing-kind")).toBeNull();
    expect(parseBusySourceRef("zoom:33333333-3333-4333-8333-333333333333")).toBeNull();
    expect(parseBusySourceRef("workspace:not-a-uuid")).toBeNull();
    expect(parseBusySourceRef("workspace:")).toBeNull();
  });
});

describe("parseBusySourceRefList", () => {
  it("drops junk, collapses duplicates, and caps the fan-out", () => {
    expect(parseBusySourceRefList("nope")).toEqual([]);
    const eleven = Array.from({ length: 11 }, (_, i) => {
      const n = i.toString(16);
      return `workspace:${n}${n}${n}${n}${n}${n}${n}${n}-4444-4444-8444-444444444444`;
    });
    const parsed = parseBusySourceRefList([
      `workspace:${EXTRA}`,
      "not a ref",
      `WORKSPACE:${EXTRA}`,
      3,
      ...eleven
    ]);
    expect(parsed[0]).toBe(`workspace:${EXTRA}`);
    expect(parsed.filter((ref) => ref === `workspace:${EXTRA}`)).toHaveLength(1);
    expect(parsed).toHaveLength(BUSY_SOURCE_REF_MAX);
    expect(parsed).not.toContain(eleven[10]);
  });
});

describe("normalizeBusySourceRefsForSave", () => {
  const selectable = new Set([`workspace:${EXTRA}`, `caldav:${OTHER}`]);

  it("keeps only accounts the owner can check, collapsing duplicates", () => {
    expect(
      normalizeBusySourceRefsForSave(
        [`  workspace:${EXTRA}  `, `workspace:${EXTRA}`, `caldav:${OTHER}`],
        selectable
      )
    ).toEqual({
      ok: true,
      refs: [`workspace:${EXTRA}`, `caldav:${OTHER}`]
    });
    expect(normalizeBusySourceRefsForSave([], selectable)).toEqual({ ok: true, refs: [] });
  });

  it("refuses a non-list, an unknown account, and a list over the cap", () => {
    expect(normalizeBusySourceRefsForSave("workspace:x", selectable)).toEqual({
      ok: false,
      detail: "invalid_connection"
    });
    expect(normalizeBusySourceRefsForSave(["not-a-ref"], selectable)).toEqual({
      ok: false,
      detail: "invalid_connection"
    });
    expect(
      normalizeBusySourceRefsForSave(
        ["workspace:99999999-9999-4999-8999-999999999999"],
        selectable
      )
    ).toEqual({ ok: false, detail: "invalid_connection" });
    expect(
      normalizeBusySourceRefsForSave([`WORKSPACE:${EXTRA.toUpperCase()}`], selectable)
    ).toEqual({ ok: true, refs: [`workspace:${EXTRA}`] });
    const tooMany = Array.from({ length: BUSY_SOURCE_REF_MAX + 1 }, () => `workspace:${EXTRA}`);
    expect(normalizeBusySourceRefsForSave(tooMany, selectable)).toEqual({
      ok: false,
      detail: "too_many"
    });
  });
});

describe("workspaceConnectionCanSupplyBusy", () => {
  function row(over: {
    provider_config_key: string;
    oauth_scope?: string | null;
    is_active?: boolean;
  }) {
    return {
      provider_config_key: over.provider_config_key,
      oauth_scope: over.oauth_scope === undefined ? null : over.oauth_scope,
      is_active: over.is_active ?? true
    };
  }

  it("treats calendar keys with an unknown scope as calendars, and mail keys as not", () => {
    expect(workspaceConnectionCanSupplyBusy(row({ provider_config_key: "google" }))).toBe(true);
    expect(workspaceConnectionCanSupplyBusy(row({ provider_config_key: " Google " }))).toBe(true);
    expect(workspaceConnectionCanSupplyBusy(row({ provider_config_key: "google-calendar" }))).toBe(
      true
    );
    expect(workspaceConnectionCanSupplyBusy(row({ provider_config_key: "outlook" }))).toBe(true);
    expect(workspaceConnectionCanSupplyBusy(row({ provider_config_key: "outlook-calendar" }))).toBe(
      true
    );
    expect(workspaceConnectionCanSupplyBusy(row({ provider_config_key: "gmail" }))).toBe(false);
    expect(workspaceConnectionCanSupplyBusy(row({ provider_config_key: "google-mail" }))).toBe(
      false
    );
    expect(
      workspaceConnectionCanSupplyBusy(row({ provider_config_key: "google", oauth_scope: "" }))
    ).toBe(true);
    expect(
      workspaceConnectionCanSupplyBusy(row({ provider_config_key: "gmail", oauth_scope: "" }))
    ).toBe(false);
    expect(workspaceConnectionCanSupplyBusy(row({ provider_config_key: "google-foo" }))).toBe(
      false
    );
    expect(workspaceConnectionCanSupplyBusy(row({ provider_config_key: "outlook-foo" }))).toBe(
      false
    );
    expect(workspaceConnectionCanSupplyBusy(row({ provider_config_key: "slack" }))).toBe(false);
    expect(workspaceConnectionCanSupplyBusy(row({ provider_config_key: "google", is_active: false }))).toBe(
      false
    );
  });

  it("trusts a granted scope over the key", () => {
    expect(
      workspaceConnectionCanSupplyBusy(
        row({
          provider_config_key: "gmail",
          oauth_scope: "https://www.googleapis.com/auth/calendar.events"
        })
      )
    ).toBe(true);
    expect(
      workspaceConnectionCanSupplyBusy(
        row({
          provider_config_key: "google-mail",
          oauth_scope: "https://www.googleapis.com/auth/calendar.freebusy"
        })
      )
    ).toBe(true);
    expect(
      workspaceConnectionCanSupplyBusy(
        row({
          provider_config_key: "google",
          oauth_scope: "https://www.googleapis.com/auth/calendar.app.created"
        })
      )
    ).toBe(false);
    expect(
      workspaceConnectionCanSupplyBusy(
        row({
          provider_config_key: "google-foo",
          oauth_scope: "https://www.googleapis.com/auth/calendar.events"
        })
      )
    ).toBe(true);
    expect(
      workspaceConnectionCanSupplyBusy(
        row({ provider_config_key: "outlook", oauth_scope: "Calendars.ReadWrite Mail.Send" })
      )
    ).toBe(true);
    expect(
      workspaceConnectionCanSupplyBusy(
        row({ provider_config_key: "outlook", oauth_scope: "Calendars.Read.Shared" })
      )
    ).toBe(true);
    expect(
      workspaceConnectionCanSupplyBusy(
        row({ provider_config_key: "outlook", oauth_scope: "Mail.Read Mail.Send" })
      )
    ).toBe(false);
    expect(
      workspaceConnectionCanSupplyBusy(
        row({ provider_config_key: "outlook-foo", oauth_scope: "Mail.Send" })
      )
    ).toBe(false);
  });
});

describe("busy source labels", () => {
  it("names the provider, and the address when there is one", () => {
    expect(busySourceProviderLabel("google")).toBe("Google");
    expect(busySourceProviderLabel("microsoft")).toBe("Microsoft 365");
    expect(busySourceProviderLabel("caldav")).toBe("CalDAV");
    expect(busySourceLabel("google", "  extra@example.com  ")).toBe("Google: extra@example.com");
    expect(busySourceLabel("microsoft", null)).toBe("Microsoft 365");
    expect(busySourceLabel("caldav", "   ")).toBe("CalDAV");
  });
});
