/**
 * Tests for the direct Meta Graph API client (src/lib/meta/client.ts):
 * OAuth state signing, login URL, token exchanges, page listing/subscribe,
 * lead fetch + field flattening, and webhook signature verification.
 */
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import {
  MetaApiError,
  META_GRAPH_BASE_URL,
  META_PAGE_SUBSCRIBED_FIELDS,
  META_STATE_TTL_MS,
  MESSENGER_MAX_TEXT_LENGTH,
  WHATSAPP_MAX_TEXT_LENGTH,
  exchangeEmbeddedSignupCode,
  fetchWhatsAppTemplateStatuses,
  graphPathId,
  registerWhatsAppTemplates,
  WHATSAPP_STOCK_TEMPLATES,
  WHATSAPP_TEMPLATE_LANGUAGE_ES,
  sendWhatsAppMessage,
  sendWhatsAppTemplate,
  subscribeWabaToApp,
  unsubscribeWabaFromApp,
  buildMetaLoginUrl,
  createInstagramMediaContainer,
  createMetaOAuthState,
  exchangeCodeForToken,
  exchangeForLongLivedToken,
  fetchLead,
  flattenLeadFields,
  deriveWhatsAppRegistrationPin,
  getInstagramContainerStatus,
  getInstagramMediaPermalink,
  getInstagramMediaState,
  getTokenUserId,
  getUserProfile,
  replyToFacebookComment,
  graphRead,
  replyToInstagramComment,
  sendInstagramPrivateReply,
  INSTAGRAM_COMMENT_MAX_LENGTH,
  getLinkedInstagramAccount,
  getMessengerProfile,
  registerWhatsAppPhoneNumber,
  getMetaAppId,
  getMetaAppSecret,
  getUserName,
  listManagedPages,
  metaCallbackUrl,
  pageTokenGrantsPermission,
  publishFacebookPagePhoto,
  publishInstagramMedia,
  sendMessengerMessage,
  subscribePageToLeadgen,
  unsubscribePage,
  verifyMetaOAuthState,
  verifyMetaWebhookSignature
} from "@/lib/meta/client";

const APP_ID = "1554839372962421";
const APP_SECRET = "test-app-secret";

const fetchMock = vi.fn();

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body)
  } as never;
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  process.env.META_APP_ID = APP_ID;
  process.env.META_APP_SECRET = APP_SECRET;
  delete process.env.NEXT_PUBLIC_APP_URL;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("app credentials", () => {
  it("reads the configured id/secret and throws when unset", () => {
    expect(getMetaAppId()).toBe(APP_ID);
    expect(getMetaAppSecret()).toBe(APP_SECRET);
    delete process.env.META_APP_ID;
    delete process.env.META_APP_SECRET;
    expect(() => getMetaAppId()).toThrow(/META_APP_ID/);
    expect(() => getMetaAppSecret()).toThrow(/META_APP_SECRET/);
  });
});

describe("OAuth state", () => {
  const BIZ = "11111111-1111-4111-8111-111111111111";

  function signState(encoded: string): string {
    return createHmac("sha256", APP_SECRET).update(encoded).digest("base64url");
  }

  it("round-trips a signed businessId", () => {
    const state = createMetaOAuthState(BIZ);
    expect(verifyMetaOAuthState(state)).toEqual({ businessId: BIZ });
  });

  it("round-trips a legacy state with no mode or connectionId", () => {
    const encoded = Buffer.from(
      JSON.stringify({ businessId: BIZ, issuedAt: Date.now() })
    ).toString("base64url");
    const verified = verifyMetaOAuthState(`${encoded}.${signState(encoded)}`);
    expect(verified).toEqual({ businessId: BIZ });
    expect(verified).not.toHaveProperty("mode");
    expect(verified).not.toHaveProperty("connectionId");
  });

  it("round-trips mode add, a connectionId, and both together", () => {
    const conn = "aaaaaaaa-1111-4111-8111-111111111111";
    expect(verifyMetaOAuthState(createMetaOAuthState(BIZ, { mode: "add" }))).toEqual({
      businessId: BIZ,
      mode: "add"
    });
    expect(
      verifyMetaOAuthState(createMetaOAuthState(BIZ, { connectionId: conn }))
    ).toEqual({ businessId: BIZ, connectionId: conn });
    expect(
      verifyMetaOAuthState(createMetaOAuthState(BIZ, { mode: "add", connectionId: conn }))
    ).toEqual({ businessId: BIZ, mode: "add", connectionId: conn });
  });

  it("rejects a mode that is not add and an empty connectionId", () => {
    const bogusMode = Buffer.from(
      JSON.stringify({ businessId: BIZ, issuedAt: Date.now(), mode: "bogus" })
    ).toString("base64url");
    expect(verifyMetaOAuthState(`${bogusMode}.${signState(bogusMode)}`)).toBeNull();

    const emptyConn = Buffer.from(
      JSON.stringify({ businessId: BIZ, issuedAt: Date.now(), connectionId: "" })
    ).toString("base64url");
    expect(verifyMetaOAuthState(`${emptyConn}.${signState(emptyConn)}`)).toBeNull();

    const numericConn = Buffer.from(
      JSON.stringify({ businessId: BIZ, issuedAt: Date.now(), connectionId: 42 })
    ).toString("base64url");
    expect(verifyMetaOAuthState(`${numericConn}.${signState(numericConn)}`)).toBeNull();
  });

  it("rejects malformed, empty-piece, and tampered states", () => {
    expect(verifyMetaOAuthState("nodots")).toBeNull();
    expect(verifyMetaOAuthState("a.b.c")).toBeNull();
    expect(verifyMetaOAuthState(".sig")).toBeNull();
    expect(verifyMetaOAuthState("payload.")).toBeNull();

    const state = createMetaOAuthState(BIZ);
    const [encoded] = state.split(".");
    // Same-length forged signature exercises the timingSafeEqual branch.
    const forged = signState(`${encoded}x`);
    expect(verifyMetaOAuthState(`${encoded}.${forged}`)).toBeNull();
    // Different-length signature exercises the length guard.
    expect(verifyMetaOAuthState(`${encoded}.short`)).toBeNull();
  });

  it("rejects a validly signed but non-JSON payload", () => {
    const encoded = Buffer.from("not json").toString("base64url");
    expect(verifyMetaOAuthState(`${encoded}.${signState(encoded)}`)).toBeNull();
  });

  it("rejects a payload missing businessId or issuedAt", () => {
    const noBiz = Buffer.from(JSON.stringify({ issuedAt: Date.now() })).toString(
      "base64url"
    );
    expect(verifyMetaOAuthState(`${noBiz}.${signState(noBiz)}`)).toBeNull();

    const emptyBiz = Buffer.from(
      JSON.stringify({ businessId: "", issuedAt: Date.now() })
    ).toString("base64url");
    expect(verifyMetaOAuthState(`${emptyBiz}.${signState(emptyBiz)}`)).toBeNull();

    const noIssued = Buffer.from(JSON.stringify({ businessId: BIZ })).toString(
      "base64url"
    );
    expect(verifyMetaOAuthState(`${noIssued}.${signState(noIssued)}`)).toBeNull();
  });

  it("rejects an expired state", () => {
    const stale = Buffer.from(
      JSON.stringify({ businessId: BIZ, issuedAt: Date.now() - META_STATE_TTL_MS - 1 })
    ).toString("base64url");
    expect(verifyMetaOAuthState(`${stale}.${signState(stale)}`)).toBeNull();
  });
});

