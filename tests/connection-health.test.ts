/**
 * Connection health rules: status classification, quiet 503 backoff,
 * reconnect-notice dedupe, and the one-click reconnect link.
 */
import { describe, expect, it } from "vitest";
import {
  classifyProviderSignal,
  reconnectNoticeLinks,
  healthStatusesFor,
  isTransientProviderMessage,
  isTransientProviderStatus,
  missingGoogleWorkspaceScopes,
  oneClickReconnectPath,
  oneClickReconnectUrl,
  overlayIntegrationStatus,
  pausedReauthNoticesSuppressed,
  providerDisplayName,
  providerIntegrationsPath,
  shouldSkipForBackoff,
  transientStatusFromMessage,
  transitionHealth,
  type HealthMemory
} from "@/lib/connections/health";
import { GOOGLE_VERIFIED_SCOPES } from "@/lib/google/workspace-scopes";
import { siteUrl } from "@/lib/marketing/site-url";

const T0 = Date.parse("2026-12-16T12:00:00.000Z");
const DAY = 24 * 60 * 60_000;
const SIX_H = 6 * 60 * 60_000;

function memory(over: Partial<HealthMemory> = {}): HealthMemory {
  return {
    status: "healthy",
    failCount: 0,
    backoffUntil: null,
    degradedSince: null,
    lastNoticeAt: null,
    lastOutageNoticeAt: null,
    httpStatus: null,
    detail: null,
    ...over
  };
}

describe("classifyProviderSignal", () => {
  it("treats a missing scope as its own state, ahead of a 401", () => {
    expect(classifyProviderSignal({ body: "invalid_scope" })).toBe("missing_scope");
    expect(
      classifyProviderSignal({ httpStatus: 403, body: "Insufficient authentication scopes" })
    ).toBe("missing_scope");
    expect(classifyProviderSignal({ body: "missing required scope meeting:read" })).toBe(
      "missing_scope"
    );
    expect(
      classifyProviderSignal({
        httpStatus: 403,
        body: "Invalid access token, does not contain scopes:[meeting:read]"
      })
    ).toBe("missing_scope");
    expect(classifyProviderSignal({ httpStatus: 400, body: "code 4711" })).toBe("missing_scope");
    expect(
      classifyProviderSignal({ httpStatus: 401, errorCode: "upstream_timeout", body: "invalid_scope" })
    ).toBe("missing_scope");
  });

  it("treats invalid_grant and 401 as needs_reauth, and a revoked 403 the same way", () => {
    expect(classifyProviderSignal({ errorCode: "invalid_grant", httpStatus: 400 })).toBe(
      "needs_reauth"
    );
    expect(classifyProviderSignal({ httpStatus: 401, errorCode: "upstream_timeout" })).toBe(
      "needs_reauth"
    );
    expect(classifyProviderSignal({ httpStatus: 403, body: "The token was revoked" })).toBe(
      "needs_reauth"
    );
    expect(classifyProviderSignal({ httpStatus: 403, body: "token is invalid" })).toBe(
      "needs_reauth"
    );
    expect(classifyProviderSignal({ httpStatus: 403, body: "invalid access token" })).toBe(
      "needs_reauth"
    );
  });

  it("treats timeouts, 429, and 5xx as degraded, and leaves other codes alone", () => {
    expect(classifyProviderSignal({ errorCode: "upstream_timeout" })).toBe("degraded");
    expect(classifyProviderSignal({ errorCode: "upstream_unreachable" })).toBe("degraded");
    for (const status of [429, 502, 503, 504, 500]) {
      expect(classifyProviderSignal({ httpStatus: status })).toBe("degraded");
    }
    expect(
      classifyProviderSignal({ httpStatus: 403, body: "The request could not be authorized" })
    ).toBe("degraded");
    expect(classifyProviderSignal({ httpStatus: 400, body: "bad request" })).toBe("other");
    expect(classifyProviderSignal({})).toBe("other");
    expect(classifyProviderSignal({ httpStatus: 404 })).toBe("other");
  });
});

