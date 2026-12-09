/**
 * Minimal fake of the Next.js platform app for worker→app bridge calls made
 * by the served ai-flow-worker. The suite points the worker's
 * AIFLOW_PLATFORM_URL at this server (bound on 0.0.0.0 so the edge runtime
 * container can reach it, same host-gateway mechanics as fake-rowboat).
 *
 * Endpoints:
 *   - POST /api/internal/aiflow-booking-precheck, scripted per test (FIFO):
 *     answer `{ booked }` in the route's success envelope, an HTTP error
 *     status, or calendarUnread. Unscripted calls answer booked:false so
 *     unrelated scenarios never hang on this gate. The suite starts one
 *     server for every file (fake-app-setup.ts). A second startFakeApp in
 *     the same process reuses it: a refused connection is an unread
 *     calendar, and the worker would otherwise hold the send for 30 minutes.
 *   - POST /api/internal/contact-booking-context, scripted per test (FIFO):
 *     answer `{ line }` in the route's success envelope so the
 *     sms-inbound-worker's booking-status preamble line is assertable on the
 *     Rowboat wire. Unscripted calls answer line:null (no booking context).
 *   - POST /v2/messages, a Telnyx /v2/messages stand-in (the suite points
 *     the worker's TELNYX_API_BASE here): records the send and answers with
 *     a fresh message id, so the reply pipeline's DELIVERED body (e.g. the
 *     short-linked text) is assertable end to end. The Telnyx
 *     Idempotency-Key header is recorded per send, so a retried forward or
 *     alert can prove it replayed with the same key. scriptTelnyxError
 *     fails the NEXT send(s) with an HTTP status instead, so a release /
 *     retry lifecycle is assertable without a real carrier rejection.
 *   - POST /emails, a Resend /emails stand-in (the suite points the worker's
 *     RESEND_API_BASE here): records the send and answers with a fresh id,
 *     so a flow email's DELIVERED recipient/subject/body is assertable.
 *   - POST /v<version>/<phone_number_id>/messages, a Meta Graph stand-in
 *     for WhatsApp Cloud API template sends (the knowledge-contradiction
 *     alert suite routes graph.facebook.com here with a fetch stub):
 *     records the send and answers with a fresh wamid, so the owner-alert
 *     template name, recipient, and body params are assertable end to end.
 *   - POST /api/internal/aiflow-email-poll / aiflow-calendar-poll, the
 *     worker kicks these fire-and-forget every tick once AIFLOW_PLATFORM_URL
 *     is set; answered 200 so the logs stay quiet.
 */
import { createServer, type Server } from "node:http";

export type RecordedPrecheckCall = {
  authorization: string | null;
  body: { businessId?: string; runId?: string };
};

export type RecordedBookingContextCall = {
  authorization: string | null;
  body: { businessId?: string; phone?: string; timezone?: string | null };
};

export type RecordedTelnyxSend = {
  authorization: string | null;
  idempotencyKey: string | null;
  body: { to?: string; from?: string; text?: string; messaging_profile_id?: string };
};

export type RecordedResendSend = {
  authorization: string | null;
  idempotencyKey: string | null;
  body: { to?: string | string[]; from?: string; subject?: string; text?: string };
};

export type RecordedMetaWhatsAppSend = {
  authorization: string | null;
  phoneNumberId: string;
  body: {
    to?: string;
    type?: string;
    template?: {
      name?: string;
      language?: { code?: string };
      components?: Array<{
        type?: string;
        parameters?: Array<{ type?: string; text?: string }>;
      }>;
    };
  };
};

export type FakeApp = {
  port: number;
  precheckCalls: RecordedPrecheckCall[];
  bookingContextCalls: RecordedBookingContextCall[];
  telnyxSends: RecordedTelnyxSend[];
  resendSends: RecordedResendSend[];
  metaWhatsAppSends: RecordedMetaWhatsAppSend[];
  /** Queue the NEXT precheck answer (FIFO). Pass calendarUnread to hold the send. */
  scriptPrecheck(booked: boolean, calendarUnread?: boolean): void;
  /** Queue an HTTP failure for the NEXT precheck call (FIFO, shared queue). */
  scriptPrecheckError(status: number): void;
  /** Queue the NEXT booking-context answer (FIFO, its own queue). */
  scriptBookingContext(line: string | null): void;
  /** Fail the NEXT Telnyx send(s) with an HTTP status (FIFO, its own queue). */
  scriptTelnyxError(status: number): void;
  pendingScripts(): number;
  clearScript(): void;
  close(): Promise<void>;
};

/** Fixed port so CI can precompute the container-reachable URL. */
export const FAKE_APP_PORT = Number(process.env.ITEST_FAKE_APP_PORT ?? 8978);

type Scripted = { booked: boolean; calendarUnread?: boolean } | { status: number };

/**
 * One listener per process. close() drops it so the next start can bind.
 * A second close (the setup file and a test file both close) is a no-op,
 * and it must not clear a newer listener that already replaced this one.
 */
let opening: Promise<FakeApp> | null = null;
let generation = 0;

