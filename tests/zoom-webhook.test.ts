/**
 * Tests for the Zoom Marketplace webhook core (src/lib/zoom/webhook.ts):
 * signature verification and timestamp freshness, the url_validation
 * challenge, payload parsing/extraction, the webhook transcript download,
 * and every dispatch outcome of processZoomWebhookEvent.
 */
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "@/lib/logger";

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));
// Every collaborator is injected; mock the modules so importing the core
// stays hermetic (no supabase module init at test load).
vi.mock("@/lib/db/businesses", () => ({ getBusiness: vi.fn() }));
vi.mock("@/lib/db/zoom-connections", () => ({
  getActiveZoomConnection: vi.fn().mockResolvedValue({ account_name: "Brian Lane" }),
  getActiveZoomConnectionSummariesByZoomUserId: vi.fn(),
  getZoomConnectionBusinessIdsByZoomUserId: vi.fn(),
  markZoomConnectionDeauthorized: vi.fn()
}));
vi.mock("@/lib/db/zoom-transcript-imports", () => ({
  claimZoomTranscriptImport: vi.fn(),
  finalizeZoomTranscriptImport: vi.fn(),
  releaseZoomTranscriptImport: vi.fn()
}));
vi.mock("@/lib/db/system-logs", () => ({ recordSystemLog: vi.fn() }));
vi.mock("@/lib/zoom/import-core", () => ({
  importZoomTranscriptDocument: vi.fn(),
  // Mirrors the real helper closely enough to exercise the caller's loader:
  // a stub that ignored it would leave the connection lookup unreached.
  resolveHostNames: async (
    name: string,
    load: () => Promise<{ account_name: string | null } | null>
  ) => [name, (await load())?.account_name ?? ""].filter((n) => n.trim() !== "")
}));
vi.mock("@/lib/zoom/transcript", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/zoom/transcript")>();
  return {
    ...actual,
    fetchZoomMeetingTranscript: vi.fn(),
    fetchPastMeetingMeta: vi.fn()
  };
});

import {
  buildUrlValidationResponse,
  extractTranscriptCompleted,
  fetchWebhookTranscriptVtt,
  isTrustedZoomDownloadUrl,
  parseZoomWebhookBody,
  processZoomWebhookEvent,
  verifyZoomWebhookSignature,
  zoomWebhookShouldRetry,
  type ZoomWebhookDeps
} from "@/lib/zoom/webhook";

const SECRET = "zoom-secret-token";
const BIZ = "11111111-1111-4111-8111-111111111111";
const DOC_ID = "22222222-2222-4222-8222-222222222222";
const HOST = "zoom-user-1";
const UUID = "jhqVQlf1RyuEX/1TCRs+Jg==";
const VTT = "WEBVTT\n\n1\n00:00:01.000 --> 00:00:03.000\nBrian: Hello everyone\n";