describe("transient helpers", () => {
  it("recognizes the quiet status codes and the transport phrases", () => {
    expect(isTransientProviderStatus(503)).toBe(true); // pragma: allowlist secret
    expect(isTransientProviderStatus(500)).toBe(false);
    expect(isTransientProviderStatus(null)).toBe(false);
    expect(isTransientProviderStatus(undefined)).toBe(false);
    expect(transientStatusFromMessage("Calendly API failed (503)")).toBe(503);
    expect(transientStatusFromMessage("no status here")).toBeNull();
    expect(isTransientProviderMessage("Calendly API failed (503)")).toBe(true); // pragma: allowlist secret
    expect(isTransientProviderMessage("upstream_timeout while calling Zoom")).toBe(true); // pragma: allowlist secret
    expect(isTransientProviderMessage("upstream_unreachable")).toBe(true); // pragma: allowlist secret
    expect(isTransientProviderMessage("Provider request timed out")).toBe(true); // pragma: allowlist secret
    expect(isTransientProviderMessage("Provider unreachable")).toBe(true); // pragma: allowlist secret
    expect(isTransientProviderMessage("Calendly API timed out")).toBe(false);
  });
});

describe("backoff", () => {
  it("skips only while backoff_until is still in the future", () => {
    expect(shouldSkipForBackoff(null, T0)).toBe(false);
    expect(shouldSkipForBackoff(undefined, T0)).toBe(false);
    expect(shouldSkipForBackoff("not-a-date", T0)).toBe(false);
    expect(shouldSkipForBackoff(new Date(T0).toISOString(), T0)).toBe(false);
    expect(shouldSkipForBackoff(new Date(T0 - 1).toISOString(), T0)).toBe(false);
    expect(shouldSkipForBackoff(new Date(T0 + 1).toISOString(), T0)).toBe(true); // pragma: allowlist secret
  });

  it("doubles the quiet window and then holds at an hour", () => {
    const first = transitionHealth({ previous: null, status: "degraded", nowMs: T0, httpStatus: 503 });
    expect(Date.parse(first.memory.backoffUntil!) - T0).toBe(2 * 60_000);
    expect(first.announceDegraded).toBe(true); // pragma: allowlist secret
    expect(first.outageNotice).toEqual({ emit: false, reason: "suppressed" });

    const second = transitionHealth({
      previous: first.memory,
      status: "degraded",
      nowMs: T0 + 1000
    });
    expect(second.memory.failCount).toBe(2);
    expect(Date.parse(second.memory.backoffUntil!) - (T0 + 1000)).toBe(4 * 60_000);
    expect(second.announceDegraded).toBe(false);
    expect(second.memory.degradedSince).toBe(first.memory.degradedSince);

    const capped = transitionHealth({
      previous: memory({ status: "degraded", failCount: 5, degradedSince: new Date(T0).toISOString() }),
      status: "degraded",
      nowMs: T0
    });
    expect(Date.parse(capped.memory.backoffUntil!) - T0).toBe(60 * 60_000);

    const overflow = transitionHealth({
      previous: memory({ status: "degraded", failCount: 40, degradedSince: new Date(T0).toISOString() }),
      status: "degraded",
      nowMs: T0
    });
    expect(Date.parse(overflow.memory.backoffUntil!) - T0).toBe(60 * 60_000);
  });
});

describe("reconnect notices", () => {
  it("emits once, suppresses inside the day, and reminds after it", () => {
    const first = transitionHealth({ previous: null, status: "needs_reauth", nowMs: T0 });
    expect(first.reauthNotice).toEqual({ emit: true, reason: "first" }); // pragma: allowlist secret
    expect(first.memory.lastNoticeAt).toBe(new Date(T0).toISOString());

    const again = transitionHealth({ previous: first.memory, status: "needs_reauth", nowMs: T0 + DAY - 1 });
    expect(again.reauthNotice).toEqual({ emit: false, reason: "suppressed" });
    expect(again.memory.lastNoticeAt).toBe(first.memory.lastNoticeAt);

    const reminder = transitionHealth({
      previous: first.memory,
      status: "needs_reauth",
      nowMs: T0 + DAY
    });
    expect(reminder.reauthNotice).toEqual({ emit: true, reason: "reminder" }); // pragma: allowlist secret

    const badStamp = transitionHealth({
      previous: memory({ status: "missing_scope", lastNoticeAt: "nope" }),
      status: "missing_scope",
      nowMs: T0
    });
    expect(badStamp.reauthNotice).toEqual({ emit: true, reason: "first" }); // pragma: allowlist secret

    const sameWithoutStamp = transitionHealth({
      previous: memory({ status: "needs_reauth", lastNoticeAt: null }),
      status: "needs_reauth",
      nowMs: T0
    });
    expect(sameWithoutStamp.reauthNotice.reason).toBe("first");

    const switched = transitionHealth({
      previous: first.memory,
      status: "missing_scope",
      nowMs: T0 + 1000,
      detail: "gmail.modify"
    });
    expect(switched.reauthNotice.reason).toBe("first");
    expect(switched.memory.detail).toBe("gmail.modify");
  });

  it("suppresses a paused-sweep warning only when every connection was already told", () => {
    expect(pausedReauthNoticesSuppressed([], T0)).toBe(false);
    expect(pausedReauthNoticesSuppressed([null], T0)).toBe(false);
    expect(pausedReauthNoticesSuppressed(["nope"], T0)).toBe(false);
    const recent = new Date(T0 - 60_000).toISOString();
    expect(pausedReauthNoticesSuppressed([recent, recent], T0)).toBe(true); // pragma: allowlist secret
    const old = new Date(T0 - DAY - 1).toISOString();
    expect(pausedReauthNoticesSuppressed([recent, old], T0)).toBe(false);
  });
});

