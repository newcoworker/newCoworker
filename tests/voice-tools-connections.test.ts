import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/workspace-oauth-connections", () => ({
  listWorkspaceOAuthConnections: vi.fn()
}));
vi.mock("@/lib/db/vagaro-connections", () => ({
  getActiveVagaroConnectionId: vi.fn()
}));
vi.mock("@/lib/db/acuity-connections", () => ({
  getActiveAcuityConnectionId: vi.fn()
}));
vi.mock("@/lib/db/cal-connections", () => ({
  getActiveCalConnectionId: vi.fn()
}));
vi.mock("@/lib/db/setmore-connections", () => ({
  getActiveSetmoreConnectionId: vi.fn()
}));
vi.mock("@/lib/db/calendly-connections", () => ({
  getActiveCalendlyConnectionId: vi.fn(),
  listActiveCalendlyConnections: vi.fn()
}));
vi.mock("@/lib/db/caldav-connections", () => ({
  getActiveCaldavConnectionId: vi.fn()
}));

import { listWorkspaceOAuthConnections } from "@/lib/db/workspace-oauth-connections";
import { getActiveVagaroConnectionId } from "@/lib/db/vagaro-connections";
import { getActiveAcuityConnectionId } from "@/lib/db/acuity-connections";
import { getActiveCalConnectionId } from "@/lib/db/cal-connections";
import { getActiveSetmoreConnectionId } from "@/lib/db/setmore-connections";
import {
  getActiveCalendlyConnectionId,
  listActiveCalendlyConnections
} from "@/lib/db/calendly-connections";
import { getActiveCaldavConnectionId } from "@/lib/db/caldav-connections";
import {
  CALDAV_DIRECT_KEY,
  CALENDLY_DIRECT_KEY,
  isEmailProviderConfigKey,
  isWorkspaceCalendarProvider,
  providerFromKey,
  resolveCalendarConnection,
  listMailCapableConnections,
  resolveEmailConnection,
  resolveSharedCalendarHost,
  resolveVoiceConnection
} from "@/lib/voice-tools/connections";

const businessId = "11111111-1111-4111-8111-111111111111";

function fakeRow(
  provider_config_key: string,
  connection_id = `cx-${provider_config_key}`,
  over: {
    is_active?: boolean;
    oauth_scope?: string | null;
    needs_reauth?: boolean;
    transport?: "nango" | "direct";
  } = {}
) {
  // Realistic defaults: a live row with no recorded scope, which is what every
  // Nango row looks like. Cases that exercise the capability gate override them.
  return {
    provider_config_key,
    connection_id,
    is_active: over.is_active ?? true,
    needs_reauth: over.needs_reauth ?? false,
    oauth_scope: over.oauth_scope ?? null,
    transport: over.transport
  } as never;
}