function sign(body: string, tsSeconds: number): string {
  return `v0=${createHmac("sha256", SECRET).update(`v0:${tsSeconds}:${body}`).digest("hex")}`;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("ZOOM_SECRET_TOKEN", SECRET);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("verifyZoomWebhookSignature", () => {
  const body = '{"event":"x"}';
  const now = 1_800_000_000_000; // ms
  const ts = Math.floor(now / 1000);

  it("accepts a fresh, correctly signed delivery", () => {
    expect(verifyZoomWebhookSignature(body, String(ts), sign(body, ts), now)).toEqual({ clientEnv: "production" });
  });

  it("rejects when the secret is not configured", () => {
    vi.stubEnv("ZOOM_SECRET_TOKEN", "");
    expect(verifyZoomWebhookSignature(body, String(ts), sign(body, ts), now)).toBeNull();
  });

  it("rejects when the secret env var is absent entirely", () => {
    vi.unstubAllEnvs();
    const prev = process.env.ZOOM_SECRET_TOKEN;
    delete process.env.ZOOM_SECRET_TOKEN;
    try {
      expect(verifyZoomWebhookSignature(body, String(ts), sign(body, ts), now)).toBeNull();
    } finally {
      if (prev !== undefined) process.env.ZOOM_SECRET_TOKEN = prev;
    }
  });

  it("rejects missing headers", () => {
    expect(verifyZoomWebhookSignature(body, null, sign(body, ts), now)).toBeNull();
    expect(verifyZoomWebhookSignature(body, String(ts), null, now)).toBeNull();
  });

  it("rejects a non-numeric timestamp", () => {
    expect(verifyZoomWebhookSignature(body, "not-a-ts", sign(body, ts), now)).toBeNull();
  });

  it("rejects a stale timestamp (replay window)", () => {
    const stale = ts - 6 * 60; // six minutes old
    expect(
      verifyZoomWebhookSignature(body, String(stale), sign(body, stale), now)
    ).toBeNull();
  });

  it("rejects a tampered signature of the same length", () => {
    const good = sign(body, ts);
    const bad = good.slice(0, -1) + (good.endsWith("0") ? "1" : "0");
    expect(verifyZoomWebhookSignature(body, String(ts), bad, now)).toBeNull();
  });

  it("rejects a signature of a different length", () => {
    expect(verifyZoomWebhookSignature(body, String(ts), "v0=short", now)).toBeNull();
  });

  describe("development client (Marketplace update under review)", () => {
    const DEV_SECRET = "dev-secret-token";
    const signDev = (b: string, t: number) =>
      `v0=${createHmac("sha256", DEV_SECRET).update(`v0:${t}:${b}`).digest("hex")}`;

    it("accepts a dev-signed delivery and reports the development env", () => {
      vi.stubEnv("ZOOM_DEV_SECRET_TOKEN", DEV_SECRET);
      expect(verifyZoomWebhookSignature(body, String(ts), signDev(body, ts), now)).toEqual({
        clientEnv: "development"
      });
    });

    it("still attributes a production-signed delivery correctly with both set", () => {
      vi.stubEnv("ZOOM_DEV_SECRET_TOKEN", DEV_SECRET);
      expect(verifyZoomWebhookSignature(body, String(ts), sign(body, ts), now)).toEqual({
        clientEnv: "production"
      });
    });

    // Clearing ZOOM_DEV_SECRET_TOKEN after approval is how the second door
    // closes, with no code change. Prove it actually closes.
    it("rejects a dev-signed delivery once the dev secret is unset", () => {
      expect(verifyZoomWebhookSignature(body, String(ts), signDev(body, ts), now)).toBeNull();
      vi.stubEnv("ZOOM_DEV_SECRET_TOKEN", "  ");
      expect(verifyZoomWebhookSignature(body, String(ts), signDev(body, ts), now)).toBeNull();
    });
  });
});

describe("buildUrlValidationResponse", () => {
  it("answers the challenge with the HMAC of the plainToken", () => {
    const res = buildUrlValidationResponse("abc123", "production");
    expect(res).toEqual({
      plainToken: "abc123",
      encryptedToken: createHmac("sha256", SECRET).update("abc123").digest("hex")
    });
  });

  it("returns null when the secret is not configured", () => {
    vi.stubEnv("ZOOM_SECRET_TOKEN", "  ");
    expect(buildUrlValidationResponse("abc123", "production")).toBeNull();
  });

  // Saving the event subscription on the Development tab fires a challenge
  // signed with the DEV secret; answering it with the production one fails
  // the save and the update cannot be tested.
  it("answers a development challenge with the development secret", () => {
    vi.stubEnv("ZOOM_DEV_SECRET_TOKEN", "dev-secret-token");
    expect(buildUrlValidationResponse("abc123", "development")).toEqual({
      plainToken: "abc123",
      encryptedToken: createHmac("sha256", "dev-secret-token")
        .update("abc123")
        .digest("hex")
    });
  });

  it("returns null for a development challenge when the dev secret is absent", () => {
    expect(buildUrlValidationResponse("abc123", "development")).toBeNull();
  });
});

describe("parseZoomWebhookBody", () => {
  it("parses event and payload", () => {
    expect(parseZoomWebhookBody({ event: "e", payload: { a: 1 } })).toEqual({
      event: "e",
      payload: { a: 1 }
    });
  });

  it("defaults a missing/non-object payload to an empty record", () => {
    expect(parseZoomWebhookBody({ event: "e" })).toEqual({ event: "e", payload: {} });
    expect(parseZoomWebhookBody({ event: "e", payload: [1] })).toEqual({
      event: "e",
      payload: {}
    });
  });

  it("returns null for non-objects and missing event names", () => {
    expect(parseZoomWebhookBody(null)).toBeNull();
    expect(parseZoomWebhookBody("x")).toBeNull();
    expect(parseZoomWebhookBody({ payload: {} })).toBeNull();
    expect(parseZoomWebhookBody({ event: "  " })).toBeNull();
  });
});

function transcriptBody(overrides: Record<string, unknown> = {}) {
  return {
    event: "recording.transcript_completed",
    download_token: "dl-token",
    payload: {
      object: {
        uuid: UUID,
        id: 1784344402882,
        host_id: HOST,
        topic: "Team sync",
        recording_files: [
          { file_type: "MP4", download_url: "https://zoom.us/rec/video" },
          {
            file_type: "TRANSCRIPT",
            file_extension: "VTT",
            download_url: "https://zoom.us/rec/transcript"
          }
        ],
        ...overrides
      }
    }
  };
}

describe("extractTranscriptCompleted", () => {
  function extract(body: ReturnType<typeof transcriptBody>) {
    const event = parseZoomWebhookBody(body);
    if (!event) throw new Error("unparseable test body");
    return extractTranscriptCompleted(event, body);
  }

  it("pulls host, uuid, topic, numeric id, transcript url, and token", () => {
    expect(extract(transcriptBody())).toEqual({
      hostId: HOST,
      meetingUuid: UUID,
      topic: "Team sync",
      startTime: null,
      meetingId: "1784344402882",
      downloadUrl: "https://zoom.us/rec/transcript",
      downloadToken: "dl-token"
    });
  });

  it("reads start_time when Zoom includes it on the payload", () => {
    expect(
      extract(transcriptBody({ start_time: "2026-07-29T16:03:00Z" }))?.startTime
    ).toBe("2026-07-29T16:03:00Z");
  });

  it("returns null when host or uuid is missing", () => {
    expect(extract(transcriptBody({ host_id: undefined }))).toBeNull();
    expect(extract(transcriptBody({ uuid: undefined }))).toBeNull();
  });

  it("matches transcript files by VTT extension and skips urlless entries", () => {
    const body = transcriptBody({
      recording_files: [
        { file_type: "TRANSCRIPT" },
        { file_extension: "vtt", download_url: "https://zoom.us/rec/vtt" }
      ]
    });
    expect(extract(body)?.downloadUrl).toBe("https://zoom.us/rec/vtt");
  });

  it("tolerates absent or non-array recording_files and non-record entries", () => {
    expect(extract(transcriptBody({ recording_files: undefined }))?.downloadUrl).toBeNull();
    expect(extract(transcriptBody({ recording_files: "x" }))?.downloadUrl).toBeNull();
    expect(extract(transcriptBody({ recording_files: [null, 3] }))?.downloadUrl).toBeNull();
  });

  it("accepts a string meeting id and drops non-numeric ids", () => {
    expect(extract(transcriptBody({ id: "876 3018 1550" }))?.meetingId).toBe("87630181550");
    expect(extract(transcriptBody({ id: "abc" }))?.meetingId).toBeNull();
    expect(extract(transcriptBody({ id: undefined }))?.meetingId).toBeNull();
  });

  it("returns a null token when the delivery carries none", () => {
    const body = transcriptBody();
    delete (body as Record<string, unknown>).download_token;
    expect(extract(body)?.downloadToken).toBeNull();
  });
});

describe("isTrustedZoomDownloadUrl", () => {
  it("accepts https URLs on Zoom-owned hosts only", () => {
    expect(isTrustedZoomDownloadUrl("https://zoom.us/rec/download/abc")).toBe(true);
    expect(isTrustedZoomDownloadUrl("https://us06web.zoom.us/rec/abc")).toBe(true);
    expect(isTrustedZoomDownloadUrl("https://cdn.zoom.com/rec/abc")).toBe(true);
  });

  it("rejects non-https, non-zoom hosts, lookalikes, and junk", () => {
    expect(isTrustedZoomDownloadUrl("http://zoom.us/rec/abc")).toBe(false);
    expect(isTrustedZoomDownloadUrl("https://evil.example.com/rec")).toBe(false);
    expect(isTrustedZoomDownloadUrl("https://notzoom.us.evil.com/rec")).toBe(false);
    expect(isTrustedZoomDownloadUrl("https://169.254.169.254/latest")).toBe(false);
    expect(isTrustedZoomDownloadUrl("not a url")).toBe(false);
  });
});

const ZOOM_DL = "https://zoom.us/rec/transcript";

describe("fetchWebhookTranscriptVtt", () => {
  it("downloads and returns a VTT body (BOM tolerated)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(`\uFEFF${VTT}`));
    expect(await fetchWebhookTranscriptVtt(ZOOM_DL, "t", fetchImpl as never)).toContain(
      "WEBVTT"
    );
    expect(fetchImpl).toHaveBeenCalledWith(
      ZOOM_DL,
      expect.objectContaining({ headers: { Authorization: "Bearer t" } })
    );
  });

  it("refuses to fetch an untrusted URL at all (SSRF guard)", async () => {
    const fetchImpl = vi.fn();
    expect(
      await fetchWebhookTranscriptVtt("https://evil.example.com/x", "t", fetchImpl as never)
    ).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns null on a non-2xx response", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("nope", { status: 401 }));
    expect(await fetchWebhookTranscriptVtt(ZOOM_DL, "t", fetchImpl as never)).toBeNull();
  });

  it("returns null when the body is not a VTT transcript", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("<html>login</html>"));
    expect(await fetchWebhookTranscriptVtt(ZOOM_DL, "t", fetchImpl as never)).toBeNull();
  });

  it("returns null when the download throws", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("net down"));
    expect(await fetchWebhookTranscriptVtt(ZOOM_DL, "t", fetchImpl as never)).toBeNull();
  });

  it("aborts a hung download at the timeout budget", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError"))
            );
          })
      ) as unknown as typeof fetch;
      const pending = fetchWebhookTranscriptVtt(ZOOM_DL, "t", fetchImpl);
      await vi.advanceTimersByTimeAsync(21_000);
      expect(await pending).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