describe("outage notices", () => {
  it("stays quiet for six hours, then tells the owner once a day", () => {
    const since = new Date(T0 - SIX_H).toISOString();
    const corrupt = transitionHealth({
      previous: memory({ status: "degraded", failCount: 1, degradedSince: "nope" }),
      status: "degraded",
      nowMs: T0
    });
    expect(corrupt.outageNotice).toEqual({ emit: false, reason: "not_actionable" });

    const due = transitionHealth({
      previous: memory({ status: "degraded", failCount: 3, degradedSince: since }),
      status: "degraded",
      nowMs: T0
    });
    expect(due.outageNotice).toEqual({ emit: true, reason: "first" }); // pragma: allowlist secret
    expect(due.memory.lastOutageNoticeAt).toBe(new Date(T0).toISOString());

    const quiet = transitionHealth({
      previous: due.memory,
      status: "degraded",
      nowMs: T0 + 1000
    });
    expect(quiet.outageNotice).toEqual({ emit: false, reason: "suppressed" });

    const badLast = transitionHealth({
      previous: memory({
        status: "degraded",
        failCount: 3,
        degradedSince: since,
        lastOutageNoticeAt: "nope"
      }),
      status: "degraded",
      nowMs: T0
    });
    expect(badLast.outageNotice).toEqual({ emit: true, reason: "first" }); // pragma: allowlist secret

    const reminded = transitionHealth({
      previous: memory({
        status: "degraded",
        failCount: 3,
        degradedSince: since,
        lastOutageNoticeAt: new Date(T0 - DAY).toISOString()
      }),
      status: "degraded",
      nowMs: T0
    });
    expect(reminded.outageNotice).toEqual({ emit: true, reason: "reminder" }); // pragma: allowlist secret
  });

  it("starts a fresh degraded streak when degraded_since was never stored", () => {
    const next = transitionHealth({
      previous: memory({ status: "degraded", failCount: 2, degradedSince: null }),
      status: "degraded",
      nowMs: T0,
      httpStatus: 503,
      detail: "503"
    });
    expect(next.memory.degradedSince).toBe(new Date(T0).toISOString());
    expect(next.memory.httpStatus).toBe(503);
    expect(next.memory.detail).toBe("503");
    expect(next.announceDegraded).toBe(false);
  });
});

describe("healthy reset", () => {
  it("clears backoff and notice stamps", () => {
    const next = transitionHealth({
      previous: memory({
        status: "degraded",
        failCount: 4,
        backoffUntil: new Date(T0).toISOString(),
        lastNoticeAt: new Date(T0).toISOString()
      }),
      status: "healthy",
      nowMs: T0
    });
    expect(next.memory).toEqual(memory());
    expect(next.announceDegraded).toBe(false);
    expect(next.reauthNotice.reason).toBe("not_actionable");
    expect(next.outageNotice.reason).toBe("not_actionable");
  });
});