export function startFakeApp(port = FAKE_APP_PORT): Promise<FakeApp> {
  if (!opening) {
    const gen = ++generation;
    const release = () => {
      if (generation === gen) opening = null;
    };
    opening = openFakeApp(port, release).catch((err: unknown) => {
      release();
      throw err;
    });
  }
  return opening.then((app) => {
    if (app.port !== port) {
      throw new Error(`fake app already listening on ${app.port}, not ${port}`);
    }
    return app;
  });
}

async function openFakeApp(port: number, release: () => void): Promise<FakeApp> {
  const precheckCalls: RecordedPrecheckCall[] = [];
  const scripted: Scripted[] = [];
  const bookingContextCalls: RecordedBookingContextCall[] = [];
  const bookingContextScripted: Array<string | null> = [];
  const telnyxSends: RecordedTelnyxSend[] = [];
  const telnyxScripted: Array<{ status: number }> = [];
  const resendSends: RecordedResendSend[] = [];
  const metaWhatsAppSends: RecordedMetaWhatsAppSend[] = [];

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const answer = (status: number, payload: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.method !== "POST") return answer(200, { ok: true });
      if (req.url === "/api/internal/aiflow-booking-precheck") {
        let body: RecordedPrecheckCall["body"] = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return answer(400, { ok: false });
        }
        precheckCalls.push({ authorization: req.headers.authorization ?? null, body });
        const next = scripted.shift() ?? { booked: false };
        if ("status" in next) {
          return answer(next.status, { ok: false, error: { code: "INTERNAL_SERVER_ERROR" } });
        }
        return answer(200, {
          ok: true,
          data: {
            booked: next.booked,
            jumpedRuns: 0,
            reason: next.booked ? "booked" : "no_booking_found",
            ...(next.calendarUnread ? { calendarUnread: true } : {})
          }
        });
      }
      if (req.url === "/api/internal/contact-booking-context") {
        let body: RecordedBookingContextCall["body"] = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return answer(400, { ok: false });
        }
        bookingContextCalls.push({ authorization: req.headers.authorization ?? null, body });
        const line = bookingContextScripted.length > 0 ? bookingContextScripted.shift()! : null;
        return answer(200, { ok: true, data: { line } });
      }
      if (req.url === "/v2/messages") {
        let body: RecordedTelnyxSend["body"] = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return answer(400, { errors: [{ detail: "bad json" }] });
        }
        const idem = req.headers["idempotency-key"];
        telnyxSends.push({
          authorization: req.headers.authorization ?? null,
          idempotencyKey: Array.isArray(idem) ? idem[0] ?? null : idem ?? null,
          body
        });
        const failure = telnyxScripted.shift();
        if (failure) {
          return answer(failure.status, {
            errors: [{ detail: "scripted telnyx failure" }]
          });
        }
        return answer(200, { data: { id: `fake-tx-${telnyxSends.length}` } });
      }
      if (req.url === "/emails") {
        let body: RecordedResendSend["body"] = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return answer(400, { message: "bad json" });
        }
        const idem = req.headers["idempotency-key"];
        resendSends.push({
          authorization: req.headers.authorization ?? null,
          idempotencyKey: Array.isArray(idem) ? idem[0] ?? null : idem ?? null,
          body
        });
        return answer(200, { id: `fake-email-${resendSends.length}` });
      }
      const metaMatch = req.url?.match(/^\/v\d+\.\d+\/([^/]+)\/messages$/);
      if (metaMatch) {
        let body: RecordedMetaWhatsAppSend["body"] = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return answer(400, { error: { message: "bad json" } });
        }
        metaWhatsAppSends.push({
          authorization: req.headers.authorization ?? null,
          phoneNumberId: metaMatch[1] ?? "",
          body
        });
        return answer(200, { messages: [{ id: `wamid.fake-${metaWhatsAppSends.length}` }] });
      }
      // Poll kicks and anything else the worker fires at the platform.
      return answer(200, { ok: true, data: {} });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    // 0.0.0.0: the caller is the supabase edge-runtime CONTAINER.
    server.listen(port, "0.0.0.0", resolve);
  });

  let closed = false;
  return {
    port,
    precheckCalls,
    bookingContextCalls,
    telnyxSends,
    resendSends,
    metaWhatsAppSends,
    scriptPrecheck: (booked: boolean, calendarUnread = false) => {
      scripted.push({ booked, calendarUnread });
    },
    scriptPrecheckError: (status: number) => {
      scripted.push({ status });
    },
    scriptBookingContext: (line: string | null) => {
      bookingContextScripted.push(line);
    },
    scriptTelnyxError: (status: number) => {
      telnyxScripted.push({ status });
    },
    pendingScripts: () => scripted.length + bookingContextScripted.length + telnyxScripted.length,
    clearScript: () => {
      scripted.length = 0;
      bookingContextScripted.length = 0;
      telnyxScripted.length = 0;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        if (closed) {
          resolve();
          return;
        }
        closed = true;
        release();
        // The edge runtime keeps a socket open after the tests finish.
        // server.close() waits for that socket, and afterAll then hits the
        // 60s hook timeout even though every test already passed.
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}