describe("metaCallbackUrl", () => {
  it("prefers NEXT_PUBLIC_APP_URL (trailing slash stripped) over the request origin", () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://www.newcoworker.com/";
    expect(metaCallbackUrl("http://localhost:3000")).toBe(
      "https://www.newcoworker.com/api/integrations/meta/callback"
    );
    delete process.env.NEXT_PUBLIC_APP_URL;
    expect(metaCallbackUrl("http://localhost:3000")).toBe(
      "http://localhost:3000/api/integrations/meta/callback"
    );
  });
});

describe("buildMetaLoginUrl", () => {
  it("targets the Facebook dialog with client id, redirect, state, and scopes", () => {
    const url = new URL(
      buildMetaLoginUrl({ redirectUri: "https://x.test/cb", state: "signed-state" })
    );
    expect(url.origin + url.pathname).toBe("https://www.facebook.com/v25.0/dialog/oauth");
    expect(url.searchParams.get("client_id")).toBe(APP_ID);
    expect(url.searchParams.get("redirect_uri")).toBe("https://x.test/cb");
    expect(url.searchParams.get("state")).toBe("signed-state");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toContain("leads_retrieval");
    // The IG comment webhook turns comments into `instagram_comment` AiFlow
    // triggers (src/lib/meta/webhook.ts); without the scope in the dialog
    // the permission can never be granted, so the feature would be dead.
    expect(url.searchParams.get("scope")).toContain("instagram_manage_comments");
    expect(url.searchParams.get("scope")).toContain("pages_manage_posts");
    expect(url.searchParams.get("scope")).toContain("pages_manage_engagement");
  });
});

describe("token exchanges", () => {
  it("exchanges a code for a token with the registered redirect uri", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { access_token: "short-tok" }));
    expect(await exchangeCodeForToken("the-code", "https://x.test/cb")).toBe("short-tok");
    const [url] = fetchMock.mock.calls[0] as [string];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/v25.0/oauth/access_token");
    expect(parsed.searchParams.get("code")).toBe("the-code");
    expect(parsed.searchParams.get("client_secret")).toBe(APP_SECRET);
    expect(parsed.searchParams.get("redirect_uri")).toBe("https://x.test/cb");
  });

  it("exchanges a short-lived token for a long-lived one", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { access_token: "long-tok" }));
    expect(await exchangeForLongLivedToken("short-tok")).toBe("long-tok");
    const [url] = fetchMock.mock.calls[0] as [string];
    const parsed = new URL(url);
    expect(parsed.searchParams.get("grant_type")).toBe("fb_exchange_token");
    expect(parsed.searchParams.get("fb_exchange_token")).toBe("short-tok");
  });

  it("throws request_failed when no access token comes back", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    await expect(exchangeCodeForToken("c", "https://x.test/cb")).rejects.toThrow(
      /no access token/
    );
  });

  it("throws request_failed when the body is not JSON", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error("bad json");
      },
      text: async () => ""
    } as never);
    await expect(exchangeForLongLivedToken("s")).rejects.toThrow(/no access token/);
  });
});

describe("graph transport errors", () => {
  it("maps non-2xx to request_failed with the status, tolerating a failed body read", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({}),
      text: async () => {
        throw new Error("unreadable");
      }
    } as never);
    const err = await getUserName("tok").catch((e) => e as MetaApiError);
    expect(err).toBeInstanceOf(MetaApiError);
    expect((err as MetaApiError).code).toBe("request_failed");
    expect((err as MetaApiError).status).toBe(500);
  });

  it("maps an abort to upstream_timeout and other network errors to upstream_unreachable", async () => {
    const abort = new Error("aborted");
    abort.name = "AbortError";
    fetchMock.mockRejectedValueOnce(abort);
    await expect(getUserName("tok")).rejects.toMatchObject({ code: "upstream_timeout" });

    fetchMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    await expect(getUserName("tok")).rejects.toMatchObject({
      code: "upstream_unreachable"
    });
  });

  it("carries Meta's own error code and subcode through to the caller", async () => {
    // The HTTP status is 400 for a deleted object AND for an expired token,
    // so callers can only tell them apart by Meta's numeric code.
    fetchMock.mockResolvedValueOnce(
      jsonResponse(400, {
        error: { message: "Unsupported get request.", code: 100, error_subcode: 33 }
      })
    );
    const err = await getUserName("tok").catch((e) => e as MetaApiError);
    expect((err as MetaApiError).metaCode).toBe(100);
    expect((err as MetaApiError).metaSubcode).toBe(33);
  });

  it("leaves the codes undefined on a non-JSON error body", async () => {
    // An HTML error page or an empty body is not a verdict about anything.
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 502,
      json: async () => ({}),
      text: async () => "<html>bad gateway</html>"
    } as never);
    const err = await getUserName("tok").catch((e) => e as MetaApiError);
    expect((err as MetaApiError).metaCode).toBeUndefined();
    expect((err as MetaApiError).metaSubcode).toBeUndefined();
  });

  it("aborts a hung request after the timeout budget", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          (init.signal as AbortSignal).addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        })
    );
    const pending = getUserName("tok");
    const assertion = expect(pending).rejects.toMatchObject({ code: "upstream_timeout" });
    await vi.advanceTimersByTimeAsync(16_000);
    await assertion;
  });
});

describe("getUserName", () => {
  it("returns the name, or null when absent/empty", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { name: "Brian Lane" }));
    expect(await getUserName("tok")).toBe("Brian Lane");
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url.startsWith(`${META_GRAPH_BASE_URL}/me?`)).toBe(true);

    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    expect(await getUserName("tok")).toBeNull();

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { name: "" }));
    expect(await getUserName("tok")).toBeNull();
  });
});

describe("listManagedPages", () => {
  it("maps well-formed pages and skips malformed entries", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        data: [
          { id: "1202310049632520", name: "Page One", access_token: "pt1" },
          { id: "p2", access_token: "pt2" },
          { id: "p3", name: "No Token" },
          { name: "No Id", access_token: "x" },
          "garbage"
        ]
      })
    );
    const pages = await listManagedPages("user-tok");
    expect(pages).toEqual([
      { id: "1202310049632520", name: "Page One", accessToken: "pt1" },
      { id: "p2", name: "p2", accessToken: "pt2" }
    ]);
  });

  it("returns [] when data is not an array", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: "nope" }));
    expect(await listManagedPages("user-tok")).toEqual([]);
  });
});

