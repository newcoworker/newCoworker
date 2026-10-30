// Tests for the PoC send_sms dispatcher (vps/aiflow-worker/src/send-sms-dispatch.mts).
//
// Run from the repo root (Node 24, no dependencies, built-in node:test):
//   node --test vps/aiflow-worker/src/send-sms-dispatch.test.mts
//
// The mock fetch captures the exact Telnyx request so parity with the central
// worker can be asserted without touching a real carrier. No test here sends
// a real SMS, reads production data, or needs credentials.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dispatchSendSms, planSendSmsStep } from "./send-sms-dispatch.mts";

type CapturedCall = { url: string; init: { method?: string; headers?: unknown; body?: string } };

function mockFetchFactory(calls: CapturedCall[], status = 201) {
  return async (url: string, init: Record<string, unknown>) => {
    calls.push({ url, init: init as CapturedCall["init"] });
    return new Response(
      JSON.stringify({ data: { id: "mock-msg-id", to: [{ phone_number: "+16023131823", status: "queued" }] } }),
      { status, headers: { "content-type": "application/json" } }
    );
  };
}

const DEPS = {
  telnyxApiKey: "test-key",
  messagingProfileId: "test-profile",
};

describe("planSendSmsStep parity with the central worker", () => {
  it("renders templates and validates the recipient via the shared planner", () => {
    const planned = planSendSmsStep(
      { id: "s1", type: "send_sms", to: "+16023131823", body: "Hi {{vars.name}}, welcome!" },
      { vars: { name: "Test" } }
    );
    assert.equal(planned.ok, true);
    if (planned.ok) {
      assert.equal(planned.action.kind, "send_sms");
      if (planned.action.kind === "send_sms") {
        assert.equal(planned.action.to, "+16023131823");
        assert.equal(planned.action.body, "Hi Test, welcome!");
      }
    }
  });

  it("rejects a fictional 555 number the same way the central worker does", () => {
    const planned = planSendSmsStep(
      { id: "s1", type: "send_sms", to: "+15551234567", body: "Hi" },
      { vars: {} }
    );
    assert.equal(planned.ok, false);
    if (!planned.ok) {
      assert.match(planned.error, /not a valid phone number/);
    }
  });
});

describe("dispatchSendSms", () => {
  it("sends the exact Telnyx request the central worker sends", async () => {
    const calls: CapturedCall[] = [];
    const outcome = await dispatchSendSms(
      { kind: "send_sms", to: "+16023131823", body: "Hi Test, welcome!" },
      { ...DEPS, fetchImpl: mockFetchFactory(calls) as typeof fetch }
    );
    assert.equal(outcome.kind, "ok");
    if (outcome.kind === "ok") {
      assert.equal(outcome.result.messageId, "mock-msg-id");
    }
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.telnyx.com/v2/messages");
    const body = JSON.parse(calls[0].init.body ?? "{}") as Record<string, unknown>;
    assert.equal(body.to, "+16023131823");
    assert.equal(body.text, "Hi Test, welcome!");
    assert.equal(body.messaging_profile_id, "test-profile");
    assert.equal("from" in body, false, "no from key when no dedicated sender is configured");
  });

  it("short-circuits on skipReason without calling Telnyx", async () => {
    const calls: CapturedCall[] = [];
    const outcome = await dispatchSendSms(
      { kind: "send_sms", to: "", body: "Hi", skipReason: "no_phone" },
      { ...DEPS, fetchImpl: mockFetchFactory(calls) as typeof fetch }
    );
    assert.equal(outcome.kind, "ok");
    if (outcome.kind === "ok") {
      assert.equal(outcome.skipped, true);
      assert.equal(outcome.result.skipped, "no_phone");
    }
    assert.equal(calls.length, 0);
  });

  it("fails a malformed +1 number without a carrier round-trip", async () => {
    const calls: CapturedCall[] = [];
    const outcome = await dispatchSendSms(
      { kind: "send_sms", to: "+1123", body: "Hi" },
      { ...DEPS, fetchImpl: mockFetchFactory(calls) as typeof fetch }
    );
    assert.equal(outcome.kind, "fail");
    if (outcome.kind === "fail") {
      assert.match(outcome.error, /needs exactly 10 more digits/);
    }
    assert.equal(calls.length, 0);
  });

  it("fails a malformed +52 number without a carrier round-trip", async () => {
    const calls: CapturedCall[] = [];
    const outcome = await dispatchSendSms(
      { kind: "send_sms", to: "+52123", body: "Hi" },
      { ...DEPS, fetchImpl: mockFetchFactory(calls) as typeof fetch }
    );
    assert.equal(outcome.kind, "fail");
    if (outcome.kind === "fail") {
      assert.match(outcome.error, /needs exactly 10 national digits/);
    }
    assert.equal(calls.length, 0);
  });

  it("reports a Telnyx failure as a fail outcome", async () => {
    const calls: CapturedCall[] = [];
    const failingFetch = async (url: string, init: Record<string, unknown>) => {
      calls.push({ url, init: init as CapturedCall["init"] });
      return new Response(JSON.stringify({ errors: [{ code: "40001", detail: "bad request" }] }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    };
    const outcome = await dispatchSendSms(
      { kind: "send_sms", to: "+16023131823", body: "Hi" },
      { ...DEPS, fetchImpl: failingFetch as typeof fetch }
    );
    assert.equal(outcome.kind, "fail");
    assert.equal(calls.length, 1);
  });

  it("refuses roster/ref sends until Phase 2 implements them", async () => {
    const calls: CapturedCall[] = [];
    const outcome = await dispatchSendSms(
      { kind: "send_sms", to: "", body: "Hi {{agent.first_name}}", toAgentName: "Dave" },
      { ...DEPS, fetchImpl: mockFetchFactory(calls) as typeof fetch }
    );
    assert.equal(outcome.kind, "fail");
    assert.equal(calls.length, 0);
  });
});
