/**
 * Source pins for the DNC-tag send guard (NCPO brief, Dec 4 2026): every
 * outbound path honors the flag OR the tag, and the two reply paths stay
 * open.
 *
 * The ai-flow-worker is Deno-side and outside `npx tsc --noEmit` and the
 * vitest coverage gate, so these pins are the CI guard for the structural
 * claims, matching the style of
 * tests/ai-flows-customer-called-diversion.test.ts. The shared matcher and
 * lookups themselves have real unit tests in
 * tests/do-not-contact-tag-guard.test.ts, and the end-to-end behavior (no
 * send goes out) is pinned by the per-module tests.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
const originate = readFileSync(
  "supabase/functions/telnyx-voice-originate/index.ts",
  "utf8"
);
const missed = readFileSync(
  "supabase/functions/_shared/missed_call_autotext.ts",
  "utf8"
);
const inboundWorker = readFileSync(
  "supabase/functions/sms-inbound-worker/index.ts",
  "utf8"
);
const dashboardSend = readFileSync(
  "src/app/api/dashboard/messages/send/route.ts",
  "utf8"
);

/** The body of one named function, sliced off the next function. */
function fnBody(source: string, name: string): string {
  const start = source.indexOf(`async function ${name}`);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf("\nasync function ", start + 1);
  return source.slice(start, end === -1 ? undefined : end);
}

describe("flow send_whatsapp", () => {
  it("mirrors the send_sms DNC check, with the teammate exception", () => {
    const body = fnBody(worker, "sendWhatsAppStep");
    expect(body).toContain("isContactDoNotContact(supabase, run.business_id, toE164)");
    expect(body).toContain("!internalAgentSend");
    expect(body).toContain("DO_NOT_CONTACT_SKIP_REASON");
    // The check stands before the delivery fetch, never after it.
    const checkAt = body.indexOf("isContactDoNotContact(supabase, run.business_id, toE164)");
    const fetchAt = body.indexOf("fetch(`${appUrl}/api/internal/whatsapp-send`");
    expect(checkAt).toBeGreaterThan(-1);
    expect(fetchAt).toBeGreaterThan(-1);
    expect(checkAt).toBeLessThan(fetchAt);
  });
});

describe("flow send_email", () => {
  it("skips a lead-facing email to a tag-only contact", () => {
    const body = fnBody(worker, "sendEmailStep");
    expect(body).toContain("isContactEmailDoNotContact(supabase, run.business_id, action.to)");
    expect(body).toContain("DO_NOT_CONTACT_SKIP_REASON");
    // The gate is lead-facing only: teammate and owner mail still goes out.
    expect(body).toMatch(/isLeadEmail|leadFacing/);
  });

  it("the quiet-hours email fallback inside send_sms checks the email first", () => {
    const body = fnBody(worker, "sendSmsStep");
    const fallbackAt = body.indexOf("deliverFlowEmail(supabase, run, index, scope, {");
    expect(fallbackAt).toBeGreaterThan(-1);
    const window = body.slice(Math.max(0, fallbackAt - 1200), fallbackAt);
    expect(window).toContain("isContactEmailDoNotContact");
    expect(window).toContain("action.quiet.emailTo");
  });
});

describe("follow-up cadence", () => {
  it("ends the series for an email-only tag-only lead, not just a phone one", () => {
    const body = fnBody(worker, "followUpCadenceStep");
    expect(body).toContain("isContactEmailDoNotContact(supabase, run.business_id, email)");
  });
});

describe("share_document step", () => {
  it("checks the email variant before emailing a document link", () => {
    const body = fnBody(worker, "shareDocumentStep");
    expect(body).toContain("isContactEmailDoNotContact(supabase, run.business_id, action.to)");
    // The SMS leg rides sendSmsStep, which already gates on the phone.
    expect(body).toContain("sendSmsStep(supabase, run, index, scope, {");
  });
});

describe("warm_call dial", () => {
  it("runs callDialGuard on the lead before originating", () => {
    const body = fnBody(worker, "warmCallStep");
    expect(body).toContain("callDialGuard(supabase, {");
    expect(body).toContain("toE164: action.leadE164");
    const guardAt = body.indexOf("callDialGuard(supabase, {");
    const dialAt = body.indexOf("placeOutboundCall(supabaseUrl, bearer, {");
    expect(guardAt).toBeGreaterThan(-1);
    expect(dialAt).toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(dialAt);
  });
});

describe("telnyx-voice-originate", () => {
  it("runs callDialGuard on the resolved callee before dialing", () => {
    // This is the choke point for the scheduled outbound_call sweep, the
    // dashboard Place call route, and MCP place_call: none of them knows
    // the callee, so none of them can guard at the caller.
    expect(originate).toContain("callDialGuard(supabase, {");
    const guardAt = originate.indexOf("callDialGuard(supabase, {");
    // The dial that matters is the main-flow one, after the guard: the
    // warm-owner dial lives earlier in the file (it rings the OWNER).
    const dialAt = originate.indexOf("telnyxDialCall(apiKey, {", guardAt);
    expect(guardAt).toBeGreaterThan(-1);
    expect(dialAt).toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(dialAt);
    // The warm-call branch dials the OWNER, never the lead: no guard there.
    const warmAt = originate.indexOf("originateWarmOwner(supabase, apiKey, businessId, flowId, warmReq)");
    expect(warmAt).toBeGreaterThan(-1);
    expect(guardAt).toBeGreaterThan(warmAt);
  });

  it("refuses a guarded callee without dialing", () => {
    // The refusal carries the guard's reason (do_not_contact for a flagged
    // or tagged callee; the guard's own tests pin that value) and
    // dialed:false, so a scheduled caller may safely retry the occurrence.
    expect(originate).toContain("error: guard.reason");
    expect(originate).toContain("reason: guard.reason");
    expect(originate).toContain("dialed: false");
  });
});

describe("missed-call autotext", () => {
  it("checks the shared DNC lookup next to the opt-out check", () => {
    expect(missed).toContain("isContactDoNotContact(supabase, opts.businessId, caller)");
    expect(missed).toContain('"do_not_contact"');
    const dncAt = missed.indexOf("isContactDoNotContact(supabase, opts.businessId, caller)");
    // The dedup claim is the RPC call, not the header comment that names it.
    const claimAt = missed.indexOf("try_mark_missed_call_autotext", dncAt);
    expect(dncAt).toBeGreaterThan(-1);
    expect(claimAt).toBeGreaterThan(-1);
    expect(dncAt).toBeLessThan(claimAt);
  });
});

describe("unchanged: replies and owner-typed sends", () => {
  it("the AI reply to an inbound text is never gated on the flag or the tag", () => {
    expect(inboundWorker).not.toContain("isContactDoNotContact");
    expect(inboundWorker).not.toContain("tagsHaveDncTag");
  });

  it("the owner-typed dashboard send is never gated on the flag or the tag", () => {
    expect(dashboardSend).not.toContain("isContactDoNotContact");
    expect(dashboardSend).not.toContain("checkDoNotContactByPhone");
    expect(dashboardSend).not.toContain("tagsHaveDncTag");
  });
});