describe("subscribePageToLeadgen", () => {
  it("POSTs the full subscribed field set and requires success:true", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { success: true }));
    await subscribePageToLeadgen("1202310049632520", "page-tok");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("POST");
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/v25.0/1202310049632520/subscribed_apps");
    // Asserted against the CONSTANT, not a literal: a field added to
    // META_PAGE_SUBSCRIBED_FIELDS but not actually sent would otherwise pass
    // here while Meta silently kept delivering the old set.
    expect(parsed.searchParams.get("subscribed_fields")).toBe(
      META_PAGE_SUBSCRIBED_FIELDS.join(",")
    );
    // `feed` is what carries Facebook Page comments; losing it silently kills
    // every facebook_comment flow.
    expect(META_PAGE_SUBSCRIBED_FIELDS).toContain("feed");
    expect(META_PAGE_SUBSCRIBED_FIELDS).toContain("ratings");

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { success: false }));
    await expect(subscribePageToLeadgen("1202310049632520", "page-tok")).rejects.toThrow(
      /not confirmed/
    );
  });
});

describe("Instagram content publishing", () => {
  it("creates a media container and returns its id", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "17841400000000001" }));
    const id = await createInstagramMediaContainer(
      "17841400000000000",
      "page-tok",
      "https://cdn.test/photo.jpg",
      "Spring special!"
    );
    expect(id).toBe("17841400000000001");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("POST");
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/v25.0/17841400000000000/media");
    expect(parsed.searchParams.get("image_url")).toBe("https://cdn.test/photo.jpg");
    expect(parsed.searchParams.get("caption")).toBe("Spring special!");
    expect(parsed.searchParams.get("access_token")).toBe("page-tok");
  });

  it("rejects a container response without an id", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    await expect(
      createInstagramMediaContainer("17841400000000000", "page-tok", "https://x.test/a.jpg", "")
    ).rejects.toThrow(/no id/);
  });

  it("publishes a container and returns the media id", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "17900000000000000" }));
    const id = await publishInstagramMedia("17841400000000000", "page-tok", "17841400000000001");
    expect(id).toBe("17900000000000000");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("POST");
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/v25.0/17841400000000000/media_publish");
    expect(parsed.searchParams.get("creation_id")).toBe("17841400000000001");
  });

  it("rejects a publish response without an id", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "" }));
    await expect(publishInstagramMedia("17841400000000000", "page-tok", "17841400000000002")).rejects.toThrow(/no id/);
  });

  it("reads a container's status_code, tolerating absent values", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { status_code: "PUBLISHED" }));
    expect(await getInstagramContainerStatus("17841400000000002", "page-tok")).toBe("PUBLISHED");
    const [url] = fetchMock.mock.calls[0] as [string];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/v25.0/17841400000000002");
    expect(parsed.searchParams.get("fields")).toBe("status_code");

    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    expect(await getInstagramContainerStatus("17841400000000002", "page-tok")).toBe("");
  });

  it("reads a published media's permalink", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { permalink: "https://www.instagram.com/p/ABC/" })
    );
    expect(await getInstagramMediaPermalink("17900000000000000", "page-tok")).toBe(
      "https://www.instagram.com/p/ABC/"
    );
    const [url] = fetchMock.mock.calls[0] as [string];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/v25.0/17900000000000000");
    expect(parsed.searchParams.get("fields")).toBe("permalink");
  });

  it("permalink lookups return null on absent, malformed, or failing responses", async () => {
    // Absent field.
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    expect(await getInstagramMediaPermalink("17900000000000000", "page-tok")).toBeNull();
    // Not an https URL.
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { permalink: "javascript:alert(1)" }));
    expect(await getInstagramMediaPermalink("17900000000000000", "page-tok")).toBeNull();
    // Graph error, swallowed, never thrown past a successful publish.
    fetchMock.mockResolvedValueOnce(jsonResponse(500, { error: { message: "boom" } }));
    expect(await getInstagramMediaPermalink("17900000000000000", "page-tok")).toBeNull();
  });
});

describe("unsubscribePage", () => {
  it("DELETEs the subscription and swallows failures", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { success: true }));
    await unsubscribePage("1202310049632520", "page-tok");
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("DELETE");

    fetchMock.mockResolvedValueOnce(jsonResponse(500, { error: "boom" }));
    await expect(unsubscribePage("1202310049632520", "page-tok")).resolves.toBeUndefined();
  });
});

describe("sendMessengerMessage", () => {
  it("POSTs the Send API payload and returns the message id", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { message_id: "mid-1" }));
    const result = await sendMessengerMessage("1202310049632520", "page-tok", "1234567890123456", "Hello!");
    expect(result).toEqual({ messageId: "mid-1" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("POST");
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/v25.0/1202310049632520/messages");
    expect(parsed.searchParams.get("recipient")).toBe('{"id":"1234567890123456"}');
    expect(parsed.searchParams.get("messaging_type")).toBe("RESPONSE");
    expect(JSON.parse(parsed.searchParams.get("message") ?? "{}")).toEqual({
      text: "Hello!"
    });
  });

  it("truncates over-limit text and tolerates a missing message id", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    const long = "x".repeat(MESSENGER_MAX_TEXT_LENGTH + 50);
    const result = await sendMessengerMessage("1202310049632520", "page-tok", "1234567890123456", long);
    expect(result).toEqual({ messageId: null });
    const [url] = fetchMock.mock.calls[0] as [string];
    const message = JSON.parse(
      new URL(url).searchParams.get("message") ?? "{}"
    ) as { text: string };
    expect(message.text.length).toBe(MESSENGER_MAX_TEXT_LENGTH);
    expect(message.text.endsWith("…")).toBe(true);
  });
});

describe("getMessengerProfile", () => {
  it("joins messenger first/last names and uses IG name/username fields", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { first_name: "Jane", last_name: "Doe" })
    );
    expect(await getMessengerProfile("tok", "1234567890123456", "messenger")).toEqual({
      name: "Jane Doe"
    });
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(new URL(url).searchParams.get("fields")).toBe("first_name,last_name");

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { username: "janedoe" }));
    expect(await getMessengerProfile("tok", "1234567890123457", "instagram")).toEqual({
      name: "janedoe"
    });
    const [url2] = fetchMock.mock.calls[1] as [string];
    expect(new URL(url2).searchParams.get("fields")).toBe("name,username");
  });

  it("prefers a full name field and swallows lookup failures", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { name: "Jane D", username: "jd" }));
    expect(await getMessengerProfile("tok", "1234567890123457", "instagram")).toEqual({
      name: "Jane D"
    });

    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    expect(await getMessengerProfile("tok", "1234567890123456", "messenger")).toEqual({ name: null });

    fetchMock.mockResolvedValueOnce(jsonResponse(500, { error: "nope" }));
    expect(await getMessengerProfile("tok", "1234567890123456", "messenger")).toEqual({ name: null });
  });
});