describe("resolveVoiceConnection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getActiveVagaroConnectionId).mockResolvedValue(null);
    vi.mocked(getActiveAcuityConnectionId).mockResolvedValue(null);
    vi.mocked(getActiveCalConnectionId).mockResolvedValue(null);
    vi.mocked(getActiveSetmoreConnectionId).mockResolvedValue(null);
    vi.mocked(getActiveCalendlyConnectionId).mockResolvedValue(null);
    vi.mocked(getActiveCaldavConnectionId).mockResolvedValue(null);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("returns null when no matching connection exists", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([fakeRow("slack")]);
    const res = await resolveVoiceConnection(businessId, ["google-mail", "outlook"]);
    expect(res).toBeNull();
  });

  it("prefers the first match in the preferred list", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("outlook"),
      fakeRow("google-mail")
    ]);
    const res = await resolveVoiceConnection(businessId, ["google-mail", "outlook"]);
    expect(res).not.toBeNull();
    expect(res!.provider).toBe("google");
    expect(res!.providerConfigKey).toBe("google-mail");
    expect(res!.connectionId).toBe("cx-google-mail");
  });

  it("resolveEmailConnection picks Google before Microsoft", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("outlook"),
      fakeRow("google-mail")
    ]);
    const res = await resolveEmailConnection(businessId);
    expect(res?.provider).toBe("google");
  });

  it("resolveEmailConnection skips an ACTIVE nango mailbox and uses a direct sibling", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("gmail", "nango-gmail", { transport: "nango", is_active: true }),
      fakeRow("outlook", "direct-outlook", { transport: "direct", is_active: true })
    ]);
    const res = await resolveEmailConnection(businessId);
    expect(res?.providerConfigKey).toBe("outlook");
    expect(res?.connectionId).toBe("direct-outlook");
  });

  it("resolveEmailConnection returns null when the only mailbox is an active nango row", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("outlook", "nango-only", { transport: "nango", is_active: true })
    ]);
    await expect(resolveEmailConnection(businessId)).resolves.toBeNull();
  });

  it("resolveEmailConnection falls back to Microsoft when Google is absent", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([fakeRow("outlook")]);
    const res = await resolveEmailConnection(businessId);
    expect(res?.provider).toBe("microsoft");
    expect(res?.providerConfigKey).toBe("outlook");
  });

  it("resolveEmailConnection accepts the broad google workspace connection", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("outlook"),
      fakeRow("google")
    ]);
    const res = await resolveEmailConnection(businessId);
    expect(res?.provider).toBe("google");
    expect(res?.providerConfigKey).toBe("google");
  });

  it("resolveEmailConnection prefers a dedicated gmail connection over the broad google one", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("google"),
      fakeRow("gmail")
    ]);
    const res = await resolveEmailConnection(businessId);
    expect(res?.providerConfigKey).toBe("gmail");
  });

  it("resolveCalendarConnection accepts google-calendar", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([fakeRow("google-calendar")]);
    const res = await resolveCalendarConnection(businessId);
    expect(res?.provider).toBe("google");
    expect(res?.providerConfigKey).toBe("google-calendar");
  });

  it("resolveCalendarConnection falls back to the broad google/outlook connections", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([fakeRow("outlook")]);
    const ms = await resolveCalendarConnection(businessId);
    expect(ms?.provider).toBe("microsoft");
    expect(ms?.providerConfigKey).toBe("outlook");

    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("outlook"),
      fakeRow("google")
    ]);
    const g = await resolveCalendarConnection(businessId);
    expect(g?.provider).toBe("google");
    expect(g?.providerConfigKey).toBe("google");
  });

  it("resolveCalendarConnection still prefers a dedicated calendar connection", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("google"),
      fakeRow("outlook-calendar")
    ]);
    const res = await resolveCalendarConnection(businessId);
    expect(res?.providerConfigKey).toBe("outlook-calendar");
  });

  it("ignores a legacy Nango calendly row entirely (the fallback key was removed)", async () => {
    // A stray legacy row alone resolves nothing…
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([fakeRow("calendly")]);
    expect(await resolveCalendarConnection(businessId)).toBeNull();

    // …and never shadows the broad workspace fallbacks.
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("calendly"),
      fakeRow("google")
    ]);
    const g = await resolveCalendarConnection(businessId);
    expect(g?.providerConfigKey).toBe("google");
    expect(g?.provider).toBe("google");
  });

  it("resolveCalendarConnection puts an active Vagaro connection ahead of everything", async () => {
    vi.mocked(getActiveVagaroConnectionId).mockResolvedValue("vagaro-row-1");
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([fakeRow("google-calendar")]);
    const res = await resolveCalendarConnection(businessId);
    expect(res).toEqual({
      provider: "vagaro",
      providerConfigKey: "vagaro",
      connectionId: "vagaro-row-1"
    });
    // Never even lists Nango connections once Vagaro answers.
    expect(listWorkspaceOAuthConnections).not.toHaveBeenCalled();
  });

  it("keeps a flagged dedicated book selected instead of falling through to Google", async () => {
    // The Vagaro ID probe returns the row even when it needs reconnect
    // (decrypted getActiveVagaroConnection is what skips the dead token).
    // If the probe hid it, this would list workspace Google and silently
    // switch calendars, the one unacceptable outcome.
    vi.mocked(getActiveVagaroConnectionId).mockResolvedValue("vagaro-flagged-1");
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([fakeRow("google-calendar")]);
    const res = await resolveCalendarConnection(businessId);
    expect(res).toEqual({
      provider: "vagaro",
      providerConfigKey: "vagaro",
      connectionId: "vagaro-flagged-1"
    });
    expect(listWorkspaceOAuthConnections).not.toHaveBeenCalled();
    expect(getActiveAcuityConnectionId).not.toHaveBeenCalled();
  });

  it("resolveCalendarConnection puts Cal.com ahead of workspace calendars and behind Acuity", async () => {
    vi.mocked(getActiveCalConnectionId).mockResolvedValue("cal-row-1");
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([fakeRow("google-calendar")]);
    const res = await resolveCalendarConnection(businessId);
    expect(res).toEqual({
      provider: "cal",
      providerConfigKey: "cal",
      connectionId: "cal-row-1"
    });
    expect(listWorkspaceOAuthConnections).not.toHaveBeenCalled();

    vi.mocked(getActiveAcuityConnectionId).mockResolvedValue("acuity-row-1");
    const acuityWins = await resolveCalendarConnection(businessId);
    expect(acuityWins?.provider).toBe("acuity");
    expect(getActiveCalConnectionId).toHaveBeenCalledTimes(1);
  });

  it("puts a saved Setmore connection ahead of Google and behind Cal.com", async () => {
    vi.mocked(getActiveSetmoreConnectionId).mockResolvedValue("setmore-row-1");
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([fakeRow("google-calendar")]);
    const setmore = await resolveCalendarConnection(businessId);
    expect(setmore).toEqual({
      provider: "setmore",
      providerConfigKey: "setmore",
      connectionId: "setmore-row-1"
    });
    expect(listWorkspaceOAuthConnections).not.toHaveBeenCalled();

    vi.mocked(getActiveCalConnectionId).mockResolvedValue("cal-row-1");
    const calWins = await resolveCalendarConnection(businessId);
    expect(calWins?.provider).toBe("cal");
    expect(getActiveSetmoreConnectionId).toHaveBeenCalledTimes(1);

    vi.mocked(getActiveCalConnectionId).mockResolvedValue(null);
    vi.mocked(getActiveSetmoreConnectionId).mockResolvedValue(null);
    const google = await resolveCalendarConnection(businessId);
    expect(google?.provider).toBe("google");
    expect(getActiveSetmoreConnectionId).toHaveBeenCalledTimes(2);
  });

  it("resolveCalendarConnection puts an active Acuity connection ahead of the workspace calendars", async () => {
    vi.mocked(getActiveAcuityConnectionId).mockResolvedValue("acuity-row-1");
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([fakeRow("google-calendar")]);
    const res = await resolveCalendarConnection(businessId);
    expect(res).toEqual({
      provider: "acuity",
      providerConfigKey: "acuity",
      connectionId: "acuity-row-1"
    });
    // Acuity holds the merchant's real book, so an incidental all-in-one
    // Google connect must not win. Never even lists Nango connections.
    expect(listWorkspaceOAuthConnections).not.toHaveBeenCalled();
  });

  it("keeps resolving to Vagaro when a tenant has BOTH Vagaro and Acuity", async () => {
    // Vagaro is the incumbent. A tenant that resolves to Vagaro today must
    // still resolve to Vagaro after this deploys: a silent provider switch
    // would move live bookings to a different book.
    vi.mocked(getActiveVagaroConnectionId).mockResolvedValue("vagaro-row-1");
    vi.mocked(getActiveAcuityConnectionId).mockResolvedValue("acuity-row-1");
    const res = await resolveCalendarConnection(businessId);
    expect(res?.provider).toBe("vagaro");
    // The Acuity probe is never even reached, so it costs nothing.
    expect(getActiveAcuityConnectionId).not.toHaveBeenCalled();
  });

  it("resolveCalendarConnection resolves a direct CalDAV connection", async () => {
    vi.mocked(getActiveCaldavConnectionId).mockResolvedValue("caldav-row-1");
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([]);
    const res = await resolveCalendarConnection(businessId);
    expect(res).toEqual({
      provider: "caldav",
      providerConfigKey: CALDAV_DIRECT_KEY,
      connectionId: "caldav-row-1"
    });
  });

  it("direct CalDAV loses to native calendars but beats Calendly (real booking > link-only)", async () => {
    vi.mocked(getActiveCaldavConnectionId).mockResolvedValue("caldav-row-1");
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([fakeRow("google-calendar")]);
    const native = await resolveCalendarConnection(businessId);
    expect(native?.providerConfigKey).toBe("google-calendar");

    vi.mocked(getActiveCalendlyConnectionId).mockResolvedValue("calendly-row-1");
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([fakeRow("calendly")]);
    const caldav = await resolveCalendarConnection(businessId);
    expect(caldav?.providerConfigKey).toBe(CALDAV_DIRECT_KEY);
    expect(caldav?.provider).toBe("caldav");
  });

  it("resolveCalendarConnection resolves a direct (PAT) Calendly connection", async () => {
    vi.mocked(getActiveCalendlyConnectionId).mockResolvedValue("calendly-row-1");
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([]);
    const res = await resolveCalendarConnection(businessId);
    expect(res).toEqual({
      provider: "calendly",
      providerConfigKey: CALENDLY_DIRECT_KEY,
      connectionId: "calendly-row-1"
    });
  });

  it("stays on the oldest calendar when that account needs a reconnect", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("google-calendar", "cx-james", { needs_reauth: true }),
      fakeRow("google-calendar", "cx-liz")
    ]);
    expect(await resolveCalendarConnection(businessId)).toEqual({
      provider: "google",
      providerConfigKey: "google-calendar",
      connectionId: "cx-james",
      needsReauth: true
    });
  });

  it("skips a dead Nango calendar row instead of treating it as the book", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("google-calendar", "cx-dead", { transport: "nango" }),
      fakeRow("google-calendar", "cx-live")
    ]);
    expect(await resolveCalendarConnection(businessId)).toMatchObject({ connectionId: "cx-live" });

    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("google-calendar", "cx-off", { is_active: false }),
      fakeRow("outlook-calendar", "cx-ms")
    ]);
    expect(await resolveCalendarConnection(businessId)).toMatchObject({
      providerConfigKey: "outlook-calendar",
      connectionId: "cx-ms"
    });
  });

  it("ignores a disabled secondary calendar account", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("google-calendar", "cx-james"),
      fakeRow("google-calendar", "cx-liz", { is_active: false })
    ]);
    const res = await resolveCalendarConnection(businessId);
    expect(res).toMatchObject({ connectionId: "cx-james" });
    expect(res?.needsReauth).toBeUndefined();
  });

  it("direct Calendly loses to native calendars but beats the broad fallbacks", async () => {
    vi.mocked(getActiveCalendlyConnectionId).mockResolvedValue("calendly-row-1");
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([fakeRow("google-calendar")]);
    const native = await resolveCalendarConnection(businessId);
    expect(native?.providerConfigKey).toBe("google-calendar");

    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([fakeRow("google")]);
    const direct = await resolveCalendarConnection(businessId);
    expect(direct?.providerConfigKey).toBe(CALENDLY_DIRECT_KEY);
    expect(direct?.provider).toBe("calendly");
  });
});