function makeDeps(overrides: Partial<Record<keyof ZoomWebhookDeps, unknown>> = {}) {
  const deps = {
    connectionsByZoomUserId: vi
      .fn()
      .mockResolvedValue([{ business_id: BIZ, auto_import_transcripts: true }]),
    deauthBusinessIdsByZoomUserId: vi.fn().mockResolvedValue([BIZ]),
    getBusinessFn: vi.fn().mockResolvedValue({ name: "Acme Spa", tier: "standard" }),
    claimImport: vi.fn().mockResolvedValue(true),
    releaseImport: vi.fn().mockResolvedValue(undefined),
    finalizeImport: vi.fn().mockResolvedValue(true),
    fetchWebhookVtt: vi.fn().mockResolvedValue(VTT),
    fetchConnectionTranscript: vi.fn().mockResolvedValue({ ok: true, vtt: VTT }),
    fetchMeetingMeta: vi.fn().mockResolvedValue(null),
    importCore: vi.fn().mockResolvedValue({
      ok: true,
      document: { id: DOC_ID },
      status: "ready",
      errorDetail: null,
      summary: "Recap"
    }),
    deauthorize: vi.fn().mockResolvedValue(undefined),
    logSystem: vi.fn().mockResolvedValue(undefined),
    ...overrides
  };
  return deps as never as Required<ZoomWebhookDeps> & Record<string, ReturnType<typeof vi.fn>>;
}