describe("getLinkedInstagramAccount", () => {
  it("returns the linked IG account, null username tolerated", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { instagram_business_account: { id: "17841400000000000", username: "biz" } })
    );
    expect(await getLinkedInstagramAccount("tok", "1202310049632520")).toEqual({
      id: "17841400000000000",
      username: "biz"
    });
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(new URL(url).searchParams.get("fields")).toBe(
      "instagram_business_account{id,username}"
    );

    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { instagram_business_account: { id: "ig-2" } })
    );
    expect(await getLinkedInstagramAccount("tok", "1202310049632520")).toEqual({
      id: "ig-2",
      username: null
    });
  });

  it("returns null when no account is linked or the lookup fails", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    expect(await getLinkedInstagramAccount("tok", "1202310049632520")).toBeNull();

    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { instagram_business_account: { username: "no-id" } })
    );
    expect(await getLinkedInstagramAccount("tok", "1202310049632520")).toBeNull();

    fetchMock.mockResolvedValueOnce(jsonResponse(500, { error: "boom" }));
    expect(await getLinkedInstagramAccount("tok", "1202310049632520")).toBeNull();
  });
});

describe("sendWhatsAppMessage", () => {
  it("POSTs the Cloud API JSON body with a bearer token and returns the wamid", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { messages: [{ id: "wamid-1" }] }));
    const result = await sendWhatsAppMessage("1267081729812869", "biz-tok", "15551234567", "Hello!");
    expect(result).toEqual({ messageId: "wamid-1" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(url).pathname).toBe("/v25.0/1267081729812869/messages");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer biz-tok");
    expect(JSON.parse(init.body as string)).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "15551234567",
      type: "text",
      text: { body: "Hello!" }
    });
  });

  it("truncates over-limit text and tolerates a missing message id", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    const long = "x".repeat(WHATSAPP_MAX_TEXT_LENGTH + 50);
    const result = await sendWhatsAppMessage("1267081729812869", "biz-tok", "15551234567", long);
    expect(result).toEqual({ messageId: null });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as { text: { body: string } };
    expect(body.text.body.length).toBe(WHATSAPP_MAX_TEXT_LENGTH);
    expect(body.text.body.endsWith("…")).toBe(true);
  });
});

describe("sendWhatsAppTemplate", () => {
  it("POSTs the template payload with sanitized positional params", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { messages: [{ id: "wamid-t" }] }));
    const result = await sendWhatsAppTemplate("1267081729812869", "biz-tok", "15551234567", {
      name: "nc_owner_alert",
      language: "en_US",
      bodyParams: ["Acme", "line one\nline two  spaced"]
    });
    expect(result).toEqual({ messageId: "wamid-t" });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as {
      type: string;
      template: {
        name: string;
        language: { code: string };
        components: Array<{ parameters: Array<{ text: string }> }>;
      };
    };
    expect(body.type).toBe("template");
    expect(body.template.name).toBe("nc_owner_alert");
    expect(body.template.language.code).toBe("en_US");
    // Newlines/tabs collapse to spaces (Cloud API rejects them in params).
    expect(body.template.components[0].parameters.map((p) => p.text)).toEqual([
      "Acme",
      "line one line two spaced"
    ]);

    // Missing message id tolerated.
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { messages: [] }));
    expect(
      await sendWhatsAppTemplate("1267081729812869", "biz-tok", "1", {
        name: "n",
        language: "en_US",
        bodyParams: []
      })
    ).toEqual({ messageId: null });
  });
});

describe("exchangeEmbeddedSignupCode", () => {
  it("exchanges the code for a business token and rejects empty responses", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { access_token: "biz-tok" }));
    expect(await exchangeEmbeddedSignupCode("code-1")).toBe("biz-tok");
    const [url] = fetchMock.mock.calls[0] as [string];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/v25.0/oauth/access_token");
    expect(parsed.searchParams.get("code")).toBe("code-1");

    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    await expect(exchangeEmbeddedSignupCode("code-2")).rejects.toThrow(/no token/);
  });
});

describe("WABA subscription", () => {
  it("subscribeWabaToApp requires success:true", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { success: true }));
    await subscribeWabaToApp("1267081729812870", "biz-tok");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(url).pathname).toBe("/v25.0/1267081729812870/subscribed_apps");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer biz-tok");

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { success: false }));
    await expect(subscribeWabaToApp("1267081729812870", "biz-tok")).rejects.toThrow(/not confirmed/);
  });

  it("unsubscribeWabaFromApp swallows failures", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { success: true }));
    await unsubscribeWabaFromApp("1267081729812870", "biz-tok");
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("DELETE");

    fetchMock.mockResolvedValueOnce(jsonResponse(500, { error: "boom" }));
    await expect(unsubscribeWabaFromApp("1267081729812870", "biz-tok")).resolves.toBeUndefined();
  });
});

describe("WhatsApp phone registration", () => {
  it("deriveWhatsAppRegistrationPin is a deterministic 6-digit PIN with no leading zero", () => {
    const prev = process.env.INTEGRATIONS_ENCRYPTION_KEY;
    try {
      process.env.INTEGRATIONS_ENCRYPTION_KEY = "unit-test-secret";
      const a = deriveWhatsAppRegistrationPin("1267081729812869");
      const b = deriveWhatsAppRegistrationPin("1267081729812869");
      const other = deriveWhatsAppRegistrationPin("9999999999999999");
      expect(a).toBe(b); // stable across reconnects → idempotent re-register
      expect(a).toMatch(/^[1-9]\d{5}$/);
      expect(other).toMatch(/^[1-9]\d{5}$/);
      expect(a).not.toBe(other);

      // Missing key still yields a valid PIN (the `?? ""` fallback branch).
      delete process.env.INTEGRATIONS_ENCRYPTION_KEY;
      expect(deriveWhatsAppRegistrationPin("1267081729812869")).toMatch(/^[1-9]\d{5}$/);
    } finally {
      if (prev === undefined) delete process.env.INTEGRATIONS_ENCRYPTION_KEY;
      else process.env.INTEGRATIONS_ENCRYPTION_KEY = prev;
    }
  });

  it("registerWhatsAppPhoneNumber POSTs the register payload and requires success:true", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { success: true }));
    await registerWhatsAppPhoneNumber("1267081729812869", "biz-tok", "123456");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("POST");
    expect(new URL(url).pathname).toBe("/v25.0/1267081729812869/register");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer biz-tok");
    expect(JSON.parse(init.body as string)).toEqual({
      messaging_product: "whatsapp",
      pin: "123456"
    });

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { success: false }));
    await expect(registerWhatsAppPhoneNumber("1267081729812869", "biz-tok", "123456")).rejects.toThrow(
      /not confirmed/
    );
  });
});

