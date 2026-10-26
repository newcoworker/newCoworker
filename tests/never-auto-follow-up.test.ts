import { describe, expect, it } from "vitest";
import {
  readNeverAutoFollowUp,
  setNeverAutoFollowUp
} from "@/lib/contacts/never-auto-follow-up";

const BIZ = "11111111-1111-4111-8111-111111111111";
const PHONE = "+14805550100";

function client(result: { data: unknown; error: { message: string } | null }, boom?: unknown) {
  const builder: Record<string, unknown> = {};
  for (const m of ["select", "update", "eq"]) builder[m] = () => builder;
  builder.maybeSingle = async () => {
    if (boom) throw boom;
    return result;
  };
  builder.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
    if (boom) return Promise.reject(boom).then(resolve, reject);
    return Promise.resolve(result).then(resolve, reject);
  };
  return { from: () => builder };
}

describe("readNeverAutoFollowUp", () => {
  it("reads the flag and fails closed", async () => {
    expect(await readNeverAutoFollowUp(client({ data: { never_auto_follow_up: true }, error: null }), BIZ, PHONE)).toBe(true);
    expect(await readNeverAutoFollowUp(client({ data: { never_auto_follow_up: false }, error: null }), BIZ, PHONE)).toBe(false);
    expect(await readNeverAutoFollowUp(client({ data: null, error: null }), BIZ, PHONE)).toBeNull();
    expect(await readNeverAutoFollowUp(client({ data: null, error: { message: "no" } }), BIZ, PHONE)).toBeNull();
    expect(await readNeverAutoFollowUp(client({ data: null, error: null }, new Error("down")), BIZ, PHONE)).toBeNull();
    expect(await readNeverAutoFollowUp(client({ data: null, error: null }), BIZ, "not-a-phone")).toBeNull();
  });
});

describe("setNeverAutoFollowUp", () => {
  it("writes only when the row comes back with the new value", async () => {
    expect(
      await setNeverAutoFollowUp(
        client({ data: [{ customer_e164: PHONE, never_auto_follow_up: true }], error: null }),
        BIZ,
        PHONE,
        true
      )
    ).toEqual({ ok: true });
    expect(
      await setNeverAutoFollowUp(
        client({ data: { customer_e164: PHONE, never_auto_follow_up: false }, error: null }),
        BIZ,
        PHONE,
        false
      )
    ).toEqual({ ok: true });
    expect(
      await setNeverAutoFollowUp(client({ data: [], error: null }), BIZ, PHONE, true)
    ).toEqual({ ok: false, reason: "not_found" });
    expect(
      await setNeverAutoFollowUp(client({ data: null, error: null }), BIZ, PHONE, true)
    ).toEqual({ ok: false, reason: "not_found" });
    expect(
      await setNeverAutoFollowUp(
        client({ data: [{ never_auto_follow_up: false }], error: null }),
        BIZ,
        PHONE,
        true
      )
    ).toEqual({ ok: false, reason: "write_failed" });
    expect(
      await setNeverAutoFollowUp(client({ data: null, error: { message: "no" } }), BIZ, PHONE, true)
    ).toEqual({ ok: false, reason: "write_failed" });
    expect(
      await setNeverAutoFollowUp(client({ data: null, error: null }, new Error("down")), BIZ, PHONE, true)
    ).toEqual({ ok: false, reason: "write_failed" });
    expect(await setNeverAutoFollowUp(client({ data: null, error: null }), BIZ, "x", true)).toEqual({
      ok: false,
      reason: "bad_phone"
    });
  });
});