describe("one-click reconnect links", () => {
  const businessId = "11111111-1111-4111-8111-111111111111";
  const connectionId = "22222222-2222-4222-8222-222222222222";

  it("sends Zoom and Google straight into OAuth and Calendly to the paste form", () => {
    expect(oneClickReconnectPath({ provider: "zoom", businessId, connectionId })).toBe(
      `/api/integrations/zoom/connect?businessId=${businessId}`
    );
    expect(oneClickReconnectPath({ provider: "google", businessId, connectionId })).toBe(
      `/api/integrations/google/connect?businessId=${businessId}`
    );
    const calendly = oneClickReconnectPath({
      provider: "calendly",
      businessId,
      connectionId: "id with space"
    });
    expect(calendly).toBe("/dashboard/integrations/calendly?reconnect=id%20with%20space");
    expect(
      oneClickReconnectUrl({ provider: "zoom", businessId: "a/b", connectionId })
    ).toBe(siteUrl(oneClickReconnectPath({ provider: "zoom", businessId: "a/b", connectionId })));
    expect(oneClickReconnectPath({ provider: "zoom", businessId: "a/b", connectionId })).toContain(
      "a%2Fb"
    );
    const slack = reconnectNoticeLinks({
      slug: "slack",
      businessId,
      connectionId: "id with space"
    });
    expect(slack.path).toBe("/dashboard/integrations/slack?reconnect=id%20with%20space");
    expect(slack.url).toBe(slack.path);
    const zoom = reconnectNoticeLinks({ slug: "zoom", businessId, connectionId });
    expect(zoom.path).toContain("/api/integrations/zoom/connect");
    expect(zoom.url).toContain(zoom.path);
    expect(reconnectNoticeLinks({ slug: "google", businessId, connectionId }).path).toContain(
      "/api/integrations/google/connect"
    );
  });

  it("names the provider and the integrations page", () => {
    expect(providerDisplayName("zoom")).toBe("Zoom");
    expect(providerDisplayName("calendly")).toBe("Calendly");
    expect(providerDisplayName("google")).toBe("Google");
    expect(providerIntegrationsPath("google")).toBe("/dashboard/integrations/google");
  });
});

describe("Google scope gaps", () => {
  it("ignores a blank scope string and lists verified scopes that were unticked", () => {
    expect(missingGoogleWorkspaceScopes(null)).toEqual([]);
    expect(missingGoogleWorkspaceScopes("  ")).toEqual([]);
    expect(missingGoogleWorkspaceScopes(GOOGLE_VERIFIED_SCOPES.join(" "))).toEqual([]);
    expect(missingGoogleWorkspaceScopes(GOOGLE_VERIFIED_SCOPES[0])).toEqual([
      GOOGLE_VERIFIED_SCOPES[1]
    ]);
  });
});

describe("dashboard status", () => {
  const connected = { state: "connected" as const, label: "Connected" };

  it("overlays the worst health onto a connected tile and leaves a dead grant alone", () => {
    expect(healthStatusesFor(null, "zoom", ["z"])).toEqual([]);
    expect(healthStatusesFor([], "zoom", [])).toEqual([]);
    expect(
      healthStatusesFor(
        [
          { provider: "zoom", connection_id: "z", status: "degraded" },
          { provider: "google", connection_id: "z", status: "needs_reauth" },
          { provider: "zoom", connection_id: "other", status: "missing_scope" }
        ],
        "zoom",
        ["z"]
      )
    ).toEqual(["degraded"]);

    expect(overlayIntegrationStatus({ state: "disconnected", label: "Not connected" }, ["degraded"])).toEqual({
      state: "disconnected",
      label: "Not connected"
    });
    expect(overlayIntegrationStatus(connected, [])).toBe(connected);
    expect(overlayIntegrationStatus(connected, ["healthy"])).toBe(connected);
    expect(overlayIntegrationStatus(connected, ["healthy", "degraded"])).toEqual({
      state: "attention",
      label: "Provider outage"
    });
    expect(overlayIntegrationStatus(connected, ["missing_scope"])).toEqual({
      state: "attention",
      label: "Missing permission"
    });
    expect(overlayIntegrationStatus(connected, ["needs_reauth"])).toEqual({
      state: "attention",
      label: "Needs reconnect"
    });
    expect(overlayIntegrationStatus(connected, ["needs_reauth", "degraded"]).label).toBe(
      "Needs reconnect"
    );
    const already = { state: "attention" as const, label: "Needs reconnect" };
    expect(overlayIntegrationStatus(already, ["degraded"])).toBe(already);
    const same = { state: "attention" as const, label: "Provider outage" };
    expect(overlayIntegrationStatus(same, ["degraded"])).toBe(same);
    expect(overlayIntegrationStatus({ state: "connected", label: "2 connected" }, ["degraded"])).toEqual({
      state: "attention",
      label: "Provider outage"
    });
  });
});