describe("registerWhatsAppTemplates", () => {
  it("registers every stock template (both languages) and reports statuses", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { status: "PENDING" }))
      .mockResolvedValueOnce(jsonResponse(200, { status: "PENDING" }))
      .mockResolvedValueOnce(jsonResponse(200, {}))
      .mockResolvedValueOnce(jsonResponse(200, {}));
    const results = await registerWhatsAppTemplates("1267081729812870", "biz-tok");
    expect(results).toEqual([
      { name: "nc_owner_alert", language: "en_US", status: "PENDING" },
      { name: "nc_owner_alert", language: "es", status: "PENDING" },
      { name: "nc_contact_followup", language: "en_US", status: "PENDING" },
      { name: "nc_contact_followup", language: "es", status: "PENDING" }
    ]);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as { name: string; category: string };
    expect(body.name).toBe("nc_owner_alert");
    expect(body.category).toBe("UTILITY");
    // The Spanish variant registers with a Spanish body + Spanish example.
    const [, esInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    const esBody = JSON.parse(esInit.body as string) as {
      language: string;
      components: Array<{ text: string; example: { body_text: string[][] } }>;
    };
    expect(esBody.language).toBe("es");
    expect(esBody.components[0].text).toContain("Actualización");
    expect(esBody.components[0].example.body_text[0][1]).toContain("lead nuevo");
  });

  it("maps every registration failure to FAILED (the connect route's live status fetch reconciles reconnects)", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(400, { error: "name already exists" }))
      .mockResolvedValueOnce(jsonResponse(400, { error: "name already exists" }))
      .mockResolvedValueOnce(jsonResponse(500, { error: "boom" }))
      .mockResolvedValueOnce(jsonResponse(500, { error: "boom" }));
    const results = await registerWhatsAppTemplates("1267081729812870", "biz-tok");
    expect(results.map((r) => r.status)).toEqual(["FAILED", "FAILED", "FAILED", "FAILED"]);
  });

  it("records WHY a registration failed, so an invalid payload is diagnosable from the stored state", async () => {
    // A bare "FAILED" is what let the invalid `es_US` language sit
    // unnoticed: the Spanish templates simply never existed on any WABA
    // and nothing said why.
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { status: "PENDING" }))
      .mockResolvedValueOnce(jsonResponse(400, { error: "unsupported language" }))
      .mockResolvedValueOnce(jsonResponse(200, { status: "PENDING" }))
      .mockResolvedValueOnce(jsonResponse(200, { status: "PENDING" }));
    const results = await registerWhatsAppTemplates("1267081729812871", "biz-tok");
    const failed = results.find((r) => r.status === "FAILED");
    expect(failed?.error).toBeTruthy();
    expect(failed?.error?.length).toBeLessThanOrEqual(300);
    // Successes carry no error field.
    expect(results.filter((r) => r.status !== "FAILED").every((r) => r.error === undefined)).toBe(
      true
    );
  });

});

describe("WHATSAPP_TEMPLATE_LANGUAGE_ES", () => {
  // Meta's supported template languages (Spanish family). `es_US` is NOT
  // among them, it is an ads locale, which is exactly the bug this
  // constant exists to prevent recurring: an unsupported code makes every
  // Spanish registration fail, and an unapproved Spanish variant silently
  // falls back to the English template.
  const META_SUPPORTED_SPANISH = new Set([
    "es",
    "es_AR",
    "es_CL",
    "es_CO",
    "es_CR",
    "es_DO",
    "es_EC",
    "es_ES",
    "es_HND",
    "es_MX",
    "es_PA",
    "es_PE",
    "es_UY"
  ]);

  it("is a language code Meta actually supports for templates", () => {
    expect(META_SUPPORTED_SPANISH.has(WHATSAPP_TEMPLATE_LANGUAGE_ES)).toBe(true);
    expect(WHATSAPP_TEMPLATE_LANGUAGE_ES).not.toBe("es_US");
  });

  it("is the language every Spanish stock template registers under", () => {
    const spanish = WHATSAPP_STOCK_TEMPLATES.filter((t) => t.language !== "en_US");
    expect(spanish.length).toBeGreaterThan(0);
    for (const t of spanish) {
      expect(t.language).toBe(WHATSAPP_TEMPLATE_LANGUAGE_ES);
    }
  });
});

describe("templateShapeIsRegistrable", () => {
  // Meta refuses some template bodies at CREATE time, before any human
  // review. A refused POST is recorded as "FAILED" by
  // registerWhatsAppTemplates, which is indistinguishable from a genuine
  // rejection, and deliverWhatsApp then declines every out-of-window send
  // using that template. On 2026-08-25 `nc_owner_alert` was found to have
  // never registered on ANY WABA since the channel shipped: owner alerts
  // could not go out over WhatsApp at all, and nothing surfaced it.
  //
  // Both rules below come from the errors Meta returned for that body.
  const VARIABLE = /\{\{\d+\}\}/g;

  /** Rule 1, subcode 2388299: no leading or trailing variable. */
  function hasEdgeVariable(body: string): boolean {
    const trimmed = body.trim();
    return /^\{\{\d+\}\}/.test(trimmed) || /\{\{\d+\}\}$/.test(trimmed);
  }

  /**
   * Rule 2, subcode 2388293: a body needs enough fixed words for the
   * variables it carries. Meta does not publish the formula, so this is a
   * conservative floor of our own, calibrated on observed outcomes:
   * `nc_owner_alert` was REFUSED at 2 fixed words per variable, while
   * `nc_contact_followup` (6) and the corrected `nc_owner_alert` (5) were
   * both accepted. Four sits between them, so this fails a body that is
   * heading for a refusal without pinning a number Meta never promised.
   */
  const MIN_FIXED_WORDS_PER_VARIABLE = 4;

  function fixedWordsPerVariable(body: string): number {
    const variables = body.match(VARIABLE)?.length ?? 0;
    const fixedWords = body
      .replace(VARIABLE, " ")
      .split(/\s+/)
      .filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
    return variables === 0 ? Number.POSITIVE_INFINITY : fixedWords / variables;
  }

  it("every stock template body can actually be registered", () => {
    expect(WHATSAPP_STOCK_TEMPLATES.length).toBeGreaterThan(0);
    for (const template of WHATSAPP_STOCK_TEMPLATES) {
      const label = `${template.name} [${template.language}]`;
      expect(hasEdgeVariable(template.bodyText), `${label} starts or ends on a variable`).toBe(
        false
      );
      expect(
        fixedWordsPerVariable(template.bodyText),
        `${label} has too few fixed words for its variables`
      ).toBeGreaterThanOrEqual(MIN_FIXED_WORDS_PER_VARIABLE);
    }
  });

  it("rejects the two shapes Meta refused", () => {
    // The exact bodies Meta turned down, kept as the regression fixture.
    expect(hasEdgeVariable("Actualización de tu asistente de {{1}}: {{2}}")).toBe(true);
    expect(fixedWordsPerVariable("Update from your {{1}} assistant: {{2}}")).toBeLessThan(
      MIN_FIXED_WORDS_PER_VARIABLE
    );
    // A body with no variables at all is never ratio-limited.
    expect(fixedWordsPerVariable("No variables here")).toBe(Number.POSITIVE_INFINITY);
    expect(hasEdgeVariable("{{1}} leads the body")).toBe(true);
  });

  it("keeps every example param aligned with its body", () => {
    for (const template of WHATSAPP_STOCK_TEMPLATES) {
      const variables = template.bodyText.match(VARIABLE)?.length ?? 0;
      expect(template.exampleParams.length, `${template.name} [${template.language}]`).toBe(
        variables
      );
    }
  });
});