describe("listCalendlyCalendarConnections", () => {
  it("maps every ACTIVE row to a resolved direct-Calendly conn, oldest first", async () => {
    const { listCalendlyCalendarConnections } = await import("@/lib/voice-tools/connections");
    vi.mocked(listActiveCalendlyConnections).mockResolvedValue([
      { id: "cx-james" },
      { id: "cx-liz" }
    ] as never);
    expect(await listCalendlyCalendarConnections("biz-1")).toEqual([
      { provider: "calendly", providerConfigKey: "calendly-direct", connectionId: "cx-james" },
      { provider: "calendly", providerConfigKey: "calendly-direct", connectionId: "cx-liz" }
    ]);
    expect(listActiveCalendlyConnections).toHaveBeenCalledWith("biz-1");
  });
});

describe("isWorkspaceCalendarProvider", () => {
  it("is true only for google/microsoft", () => {
    expect(isWorkspaceCalendarProvider("google")).toBe(true);
    expect(isWorkspaceCalendarProvider("microsoft")).toBe(true);
    expect(isWorkspaceCalendarProvider("calendly")).toBe(false);
    expect(isWorkspaceCalendarProvider("vagaro")).toBe(false);
    expect(isWorkspaceCalendarProvider("caldav")).toBe(false);
  });
});