describe("processZoomWebhookEvent", () => {
  it("ignores unparseable bodies and unknown events", async () => {
    const deps = makeDeps();
    expect(await processZoomWebhookEvent(null, "production", deps)).toEqual({
      kind: "ignored",
      event: "unparseable"
    });
    expect(await processZoomWebhookEvent({ event: "meeting.started" }, "production", deps)).toEqual({
      kind: "ignored",
      event: "meeting.started"
    });
  });

  it("delegates meeting.ended and retries only when attendance is not ready", async () => {
    const handleMeetingEnded = vi.fn(async () => ({
      outcome: "applied" as const,
      businessId: BIZ
    }));
    const deps = makeDeps({ handleMeetingEnded });
    const body = {
      event: "meeting.ended",
      payload: { object: { id: 1, uuid: "u", host_id: "h" } }
    };
    expect(await processZoomWebhookEvent(body, "production", deps)).toEqual({
      kind: "attendance",
      outcome: "applied",
      businessId: BIZ
    });
    expect(handleMeetingEnded).toHaveBeenCalledWith(body);

    expect(
      zoomWebhookShouldRetry({ kind: "transcript", outcome: "import_failed", businessId: BIZ })
    ).toBe(true);
    expect(
      zoomWebhookShouldRetry({ kind: "transcript", outcome: "imported", businessId: BIZ })
    ).toBe(false);
    expect(zoomWebhookShouldRetry({ kind: "attendance", outcome: "retry", businessId: BIZ })).toBe(
      true
    );
    expect(
      zoomWebhookShouldRetry({ kind: "attendance", outcome: "applied", businessId: BIZ })
    ).toBe(false);
    expect(zoomWebhookShouldRetry({ kind: "ignored", event: "meeting.started" })).toBe(false);
    expect(zoomWebhookShouldRetry({ kind: "url_validation", response: null })).toBe(false);
    expect(zoomWebhookShouldRetry({ kind: "deauthorized", businessIds: [] })).toBe(false);
  });

  it("answers the url_validation challenge (empty token tolerated)", async () => {
    const deps = makeDeps();
    const result = await processZoomWebhookEvent(
      { event: "endpoint.url_validation", payload: { plainToken: "abc" } },
      "production",
      deps
    );
    expect(result.kind).toBe("url_validation");
    if (result.kind === "url_validation") {
      expect(result.response?.plainToken).toBe("abc");
    }

    const empty = await processZoomWebhookEvent(
      { event: "endpoint.url_validation", payload: {} },
      "production",
      deps
    );
    if (empty.kind === "url_validation") {
      expect(empty.response?.plainToken).toBe("");
    }
  });

  // The client env is what keeps the two apps from reaching into each
  // other's tenants, so it has to reach BOTH routing lookups, not just the
  // url_validation reply.
  // The Secret Token is app-level, so the signature-matched env is NOT an
  // attribution. Deauthorization scopes by the payload's client_id, and
  // transcript routing is env-agnostic (the import ledger absorbs the
  // dev+prod double delivery).
  it("scopes the deauth wipe by the payload's client_id, not the signature", async () => {
    vi.stubEnv("ZOOM_CLIENT_ID", "prod-client-id");
    vi.stubEnv("ZOOM_DEV_CLIENT_ID", "dev-client-id");

    const dev = makeDeps({ deauthBusinessIdsByZoomUserId: vi.fn().mockResolvedValue([]) });
    await processZoomWebhookEvent(
      { event: "app_deauthorized", payload: { user_id: HOST, client_id: "dev-client-id" } },
      "production",
      dev
    );
    expect(dev.deauthBusinessIdsByZoomUserId).toHaveBeenCalledWith(HOST, "development");

    const prod = makeDeps({ deauthBusinessIdsByZoomUserId: vi.fn().mockResolvedValue([]) });
    await processZoomWebhookEvent(
      { event: "app_deauthorized", payload: { user_id: HOST, client_id: "prod-client-id" } },
      "production",
      prod
    );
    expect(prod.deauthBusinessIdsByZoomUserId).toHaveBeenCalledWith(HOST, "production");
  });

  it("falls back to wiping both clients when client_id is missing or unknown", async () => {
    vi.stubEnv("ZOOM_CLIENT_ID", "prod-client-id");
    vi.stubEnv("ZOOM_DEV_CLIENT_ID", "dev-client-id");

    const missing = makeDeps({ deauthBusinessIdsByZoomUserId: vi.fn().mockResolvedValue([]) });
    await processZoomWebhookEvent(
      { event: "app_deauthorized", payload: { user_id: HOST } },
      "production",
      missing
    );
    expect(missing.deauthBusinessIdsByZoomUserId).toHaveBeenCalledWith(HOST, null);

    const unknown = makeDeps({ deauthBusinessIdsByZoomUserId: vi.fn().mockResolvedValue([]) });
    await processZoomWebhookEvent(
      { event: "app_deauthorized", payload: { user_id: HOST, client_id: "who-is-this" } },
      "production",
      unknown
    );
    expect(unknown.deauthBusinessIdsByZoomUserId).toHaveBeenCalledWith(HOST, null);
  });

  it("routes transcripts by host id alone (env-agnostic)", async () => {
    const transcript = makeDeps({ connectionsByZoomUserId: vi.fn().mockResolvedValue([]) });
    await processZoomWebhookEvent(transcriptBody({}), "development", transcript);
    expect(transcript.connectionsByZoomUserId).toHaveBeenCalledWith(HOST);
  });

  it("deauthorizes every business behind the Zoom user, active or not", async () => {
    const OTHER = "33333333-3333-4333-8333-333333333333";
    const deps = makeDeps({
      deauthBusinessIdsByZoomUserId: vi.fn().mockResolvedValue([BIZ, OTHER])
    });
    const result = await processZoomWebhookEvent(
      { event: "app_deauthorized", payload: { user_id: HOST } },
      "production",
      deps
    );
    expect(result).toEqual({ kind: "deauthorized", businessIds: [BIZ, OTHER] });
    expect(deps.deauthorize).toHaveBeenCalledWith(BIZ);
    expect(deps.deauthorize).toHaveBeenCalledWith(OTHER);
    expect(deps.logSystem).toHaveBeenCalledWith(
      expect.objectContaining({ event: "zoom_deauthorized", businessId: BIZ })
    );
  });

  it("no-ops a deauthorization with no user id or no matching tenant", async () => {
    const deps = makeDeps();
    expect(
      await processZoomWebhookEvent({ event: "app_deauthorized", payload: {} }, "production", deps)
    ).toEqual({ kind: "deauthorized", businessIds: [] });
    expect(deps.deauthBusinessIdsByZoomUserId).not.toHaveBeenCalled();

    const unknown = makeDeps({
      deauthBusinessIdsByZoomUserId: vi.fn().mockResolvedValue([])
    });
    expect(
      await processZoomWebhookEvent(
        { event: "app_deauthorized", payload: { user_id: "zu-x" } },
        "production",
        unknown
      )
    ).toEqual({ kind: "deauthorized", businessIds: [] });
    expect(unknown.deauthorize).not.toHaveBeenCalled();
  });

  it("marks an unusable transcript payload without touching the ledger", async () => {
    const deps = makeDeps();
    const result = await processZoomWebhookEvent(
      { event: "recording.transcript_completed", payload: { object: {} } },
      "production",
      deps
    );
    expect(result).toEqual({ kind: "transcript", outcome: "unusable", businessId: null });
    expect(deps.claimImport).not.toHaveBeenCalled();
  });

  it("skips hosts with no active connection", async () => {
    const deps = makeDeps({ connectionsByZoomUserId: vi.fn().mockResolvedValue([]) });
    const result = await processZoomWebhookEvent(transcriptBody(), "production", deps);
    expect(result).toEqual({
      kind: "transcript",
      outcome: "no_connection",
      businessId: null
    });
  });

  it("honors the tenant's auto-import switch", async () => {
    const deps = makeDeps({
      connectionsByZoomUserId: vi
        .fn()
        .mockResolvedValue([{ business_id: BIZ, auto_import_transcripts: false }])
    });
    const result = await processZoomWebhookEvent(transcriptBody(), "production", deps);
    expect(result).toEqual({ kind: "transcript", outcome: "disabled", businessId: BIZ });
    expect(deps.claimImport).not.toHaveBeenCalled();
  });

  it("imports for every business behind a shared Zoom account", async () => {
    const OTHER = "33333333-3333-4333-8333-333333333333";
    const deps = makeDeps({
      connectionsByZoomUserId: vi.fn().mockResolvedValue([
        { business_id: BIZ, auto_import_transcripts: true },
        { business_id: OTHER, auto_import_transcripts: true }
      ])
    });
    const result = await processZoomWebhookEvent(transcriptBody(), "production", deps);
    expect(result).toEqual({ kind: "transcript", outcome: "imported", businessId: BIZ });
    expect(deps.claimImport).toHaveBeenCalledWith(BIZ, UUID);
    expect(deps.claimImport).toHaveBeenCalledWith(OTHER, UUID);
    expect(deps.importCore).toHaveBeenCalledTimes(2);
  });

  it("reports the loudest outcome across businesses (one failure wins)", async () => {
    const OTHER = "33333333-3333-4333-8333-333333333333";
    const deps = makeDeps({
      connectionsByZoomUserId: vi.fn().mockResolvedValue([
        { business_id: BIZ, auto_import_transcripts: true },
        { business_id: OTHER, auto_import_transcripts: true }
      ]),
      importCore: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          document: { id: DOC_ID },
          status: "ready",
          errorDetail: null,
          summary: "Recap"
        })
        .mockRejectedValueOnce(new Error("second business boom"))
    });
    const result = await processZoomWebhookEvent(transcriptBody(), "production", deps);
    expect(result).toEqual({
      kind: "transcript",
      outcome: "import_failed",
      businessId: OTHER
    });
    // The succeeded business keeps its claim; only the failed one releases.
    expect(deps.releaseImport).toHaveBeenCalledTimes(1);
    expect(deps.releaseImport).toHaveBeenCalledWith(OTHER, UUID);
  });

  it("collapses redeliveries through the ledger claim", async () => {
    const deps = makeDeps({ claimImport: vi.fn().mockResolvedValue(false) });
    const result = await processZoomWebhookEvent(transcriptBody(), "production", deps);
    expect(result).toEqual({ kind: "transcript", outcome: "duplicate", businessId: BIZ });
    expect(deps.importCore).not.toHaveBeenCalled();
  });

  it("imports via the webhook download token and finalizes the claim", async () => {
    const deps = makeDeps();
    const result = await processZoomWebhookEvent(transcriptBody(), "production", deps);
    expect(result).toEqual({ kind: "transcript", outcome: "imported", businessId: BIZ });
    expect(deps.fetchWebhookVtt).toHaveBeenCalledWith(
      "https://zoom.us/rec/transcript",
      "dl-token"
    );
    expect(deps.fetchConnectionTranscript).not.toHaveBeenCalled();
    expect(deps.importCore).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        title: "Team sync (transcript)",
        refLabel: "1784344402882"
      })
    );
    expect(deps.finalizeImport).toHaveBeenCalledWith(BIZ, UUID, DOC_ID);
  });

  it("falls back to the connection token when the webhook download fails", async () => {
    const deps = makeDeps({ fetchWebhookVtt: vi.fn().mockResolvedValue(null) });
    const result = await processZoomWebhookEvent(transcriptBody(), "production", deps);
    expect(result).toEqual({ kind: "transcript", outcome: "imported", businessId: BIZ });
    expect(deps.fetchConnectionTranscript).toHaveBeenCalledWith(BIZ, UUID);
  });

  it("skips the webhook download when the delivery carries no token", async () => {
    const body = transcriptBody();
    delete (body as Record<string, unknown>).download_token;
    const deps = makeDeps();
    await processZoomWebhookEvent(body, "production", deps);
    expect(deps.fetchWebhookVtt).not.toHaveBeenCalled();
    expect(deps.fetchConnectionTranscript).toHaveBeenCalledWith(BIZ, UUID);
  });

  it("titles untitled meetings from the meeting id, else a generic label", async () => {
    const deps = makeDeps();
    await processZoomWebhookEvent(transcriptBody({ topic: undefined }), "production", deps);
    expect(deps.importCore).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Zoom meeting 1784344402882 (transcript)" })
    );

    const deps2 = makeDeps();
    await processZoomWebhookEvent(transcriptBody({ topic: undefined, id: undefined }), "production", deps2);
    expect(deps2.importCore).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Zoom meeting recording (transcript)", refLabel: "recording" })
    );
  });

  it("titles from topic and start_time, and fills gaps from past-meeting meta", async () => {
    const deps = makeDeps();
    await processZoomWebhookEvent(
      transcriptBody({ start_time: "2026-07-29T16:03:00Z" }),
      "production",
      deps
    );
    expect(deps.importCore).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Team sync · Jul 29, 2026 (transcript)",
        refLabel: "1784344402882"
      })
    );
    expect(deps.fetchMeetingMeta).not.toHaveBeenCalled();

    const depsMeta = makeDeps({
      fetchMeetingMeta: vi.fn().mockResolvedValue({
        topic: "New Coworker's Zoom Meeting",
        startTime: "2026-07-29T16:03:00Z",
        meetingId: "84948156425",
        uuid: UUID
      })
    });
    await processZoomWebhookEvent(transcriptBody({ topic: undefined, id: undefined }), "production", depsMeta);
    expect(depsMeta.importCore).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "New Coworker's Zoom Meeting · Jul 29, 2026 (transcript)",
        refLabel: "84948156425"
      })
    );
  });

  it("releases the claim and fails when no transcript can be fetched", async () => {
    const deps = makeDeps({
      fetchWebhookVtt: vi.fn().mockResolvedValue(null),
      fetchConnectionTranscript: vi
        .fn()
        .mockResolvedValue({ ok: false, error: "not_found", detail: "gone" })
    });
    const result = await processZoomWebhookEvent(transcriptBody(), "production", deps);
    expect(result).toEqual({
      kind: "transcript",
      outcome: "import_failed",
      businessId: BIZ
    });
    expect(deps.releaseImport).toHaveBeenCalledWith(BIZ, UUID);
  });

  it("releases the claim when the business row is missing", async () => {
    const deps = makeDeps({ getBusinessFn: vi.fn().mockResolvedValue(null) });
    const result = await processZoomWebhookEvent(transcriptBody(), "production", deps);
    expect(result).toEqual({
      kind: "transcript",
      outcome: "import_failed",
      businessId: BIZ
    });
    expect(deps.releaseImport).toHaveBeenCalledWith(BIZ, UUID);
  });

  it("skips quietly at the document cap (claim released, activity logged)", async () => {
    const deps = makeDeps({
      importCore: vi
        .fn()
        .mockResolvedValue({ ok: false, error: "limit_reached", detail: "cap" })
    });
    const result = await processZoomWebhookEvent(transcriptBody(), "production", deps);
    expect(result).toEqual({
      kind: "transcript",
      outcome: "skipped_permanent",
      businessId: BIZ
    });
    expect(deps.releaseImport).toHaveBeenCalledWith(BIZ, UUID);
    expect(deps.logSystem).toHaveBeenCalledWith(
      expect.objectContaining({ event: "zoom_auto_import_skipped_cap" })
    );
  });

  it("skips quietly on an oversized transcript (permanent, no retry storm)", async () => {
    const deps = makeDeps({
      importCore: vi
        .fn()
        .mockResolvedValue({ ok: false, error: "too_large", detail: "10 MB" })
    });
    const result = await processZoomWebhookEvent(transcriptBody(), "production", deps);
    expect(result).toEqual({
      kind: "transcript",
      outcome: "skipped_permanent",
      businessId: BIZ
    });
    expect(deps.logSystem).toHaveBeenCalledWith(
      expect.objectContaining({ event: "zoom_auto_import_skipped_too_large" })
    );
  });

  it("fails (for redelivery) on transient import refusals", async () => {
    const deps = makeDeps({
      importCore: vi
        .fn()
        .mockResolvedValue({ ok: false, error: "storage_failed", detail: "bucket" })
    });
    const result = await processZoomWebhookEvent(transcriptBody(), "production", deps);
    expect(result).toEqual({
      kind: "transcript",
      outcome: "import_failed",
      businessId: BIZ
    });
    expect(deps.releaseImport).toHaveBeenCalledWith(BIZ, UUID);
  });

  it("releases the claim when the import throws unexpectedly", async () => {
    const deps = makeDeps({
      importCore: vi.fn().mockRejectedValue(new Error("boom"))
    });
    const result = await processZoomWebhookEvent(transcriptBody(), "production", deps);
    expect(result).toEqual({
      kind: "transcript",
      outcome: "import_failed",
      businessId: BIZ
    });
    expect(deps.releaseImport).toHaveBeenCalledWith(BIZ, UUID);
  });

  it("escalates loudly when the ledger stamp fails twice (claim kept)", async () => {
    const deps = makeDeps({ finalizeImport: vi.fn().mockResolvedValue(false) });
    const result = await processZoomWebhookEvent(transcriptBody(), "production", deps);
    expect(result).toEqual({ kind: "transcript", outcome: "imported", businessId: BIZ });
    expect(deps.finalizeImport).toHaveBeenCalledTimes(2);
    expect(deps.releaseImport).not.toHaveBeenCalled();
    expect(deps.logSystem).toHaveBeenCalledWith(
      expect.objectContaining({ event: "zoom_ledger_finalize_failed", level: "error" })
    );
  });

  it("retries the ledger stamp once and succeeds silently", async () => {
    const deps = makeDeps({
      finalizeImport: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    });
    const result = await processZoomWebhookEvent(transcriptBody(), "production", deps);
    expect(result).toEqual({ kind: "transcript", outcome: "imported", businessId: BIZ });
    expect(deps.finalizeImport).toHaveBeenCalledTimes(2);
    expect(deps.logSystem).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "zoom_ledger_finalize_failed" })
    );
    expect(deps.logSystem).toHaveBeenCalledWith(
      expect.objectContaining({ event: "zoom_webhook_received" })
    );
  });

  it("handles non-Error throws from the import path", async () => {
    const deps = makeDeps({
      importCore: vi.fn().mockRejectedValue("string boom")
    });
    const result = await processZoomWebhookEvent(transcriptBody(), "production", deps);
    expect(result).toEqual({
      kind: "transcript",
      outcome: "import_failed",
      businessId: BIZ
    });
  });
});