describe("fetchWhatsAppTemplateStatuses", () => {
  it("returns only the stock templates with defensive field handling", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        data: [
          { name: "nc_owner_alert", language: "en_US", status: "APPROVED" },
          { name: "someone_elses_template", language: "en_US", status: "APPROVED" },
          { name: "nc_contact_followup", language: 7, status: 9 },
          { name: 42 }
        ]
      })
    );
    expect(await fetchWhatsAppTemplateStatuses("1267081729812870", "biz-tok")).toEqual([
      { name: "nc_owner_alert", language: "en_US", status: "APPROVED" },
      { name: "nc_contact_followup", language: "en_US", status: "PENDING" }
    ]);

    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    expect(await fetchWhatsAppTemplateStatuses("1267081729812870", "biz-tok")).toEqual([]);
  });
});

describe("flattenLeadFields", () => {
  it("flattens names to joined values and tolerates malformed rows", () => {
    expect(
      flattenLeadFields([
        { name: "full_name", values: ["Jane Doe"] },
        { name: "colors", values: ["red", "blue", 3] },
        { name: "empty_values", values: "not-array" },
        { name: "", values: ["skipped"] },
        { values: ["no name"] },
        "garbage"
      ])
    ).toEqual({
      full_name: "Jane Doe",
      colors: "red, blue",
      empty_values: ""
    });
    expect(flattenLeadFields(null)).toEqual({});
  });
});

describe("fetchLead", () => {
  it("returns the typed lead with flattened fields", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        id: "1234567890123456",
        created_time: "2026-07-14T00:00:00+0000",
        form_id: "form-1",
        ad_id: "ad-1",
        field_data: [{ name: "email", values: ["j@x.com"] }],
        platform: "ig"
      })
    );
    const lead = await fetchLead("1234567890123456", "page-tok");
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(new URL(url).searchParams.get("fields")).toBe(
      "id,created_time,field_data,form_id,ad_id,platform"
    );
    expect(lead).toEqual({
      id: "1234567890123456",
      createdTime: "2026-07-14T00:00:00+0000",
      formId: "form-1",
      adId: "ad-1",
      platform: "ig",
      fields: { email: "j@x.com" }
    });
  });

  it("falls back to the requested id and nulls for missing fields", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    const lead = await fetchLead("1234567890123457", "page-tok");
    expect(lead).toEqual({
      id: "1234567890123457",
      createdTime: null,
      formId: null,
      adId: null,
      platform: null,
      fields: {}
    });
  });

  it("drops a blank or non-string platform", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "1234567890123458", platform: "" }));
    expect((await fetchLead("1234567890123458", "page-tok")).platform).toBeNull();
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "1234567890123459", platform: 2 }));
    expect((await fetchLead("1234567890123459", "page-tok")).platform).toBeNull();
  });
});

describe("verifyMetaWebhookSignature", () => {
  function sign(body: string): string {
    return `sha256=${createHmac("sha256", APP_SECRET).update(body, "utf8").digest("hex")}`;
  }

  it("accepts the correct signature and rejects everything else", () => {
    const body = JSON.stringify({ object: "page" });
    expect(verifyMetaWebhookSignature(body, sign(body))).toBe(true);
    expect(verifyMetaWebhookSignature(body, sign(`${body}x`))).toBe(false);
    expect(verifyMetaWebhookSignature(body, "sha256=deadbeef")).toBe(false);
    expect(verifyMetaWebhookSignature(body, "sha1=whatever")).toBe(false);
    expect(verifyMetaWebhookSignature(body, null)).toBe(false);
  });
});

describe("getInstagramMediaState", () => {
  it("reports a live media as existing", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "17900000000000000" }));
    await expect(getInstagramMediaState("17900000000000000", "page-tok")).resolves.toBe("exists");
  });

  it("reports missing ONLY on Meta's unknown-object code", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(400, { error: { message: "Unsupported get request.", code: 100 } })
    );
    await expect(getInstagramMediaState("17900000000000000", "page-tok")).resolves.toBe("missing");
  });

  it("reports unknown for a bad token, a 5xx, and a timeout", async () => {
    // An expired page token (code 190) is the dangerous look-alike: same HTTP
    // 400 as a deleted post. Treating it as deletion would wipe a tenant's
    // whole post history the moment their token lapsed.
    fetchMock.mockResolvedValueOnce(
      jsonResponse(400, { error: { message: "Session expired", code: 190 } })
    );
    await expect(getInstagramMediaState("17900000000000000", "page-tok")).resolves.toBe("unknown");

    fetchMock.mockResolvedValueOnce(jsonResponse(500, { error: { message: "oops" } }));
    await expect(getInstagramMediaState("17900000000000000", "page-tok")).resolves.toBe("unknown");

    const abort = new Error("aborted");
    abort.name = "AbortError";
    fetchMock.mockRejectedValueOnce(abort);
    await expect(getInstagramMediaState("17900000000000000", "page-tok")).resolves.toBe("unknown");
  });

  it("reports unknown when a 200 comes back without a usable id", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    await expect(getInstagramMediaState("17900000000000000", "page-tok")).resolves.toBe("unknown");

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "" }));
    await expect(getInstagramMediaState("17900000000000000", "page-tok")).resolves.toBe("unknown");
  });
});

