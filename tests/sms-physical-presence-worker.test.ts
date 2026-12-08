import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The SMS worker's presence-guard wiring, pinned by reading the source:
 * the worker is Deno-side and has no direct invocation harness, so the
 * wiring pins live here, same shape as
 * tests/owner-sms-known-zone-lockstep.test.ts.
 *
 * Brief 4, fix 2: the pre-turn booking read goes stale when the model
 * books during the turn (calendar_book_appointment), so the guard call
 * site re-reads the booking line once when the reply claims a visit.
 * Brief 4, fix 5: fetchTeamFirstNames also reads the business's
 * owner_name, so a solo owner who is not on the roster is still a named
 * person to the guard.
 */
const ROOT = join(__dirname, "..");
const WORKER = readFileSync(
  join(ROOT, "supabase/functions/sms-inbound-worker/index.ts"),
  "utf8"
);

/** Source between two markers, so the assertion reads the block it means. */
function sliceBetween(src: string, start: string, end: string): string {
  const from = src.indexOf(start);
  expect(from, `marker not found: ${start}`).toBeGreaterThan(-1);
  const to = src.indexOf(end, from + start.length);
  expect(to, `marker not found: ${end}`).toBeGreaterThan(-1);
  return src.slice(from, to);
}

describe("presence guard: the worker re-reads a stale pre-turn booking (brief 4, fix 2)", () => {
  it("re-reads the booking line at the guard call site, gated on a visit claim", () => {
    // The guard call sits in the `if (!isStaff)` block after
    // gsmSafeSmsText. The re-read lives between the person-names fetch
    // and the guardLeadOutboundSms call: only when the pre-turn read
    // said no booking and the reply itself claims a visit, so the
    // common no-booking turn pays no second round-trip. The names are
    // fetched whenever no booking is known (hasUpcomingBooking !==
    // true), so an unknown booking state still gets its names checked
    // rather than only a known false.
    const block = sliceBetween(
      WORKER,
      "const personNames =\n        hasUpcomingBooking !== true",
      "const guarded = await guardLeadOutboundSms(supabase, {"
    );
    expect(block).toContain("hasUpcomingBooking !== true");
    expect(block).toContain("smsBodyPhysicalPresenceClaim(reply");
    expect(block).toContain("fetchContactBookingLine(job.business_id, fromE164, knownZone)");
    expect(block).toContain("hasUpcomingBookingFromStatus(fresh.status)");
  });

  it("the re-read result replaces the stale pre-turn value in the guard call", () => {
    const block = sliceBetween(
      WORKER,
      "const guarded = await guardLeadOutboundSms(supabase, {",
      "});"
    );
    expect(block).toContain("hasUpcomingBooking: effectiveBooking ?? undefined");
  });
});

describe("presence guard: fetchTeamFirstNames also reads the owner name (brief 4, fix 5)", () => {
  it("reads businesses.owner_name first name alongside the roster", () => {
    const fn = sliceBetween(
      WORKER,
      "async function fetchTeamFirstNames(",
      "\n}\n"
    );
    expect(fn).toContain('.from("businesses")');
    expect(fn).toContain("owner_name");
  });
});

describe("presence guard: fetchContactBookingLine answers unknown on success-shaped misses (brief 6)", () => {
  // fetchContactBookingLine is Deno-side, so these pins read the source
  // like the brief 4 pins above. Both malformed cases flow through the
  // same status fallback: a body that fails to parse leaves payload null
  // (status undefined), and a parsed body with no data.status leaves
  // status undefined too. Either way the answer must be "unknown", the
  // same as thrown fetches and non-OK responses: hasUpcomingBookingFromStatus
  // maps null to false (known no-booking), which would let the guard refuse
  // a real in-person appointment as a phantom visit.
  const fn = () =>
    sliceBetween(
      WORKER,
      "async function fetchContactBookingLine(",
      "\n/**\n * CONNECTED MAILBOXES line"
    );

  it("a 200 whose body fails to parse answers unknown", () => {
    const body = fn();
    expect(body).toContain("res.json().catch(() => null)");
    expect(body).toContain(
      'status: typeof status === "string" && status.trim() ? status.trim() : "unknown"'
    );
  });

  it("a 200 with no data.status answers unknown", () => {
    expect(fn()).toContain(
      'status: typeof status === "string" && status.trim() ? status.trim() : "unknown"'
    );
  });
});