describe("zoom webhook receipt log", () => {
  function receipts(logSystem: unknown) {
    const calls = (logSystem as { mock: { calls: unknown[][] } }).mock.calls;
    return calls
      .map(
        (call) =>
          call[0] as {
            event: string;
            businessId: string | null;
            payload: Record<string, unknown>;
          }
      )
      .filter((row) => row.event === "zoom_webhook_received");
  }

  it("logs an unparseable body, an unknown event, and a challenge without the token", async () => {
    const deps = makeDeps();
    expect(await processZoomWebhookEvent(null, "production", deps)).toEqual({
      kind: "ignored",
      event: "unparseable"
    });
    expect(receipts(deps.logSystem)[0]).toMatchObject({
      businessId: null,
      payload: { event: "unparseable", meetingId: null, bookingMatched: false }
    });

    const unknown = makeDeps();
    await processZoomWebhookEvent({ event: "meeting.started", payload: { object: { id: Number.NaN } } }, "production", unknown);
    expect(receipts(unknown.logSystem)[0]?.payload).toEqual({
      event: "meeting.started",
      meetingId: null,
      bookingMatched: false
    });

    const challenge = makeDeps();
    await processZoomWebhookEvent(
      { event: "endpoint.url_validation", payload: { plainToken: "secret-token" } },
      "production",
      challenge
    );
    const payload = receipts(challenge.logSystem)[0]?.payload;
    expect(payload).toEqual({
      event: "endpoint.url_validation",
      meetingId: null,
      bookingMatched: false
    });
    expect(JSON.stringify(payload)).not.toContain("secret-token");
  });

  it("logs the meeting id from the object or the payload, and whether a booking matched", async () => {
    const matched = makeDeps({
      handleMeetingEnded: vi.fn(async () => ({
        outcome: "applied",
        businessId: BIZ,
        bookingMatched: true
      }))
    });
    await processZoomWebhookEvent(
      { event: "meeting.ended", payload: { object: { id: "89 81 55", uuid: "u", host_id: "h" } } },
      "production",
      matched
    );
    expect(receipts(matched.logSystem)[0]).toMatchObject({
      businessId: BIZ,
      payload: { event: "meeting.ended", meetingId: "898155", bookingMatched: true }
    });

    const missed = makeDeps({
      handleMeetingEnded: vi.fn(async () => ({
        outcome: "no_booking",
        businessId: null,
        bookingMatched: false
      }))
    });
    await processZoomWebhookEvent(
      { event: "meeting.ended", payload: { id: 42, object: {} } },
      "production",
      missed
    );
    expect(receipts(missed.logSystem)[0]?.payload).toEqual({
      event: "meeting.ended",
      meetingId: "42",
      bookingMatched: false
    });

    const blank = makeDeps({
      handleMeetingEnded: vi.fn(async () => ({
        outcome: "unusable",
        businessId: null,
        bookingMatched: false
      }))
    });
    await processZoomWebhookEvent(
      { event: "meeting.ended", payload: { object: { id: "   " }, id: 99 } },
      "production",
      blank
    );
    expect(receipts(blank.logSystem)[0]?.payload.meetingId).toBeNull();

    const transcript = makeDeps();
    await processZoomWebhookEvent(transcriptBody(), "production", transcript);
    expect(receipts(transcript.logSystem)[0]).toMatchObject({
      businessId: BIZ,
      payload: { event: "recording.transcript_completed", meetingId: "1784344402882", bookingMatched: false }
    });
  });

  it("writes one receipt per deauthorized business, and one null row when none match", async () => {
    const BIZ2 = "33333333-3333-4333-8333-333333333333";
    const two = makeDeps({
      deauthBusinessIdsByZoomUserId: vi.fn(async () => [BIZ, BIZ2])
    });
    await processZoomWebhookEvent(
      { event: "app_deauthorized", payload: { user_id: "zu-1" } },
      "production",
      two
    );
    expect(receipts(two.logSystem).map((row) => row.businessId)).toEqual([BIZ, BIZ2]);

    const none = makeDeps();
    await processZoomWebhookEvent({ event: "app_deauthorized", payload: {} }, "production", none);
    expect(receipts(none.logSystem)).toEqual([
      expect.objectContaining({
        businessId: null,
        payload: { event: "app_deauthorized", meetingId: null, bookingMatched: false }
      })
    ]);
  });

  it("returns the handler result when the receipt log throws", async () => {
    const errorDeps = makeDeps({
      logSystem: vi.fn(async () => {
        throw new Error("log down");
      })
    });
    expect(await processZoomWebhookEvent({ event: "meeting.started" }, "production", errorDeps)).toEqual({
      kind: "ignored",
      event: "meeting.started"
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "zoom webhook: receipt log failed",
      expect.objectContaining({ error: "log down" })
    );

    const textDeps = makeDeps({
      logSystem: vi.fn(async () => {
        throw "log down";
      })
    });
    expect(await processZoomWebhookEvent(null, "production", textDeps)).toEqual({
      kind: "ignored",
      event: "unparseable"
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "zoom webhook: receipt log failed",
      expect.objectContaining({ error: "log down" })
    );
  });

  it("logs and rethrows when the handler throws", async () => {
    const deps = makeDeps({
      handleMeetingEnded: vi.fn(async () => {
        throw new Error("handler");
      })
    });
    await expect(
      processZoomWebhookEvent(
        { event: "meeting.ended", payload: { object: { id: 7 } } },
        "production",
        deps
      )
    ).rejects.toThrow("handler");
    expect(receipts(deps.logSystem)[0]).toMatchObject({
      businessId: null,
      payload: { event: "meeting.ended", meetingId: "7", bookingMatched: false }
    });
  });
});