describe("Instagram comment replies", () => {
  it("posts a public reply on the comment's own replies edge", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "reply-1" }));
    const res = await replyToInstagramComment("17841400000000000_12345678901234567", "page-tok", "Thanks!");
    expect(res).toEqual({ commentId: "reply-1" });

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.pathname.endsWith("/17841400000000000_12345678901234567/replies")).toBe(true);
    expect(url.searchParams.get("message")).toBe("Thanks!");
    expect(url.searchParams.get("access_token")).toBe("page-tok");
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe("POST");
  });

  it("posts a FACEBOOK public reply on the /comments edge", async () => {
    // Same idea, different noun: Instagram is /{comment_id}/replies.
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "fb-reply-1" }));
    const res = await replyToFacebookComment("17841400000000000_12345678901234568", "page-tok", "Thanks!");
    expect(res).toEqual({ commentId: "fb-reply-1" });

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.pathname.endsWith("/17841400000000000_12345678901234568/comments")).toBe(true);
    expect(url.searchParams.get("message")).toBe("Thanks!");
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe("POST");
  });

  it("trims a Facebook reply and tolerates a missing id", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "x" }));
    await replyToFacebookComment("17841400000000000_12345678901234567", "t", "z".repeat(INSTAGRAM_COMMENT_MAX_LENGTH + 10));
    const msg = new URL(fetchMock.mock.calls[0][0] as string).searchParams.get("message") ?? "";
    expect(msg.length).toBe(INSTAGRAM_COMMENT_MAX_LENGTH);
    expect(msg.endsWith("…")).toBe(true);

    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    expect(await replyToFacebookComment("17841400000000000_12345678901234567", "t", "hi")).toEqual({ commentId: null });
  });

  it("addresses a private reply by comment_id on the PAGE node", async () => {
    // We are a Facebook Login app: the /{ig_user_id}/messages form in Meta's
    // docs is the Instagram Login variant and would 400 here. What makes this
    // a private reply rather than an ordinary DM is recipient.comment_id.
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { message_id: "m-1" }));
    const res = await sendInstagramPrivateReply("1202310049632520", "page-tok", "17841400000000000_12345678901234567", "Hi there");
    expect(res).toEqual({ messageId: "m-1" });

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.pathname.endsWith("/1202310049632520/messages")).toBe(true);
    expect(JSON.parse(url.searchParams.get("recipient") ?? "{}")).toEqual({
      comment_id: "17841400000000000_12345678901234567"
    });
    expect(JSON.parse(url.searchParams.get("message") ?? "{}")).toEqual({ text: "Hi there" });
  });

  it("trims to each surface's ceiling rather than letting Meta reject the call", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "reply-1" }));
    await replyToInstagramComment("17841400000000000_12345678901234567", "t", "x".repeat(INSTAGRAM_COMMENT_MAX_LENGTH + 50));
    const comment = new URL(fetchMock.mock.calls[0][0] as string).searchParams.get("message") ?? "";
    expect(comment.length).toBe(INSTAGRAM_COMMENT_MAX_LENGTH);
    expect(comment.endsWith("…")).toBe(true);

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { message_id: "m-1" }));
    await sendInstagramPrivateReply("1202310049632520", "t", "17841400000000000_12345678901234567", "y".repeat(MESSENGER_MAX_TEXT_LENGTH + 50));
    const dm = JSON.parse(
      new URL(fetchMock.mock.calls[1][0] as string).searchParams.get("message") ?? "{}"
    ) as { text: string };
    expect(dm.text.length).toBe(MESSENGER_MAX_TEXT_LENGTH);
    expect(dm.text.endsWith("…")).toBe(true);
  });

  it("returns a null id when Meta answers without one", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    expect(await replyToInstagramComment("17841400000000000_12345678901234567", "t", "hi")).toEqual({ commentId: null });
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    expect(await sendInstagramPrivateReply("1202310049632520", "t", "17841400000000000_12345678901234567", "hi")).toEqual({ messageId: null });
  });

  it("propagates Meta's refusal, codes intact, for the caller to classify", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(400, { error: { message: "outside window", code: 10, error_subcode: 2534022 } })
    );
    const err = await sendInstagramPrivateReply("1202310049632520", "t", "17841400000000000_12345678901234567", "hi").catch(
      (e) => e as MetaApiError
    );
    expect(err).toBeInstanceOf(MetaApiError);
    expect((err as MetaApiError).metaCode).toBe(10);
    expect((err as MetaApiError).metaSubcode).toBe(2534022);
  });
});

describe("getTokenUserId (the backfill path for the Meta callbacks)", () => {
  it("reads the authorizing person's id out of debug_token", async () => {
    // The point of this helper: a live connection keeps only its PAGE token,
    // and /me on a page token answers with the Page. debug_token reports the
    // Page as profile_id and the person as user_id.
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        data: { type: "PAGE", profile_id: "page-1", user_id: "122098495527401398" }
      })
    );
    await expect(getTokenUserId("page-tok")).resolves.toBe("122098495527401398");

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.pathname.endsWith("/debug_token")).toBe(true);
    expect(url.searchParams.get("input_token")).toBe("page-tok");
    // App-token auth, not the token being inspected.
    expect(url.searchParams.get("access_token")).toBe(`${APP_ID}|${APP_SECRET}`);
  });

  it("tolerates a numeric id and returns null when there is none", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: { user_id: 42 } }));
    await expect(getTokenUserId("t")).resolves.toBe("42");

    for (const body of [{ data: {} }, { data: { user_id: "" } }, {}]) {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, body));
      await expect(getTokenUserId("t")).resolves.toBeNull();
    }
  });

  it("returns null instead of throwing, so a backfill finishes the rest", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(400, { error: { message: "bad", code: 190 } }));
    await expect(getTokenUserId("expired")).resolves.toBeNull();
  });
});

describe("getUserProfile", () => {
  it("returns the id and name, and nulls each independently", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "asid-1", name: "Brian Lane" }));
    await expect(getUserProfile("tok")).resolves.toEqual({ id: "asid-1", name: "Brian Lane" });
    expect(new URL(fetchMock.mock.calls[0][0] as string).searchParams.get("fields")).toBe(
      "id,name"
    );

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "asid-1" }));
    await expect(getUserProfile("tok")).resolves.toEqual({ id: "asid-1", name: null });

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { name: "Brian" }));
    await expect(getUserProfile("tok")).resolves.toEqual({ id: null, name: "Brian" });

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "", name: "" }));
    await expect(getUserProfile("tok")).resolves.toEqual({ id: null, name: null });
  });
});

describe("publishFacebookPagePhoto", () => {
  it("posts a published photo and prefers the feed story id", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "ph-1", post_id: "page_1" }));
    await expect(
      publishFacebookPagePhoto("1202310049632520", "page-tok", "https://cdn.example/a.png", "hello")
    ).resolves.toEqual({ photoId: "ph-1", postId: "page_1" });
    const [url, init] = fetchMock.mock.calls[0] as [string, { method: string }];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/v25.0/1202310049632520/photos");
    expect(init.method).toBe("POST");
    expect(parsed.searchParams.get("url")).toBe("https://cdn.example/a.png");
    expect(parsed.searchParams.get("caption")).toBe("hello");
    expect(parsed.searchParams.get("published")).toBe("true");
    expect(parsed.searchParams.get("access_token")).toBe("page-tok");
  });

  it("falls back to the photo id when post_id is missing or blank", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "ph-2" }));
    await expect(publishFacebookPagePhoto("1202310049632520", "t", "https://cdn.example/a.png", "c")).resolves.toEqual({
      photoId: "ph-2",
      postId: "ph-2"
    });
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: "ph-3", post_id: "" }));
    await expect(publishFacebookPagePhoto("1202310049632520", "t", "https://cdn.example/a.png", "c")).resolves.toEqual({
      photoId: "ph-3",
      postId: "ph-3"
    });
  });

  it("throws when the photo id is missing", async () => {
    for (const body of [{ id: "" }, { id: 1 }, {}, null]) {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, body));
      await expect(publishFacebookPagePhoto("1202310049632520", "t", "https://cdn.example/a.png", "c")).rejects.toThrow(
        /no id/
      );
    }
  });
});