describe("isEmailProviderConfigKey / providerFromKey", () => {
  it("recognizes exactly the sendable mailbox keys", () => {
    expect(isEmailProviderConfigKey("google-mail")).toBe(true);
    expect(isEmailProviderConfigKey("gmail")).toBe(true);
    expect(isEmailProviderConfigKey("google")).toBe(true);
    expect(isEmailProviderConfigKey("outlook")).toBe(true);
    expect(isEmailProviderConfigKey("google-calendar")).toBe(false);
    expect(isEmailProviderConfigKey("slack")).toBe(false);
  });
  it("maps keys to providers", () => {
    expect(providerFromKey("google-mail")).toBe("google");
    expect(providerFromKey("gmail")).toBe("google");
    expect(providerFromKey("google")).toBe("google");
    expect(providerFromKey("outlook")).toBe("microsoft");
  });
});

describe("resolveSharedCalendarHost", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getActiveVagaroConnectionId).mockResolvedValue(null);
    vi.mocked(getActiveCalendlyConnectionId).mockResolvedValue(null);
    vi.mocked(getActiveCaldavConnectionId).mockResolvedValue(null);
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([]);
  });

  it("resolves a Google host for a business whose BOOK lives on Vagaro", async () => {
    // The headline fix. resolveCalendarConnection answers "who takes the
    // booking?" and Vagaro wins that, which used to mean the team calendar
    // silently did not exist for this business at all, even though their
    // Google Workspace was right there.
    vi.mocked(getActiveVagaroConnectionId).mockResolvedValue("vagaro-row-1");
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([fakeRow("google-calendar")]);

    expect(await resolveCalendarConnection(businessId)).toMatchObject({ provider: "vagaro" });
    expect(await resolveSharedCalendarHost(businessId)).toEqual({
      provider: "google",
      providerConfigKey: "google-calendar",
      connectionId: "cx-google-calendar"
    });
  });

  it("prefers a dedicated calendar connection over the broad all-in-one one", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("google"),
      fakeRow("outlook-calendar")
    ]);
    expect(await resolveSharedCalendarHost(businessId)).toMatchObject({
      provider: "microsoft",
      providerConfigKey: "outlook-calendar"
    });
  });

  it("falls back to the broad workspace connections", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([fakeRow("outlook")]);
    expect(await resolveSharedCalendarHost(businessId)).toMatchObject({
      provider: "microsoft",
      providerConfigKey: "outlook"
    });
  });

  it("is null when the business has no Google or Microsoft account", async () => {
    // Honest answer, not a bug: Vagaro, Acuity and Calendly expose no
    // calendar-create API, and CalDAV's MKCALENDAR is not dependable.
    vi.mocked(getActiveCalendlyConnectionId).mockResolvedValue("calendly-row-1");
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([]);
    expect(await resolveSharedCalendarHost(businessId)).toBeNull();
  });

  it("never consults the dedicated booking providers at all", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([fakeRow("google-calendar")]);
    await resolveSharedCalendarHost(businessId);
    expect(getActiveVagaroConnectionId).not.toHaveBeenCalled();
    expect(getActiveCalendlyConnectionId).not.toHaveBeenCalled();
    expect(getActiveCaldavConnectionId).not.toHaveBeenCalled();
  });
});

