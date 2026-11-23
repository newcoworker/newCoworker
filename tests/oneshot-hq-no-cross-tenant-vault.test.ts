import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * On Jul 16 2026 the HQ onboarding one-shot seeded HQ's soul.md, memory.md,
 * and website.md from the Residency Pilot tenant's vault (7e2b9d4a). A new
 * tenant must never inherit another tenant's soul or personality file: the
 * copy path was removed from the script, and this test makes it
 * uncommittable again. It reads the script as text (the script is
 * top-level executable, so it cannot be imported) and asserts on the
 * structure that made the copy possible.
 */

const ROOT = join(__dirname, "..");
const SCRIPT = join(ROOT, "scripts/oneshot/onboard-hq-tenant.ts");
const HQ_BUSINESS_ID = "8f3a5c21-7e94-4b6a-9d02-c4e8b1f6a37d";
const RESIDENCY_PILOT_ID = "7e2b9d4a-1f3c-4e5d-9a6b-8c7d0e1f2a3b";

function scriptText(): string {
  return readFileSync(SCRIPT, "utf8");
}

describe("onboard-hq-tenant: no cross-tenant vault copy", () => {
  it("never names the Residency Pilot tenant as a vault source", () => {
    const text = scriptText();
    expect(text).not.toContain(RESIDENCY_PILOT_ID);
    expect(text).not.toContain("WEBCHAT_VAULT_SOURCE_BUSINESS_ID");
    expect(text).not.toContain("sourceConfig");
  });

  it("reads business configs only for the HQ business itself", () => {
    const text = scriptText();
    const calls = [...text.matchAll(/getBusinessConfig\(([^)]*)\)/g)].map((m) => m[1].trim());
    expect(calls.length).toBeGreaterThan(0);
    for (const arg of calls) {
      // The first argument is the business id; a second argument, when
      // present, is the shared db client, not another tenant.
      expect(arg.split(",")[0].trim()).toBe("HQ_BUSINESS_ID");
    }
  });

  it("never writes another tenant's soul or memory into HQ's vault", () => {
    const text = scriptText();
    expect(text).not.toMatch(/soul_md:\s*sourceConfig/);
    expect(text).not.toMatch(/memory_md:\s*`\$\{sourceConfig/);
    expect(text).not.toMatch(/website_md:\s*sourceConfig/);
  });

  it("still seeds HQ's own identity and appends HQ's own demo appendix", () => {
    const text = scriptText();
    expect(text).toContain("HQ_IDENTITY_MD");
    expect(text).toContain("HQ_DEMO_MEMORY_APPENDIX");
    expect(text).toContain(HQ_BUSINESS_ID);
  });
});
