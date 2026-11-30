import { describe, expect, it } from "vitest";

import { rowboatProjectLabel, tenantHostLabel } from "@/lib/tenant-host";
import {
  rowboatProjectLabel as edgeRowboatProjectLabel,
  tenantHostLabel as edgeTenantHostLabel
} from "../supabase/functions/_shared/tenant_host";

/**
 * The tenant-host label is the request-forgery barrier for every per-tenant
 * host template (render-<id>, <id>.newcoworker.com, data-<id>): a business id
 * that is not a UUID never reaches a hostname. The Deno edge copy in
 * supabase/functions/_shared/tenant_host.ts mirrors src/lib/tenant-host.ts
 * because the edge runtime cannot import `@/lib/*`; this file pins both
 * copies to the same answers, like tests/residency-edge-lockstep.test.ts
 * does for the residency URL builders.
 */
const VALID = "11111111-2222-4333-8444-555555555555";

const INVALID_IDS = [
  "evil.example/x#",
  "a.b",
  "",
  `${VALID}\n`,
  ` ${VALID}`,
  "11111111-2222-0333-0444-555555555555",
  "11111111-2222-9333-8444-555555555555",
  "11111111-2222-4333-0444-555555555555",
  "11111111-2222-4333-8444-55555555555",
  "11111111222243338444555555555555"
];

describe("tenantHostLabel", () => {
  it("returns the UUID unchanged, encodeURIComponent is identity on UUID characters", () => {
    expect(tenantHostLabel(VALID)).toBe(VALID);
  });

  it("accepts the same UUIDs zod accepts, including nil, max, and uppercase", () => {
    for (const id of [
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
      "AAAAAAAA-2222-4333-8444-555555555555",
      "11111111-2222-1333-8444-555555555555",
      "11111111-2222-8333-b444-555555555555"
    ]) {
      expect(tenantHostLabel(id)).toBe(id);
    }
  });

  it("throws on anything that is not a UUID", () => {
    for (const id of INVALID_IDS) {
      expect(() => tenantHostLabel(id)).toThrow(/expected a UUID/);
    }
  });

  it("agrees with the edge mirror on valid and invalid ids", () => {
    for (const id of [VALID, ...INVALID_IDS]) {
      let src: string | null = null;
      let srcError: unknown = null;
      try {
        src = tenantHostLabel(id);
      } catch (err) {
        srcError = err;
      }
      let edge: string | null = null;
      let edgeError: unknown = null;
      try {
        edge = edgeTenantHostLabel(id);
      } catch (err) {
        edgeError = err;
      }
      expect(edge).toBe(src);
      expect(edgeError instanceof Error).toBe(srcError instanceof Error);
    }
  });
});

describe("rowboatProjectLabel", () => {
  it("returns a plain project id unchanged and encodes what encodeURIComponent encodes", () => {
    expect(rowboatProjectLabel("proj-42")).toBe("proj-42");
    expect(rowboatProjectLabel("a+b")).toBe("a%2Bb");
  });

  it("refuses an empty id or one containing / ? # @ or whitespace", () => {
    for (const id of ["", "a/b", "a?b", "a#b", "a@b", "a b", "a\tb", "a\nb"]) {
      expect(() => rowboatProjectLabel(id)).toThrow(/project id/);
    }
  });

  it("agrees with the edge mirror on valid and invalid ids", () => {
    for (const id of ["proj-42", "a+b", "", "a/b", "a?b", "a#b", "a@b", "a b"]) {
      let src: string | null = null;
      let srcError: unknown = null;
      try {
        src = rowboatProjectLabel(id);
      } catch (err) {
        srcError = err;
      }
      let edge: string | null = null;
      let edgeError: unknown = null;
      try {
        edge = edgeRowboatProjectLabel(id);
      } catch (err) {
        edgeError = err;
      }
      expect(edge).toBe(src);
      expect(edgeError instanceof Error).toBe(srcError instanceof Error);
    }
  });
});