/**
 * The capability gate.
 *
 * Both rules exist because a row that CANNOT serve a request was being offered
 * as the answer to it, and worse, offered INSTEAD of a working row the tenant
 * also had. The rule is deliberately one-sided: reject only when the row proves
 * it cannot serve.
 */
describe("canServe gating in email resolution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getActiveVagaroConnectionId).mockResolvedValue(null);
    vi.mocked(getActiveAcuityConnectionId).mockResolvedValue(null);
    vi.mocked(getActiveCalendlyConnectionId).mockResolvedValue(null);
    vi.mocked(getActiveCaldavConnectionId).mockResolvedValue(null);
  });

  it("skips a Google row that granted no Gmail scope and falls through to Outlook", async () => {
    // KYP Ads, exactly: a calendar-only Google grant that precedes `outlook` in
    // EMAIL_PROVIDER_CONFIG_KEYS, shadowing two working Outlook mailboxes so
    // every implicit send resolved to a mailbox answering 403.
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("google", "cx-google", { oauth_scope: "openid https://www.googleapis.com/auth/calendar.events" }),
      fakeRow("outlook", "cx-outlook")
    ]);
    const conn = await resolveEmailConnection(businessId);
    expect(conn).toMatchObject({ provider: "microsoft", providerConfigKey: "outlook" });
  });

  it("keeps a Google row that DID grant Gmail", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("google", "cx-google", { oauth_scope: "openid https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/gmail.modify" }),
      fakeRow("outlook", "cx-outlook")
    ]);
    const conn = await resolveEmailConnection(businessId);
    expect(conn).toMatchObject({ provider: "google", providerConfigKey: "google" });
  });

  it("treats a NULL scope as unknown and keeps the row", async () => {
    // Every Nango row has a null scope. Reading null as "no scopes" would refuse
    // every brokered mailbox on the fleet, which is the opposite of the fix.
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("google", "cx-google", { oauth_scope: null })
    ]);
    const conn = await resolveEmailConnection(businessId);
    expect(conn).toMatchObject({ providerConfigKey: "google" });
  });

  it("treats an EMPTY scope as unknown too, rather than as proof of nothing", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("google", "cx-google", { oauth_scope: "" })
    ]);
    await expect(resolveEmailConnection(businessId)).resolves.toMatchObject({
      providerConfigKey: "google"
    });
  });

  it("skips a needs_reauth row and falls through to a working sibling", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("google", "cx-google", {
        needs_reauth: true,
        oauth_scope: "https://www.googleapis.com/auth/gmail.modify"
      }),
      fakeRow("outlook", "cx-outlook")
    ]);
    const conn = await resolveEmailConnection(businessId);
    expect(conn).toMatchObject({ providerConfigKey: "outlook" });
  });

  it("returns null when the only mailbox is unusable", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("google", "cx-google", { oauth_scope: "openid https://www.googleapis.com/auth/calendar.events" })
    ]);
    await expect(resolveEmailConnection(businessId)).resolves.toBeNull();
  });

  it("accepts either half of the Microsoft mail pair", async () => {
    for (const scope of ["Mail.Send", "Mail.ReadWrite"]) {
      vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
        fakeRow("outlook", "cx-outlook", { oauth_scope: `User.Read ${scope}` })
      ]);
      await expect(resolveEmailConnection(businessId), scope).resolves.toMatchObject({
        providerConfigKey: "outlook"
      });
    }
  });

  it("skips a Microsoft row with calendar scopes only", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("outlook", "cx-outlook", { oauth_scope: "User.Read Calendars.ReadWrite" })
    ]);
    await expect(resolveEmailConnection(businessId)).resolves.toBeNull();
  });

  it("does NOT gate calendar resolution on mail scopes", async () => {
    // A calendar-only grant is a perfectly good calendar. Gating both on mail
    // would have broken exactly the tenant this change is meant to help.
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("google-calendar", "cx-gcal", { oauth_scope: "openid https://www.googleapis.com/auth/calendar.events" })
    ]);
    await expect(resolveCalendarConnection(businessId)).resolves.toMatchObject({
      providerConfigKey: "google-calendar"
    });
  });

  it("still skips a soft-disabled row for CALENDAR resolution", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("google-calendar", "cx-gcal", { is_active: false })
    ]);
    await expect(resolveCalendarConnection(businessId)).resolves.toBeNull();
  });
});

describe("listMailCapableConnections", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps mail-capable rows in preferred-key order and drops the rest", async () => {
    vi.mocked(listWorkspaceOAuthConnections).mockResolvedValue([
      fakeRow("outlook", "cx-out"),
      fakeRow("google", "cx-cal", { oauth_scope: "https://www.googleapis.com/auth/calendar.events" }),
      fakeRow("google-mail", "cx-off", { is_active: false }),
      fakeRow("google", "cx-mail", { oauth_scope: "https://www.googleapis.com/auth/gmail.modify" }),
      fakeRow("gmail", "cx-gmail", { oauth_scope: "https://www.googleapis.com/auth/gmail.modify" }),
      fakeRow("google-mail", "cx-nango", { transport: "nango", is_active: true })
    ]);
    const rows = await listMailCapableConnections(businessId);
    expect(rows.map((row) => row.connection_id)).toEqual(["cx-gmail", "cx-mail", "cx-out"]);
  });
});