describe("graphPathId", () => {
  it("passes real-shaped Graph ids through unchanged", () => {
    expect(graphPathId("17841400000000000")).toBe("17841400000000000");
    expect(graphPathId("123_456")).toBe("123_456");
  });

  it("rejects path traversal, separators, queries and empty ids", () => {
    for (const bad of ["../me", "1/2", "1?x=1", "", "me/accounts", "123..456", "_123", "123_"]) {
      expect(() => graphPathId(bad)).toThrow(MetaApiError);
    }
  });

  it("rejects a traversal comment id before any fetch happens", async () => {
    await expect(
      replyToInstagramComment("../me/accounts", "page-tok", "hi")
    ).rejects.toBeInstanceOf(MetaApiError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a traversal phone number id before any fetch happens", async () => {
    await expect(
      sendWhatsAppMessage("../me/accounts", "biz-tok", "15551234567", "hi")
    ).rejects.toBeInstanceOf(MetaApiError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an itest-shaped non-numeric phone number id before any fetch happens", async () => {
    // Round 36 (Job B): the worker-integration seed used `itest-pn-<8 hex>`
    // as the phone_number_id, which graphPathId rejects before any HTTP,
    // so deliverWhatsApp surfaced send_failed and the fake app never saw
    // the request. The id check itself is correct for real Meta ids.
    expect(() => graphPathId("itest-pn-1a2b3c4d")).toThrow(MetaApiError);
    await expect(
      sendWhatsAppTemplate("itest-pn-1a2b3c4d", "biz-tok", "15551234567", {
        name: "nc_owner_alert",
        language: "en_US",
        bodyParams: ["hi"]
      })
    ).rejects.toBeInstanceOf(MetaApiError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts a numeric phone number id and posts the template", async () => {
    // Round 36 (Job B): the numeric id the seed now uses passes the same
    // check the itest-shaped id fails.
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { messages: [{ id: "wamid-t" }] }));
    const result = await sendWhatsAppTemplate("123456789012345", "biz-tok", "15551234567", {
      name: "nc_owner_alert",
      language: "en_US",
      bodyParams: ["hi"]
    });
    expect(result).toEqual({ messageId: "wamid-t" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(url).pathname).toBe("/v25.0/123456789012345/messages");
    expect(init.method).toBe("POST");
  });
});

describe("pageTokenGrantsPermission", () => {
  it("trusts a /me/permissions array and does not call debug_token", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        data: [
          { permission: "pages_show_list", status: "declined" },
          { permission: "pages_manage_posts", status: "granted" }
        ]
      })
    );
    await expect(pageTokenGrantsPermission("page-tok", "pages_manage_posts")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { data: [{ permission: "pages_manage_posts", status: "declined" }] })
    );
    await expect(pageTokenGrantsPermission("page-tok", "pages_manage_posts")).resolves.toBe(false);

    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { data: [{ permission: "email", status: "granted" }] })
    );
    await expect(pageTokenGrantsPermission("page-tok", "pages_manage_posts")).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("treats an empty /me/permissions array as unread and asks debug_token", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: [] }));
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { data: { scopes: ["pages_manage_posts"] } })
    );
    await expect(pageTokenGrantsPermission("page-tok", "pages_manage_posts")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const debugUrl = new URL(fetchMock.mock.calls[1][0] as string);
    expect(debugUrl.pathname.endsWith("/debug_token")).toBe(true);

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: [] }));
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { data: { scopes: [], granular_scopes: [] } })
    );
    await expect(pageTokenGrantsPermission("page-tok", "pages_manage_posts")).resolves.toBe(false);

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: [] }));
    fetchMock.mockResolvedValueOnce(jsonResponse(500, { error: { message: "down", code: 1 } }));
    await expect(pageTokenGrantsPermission("page-tok", "pages_manage_posts")).resolves.toBe(null);
  });

  it("falls through to debug_token when /me/permissions is not an array or fails", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: { unexpected: true } }));
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { data: { scopes: ["email", "pages_manage_posts"] } })
    );
    await expect(pageTokenGrantsPermission("page-tok", "pages_manage_posts")).resolves.toBe(true);
    const debugUrl = new URL(fetchMock.mock.calls[1][0] as string);
    expect(debugUrl.pathname.endsWith("/debug_token")).toBe(true);
    expect(debugUrl.searchParams.get("input_token")).toBe("page-tok");
    expect(debugUrl.searchParams.get("access_token")).toBe(`${APP_ID}|${APP_SECRET}`);

    fetchMock.mockResolvedValueOnce(jsonResponse(400, { error: { message: "no edge", code: 100 } }));
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        data: { scopes: ["email"], granular_scopes: [{ scope: "pages_manage_posts" }] }
      })
    );
    await expect(pageTokenGrantsPermission("page-tok", "pages_manage_posts")).resolves.toBe(true);

    fetchMock.mockResolvedValueOnce(jsonResponse(400, { error: { message: "no edge", code: 100 } }));
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { data: { scopes: "nope", granular_scopes: [{ scope: "pages_manage_posts" }] } })
    );
    await expect(pageTokenGrantsPermission("page-tok", "pages_manage_posts")).resolves.toBe(true);

    fetchMock.mockResolvedValueOnce(jsonResponse(400, { error: { message: "no edge", code: 100 } }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: { scopes: [], granular_scopes: [] } }));
    await expect(pageTokenGrantsPermission("page-tok", "pages_manage_posts")).resolves.toBe(false);

    fetchMock.mockResolvedValueOnce(jsonResponse(400, { error: { message: "no edge", code: 100 } }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: { scopes: [], granular_scopes: null } }));
    await expect(pageTokenGrantsPermission("page-tok", "pages_manage_posts")).resolves.toBe(false);

    fetchMock.mockResolvedValueOnce(jsonResponse(400, { error: { message: "no edge", code: 100 } }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));
    await expect(pageTokenGrantsPermission("page-tok", "pages_manage_posts")).resolves.toBe(null);

    fetchMock.mockResolvedValueOnce(jsonResponse(400, { error: { message: "no edge", code: 100 } }));
    fetchMock.mockResolvedValueOnce(jsonResponse(500, { error: { message: "down", code: 1 } }));
    await expect(pageTokenGrantsPermission("page-tok", "pages_manage_posts")).resolves.toBe(null);

    delete process.env.META_APP_ID;
    fetchMock.mockResolvedValueOnce(jsonResponse(400, { error: { message: "no edge", code: 100 } }));
    await expect(pageTokenGrantsPermission("page-tok", "pages_manage_posts")).resolves.toBe(null);
  });
});

describe("graphRead", () => {
  it("GETs the path with the given query params", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: [] }));
    await expect(graphRead("/123/feed", { fields: "id", access_token: "page-tok" })).resolves.toEqual({
      data: []
    });
    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.pathname).toBe("/v25.0/123/feed");
    expect(url.searchParams.get("fields")).toBe("id");
    expect(url.searchParams.get("access_token")).toBe("page-tok");
  });
});
