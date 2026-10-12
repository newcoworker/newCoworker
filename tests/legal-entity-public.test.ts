/**
 * The public site has to name the Arizona Corporation Commission record
 * exactly, so a third party can match the company without guessing which
 * spelling is the legal one. The product name keeps its space. The
 * registered name does not.
 *
 * /terms and /privacy are English-only binding text (LegalPage shows a
 * notice on other locales). The footer is shared chrome, so every locale
 * prints the same proper noun and the same street address.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LEGAL_ENTITY_ADDRESS, LEGAL_ENTITY_NAME } from "@/lib/legal/entity";

const ROOT = join(import.meta.dirname, "..");

const REGISTERED_NAME = "Newcoworker LLC"; // pragma: allowlist secret
const REGISTERED_ADDRESS = "7832 East Leland Circle, Mesa, AZ 85207";

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), "utf8");
}

function section(source: string, title: string): string {
  const start = source.indexOf(`title="${title}"`);
  expect(start).toBeGreaterThan(-1);
  return source.slice(start);
}

describe("public legal entity", () => {
  it("uses the Arizona Corporation Commission registered name and address", () => {
    expect(LEGAL_ENTITY_NAME).toBe(REGISTERED_NAME);
    expect(LEGAL_ENTITY_ADDRESS).toBe(REGISTERED_ADDRESS);
  });

  it("prints the entity and address in the site footer for every locale", () => {
    const footer = read("src/components/marketing/MarketingFooter.tsx");
    const address = footer.slice(footer.indexOf("<address"), footer.indexOf("</address>"));
    expect(address.startsWith("<address")).toBe(true);
    expect(address).toContain("{LEGAL_ENTITY_NAME}");
    expect(address).toContain("{LEGAL_ENTITY_ADDRESS}");
    // Same component on /es. The block is not hidden for a locale.
    expect(address).not.toContain("locale");
  });

  it("names the registered entity as the contracting party on /terms and lists the address under Contact", () => {
    const terms = read("src/app/(marketing)/terms/page.tsx");
    const spacedProduct = "New" + " Coworker";
    const party = terms.match(/between you and \{LEGAL_ENTITY_NAME\}/g);
    expect(party).toHaveLength(2);
    expect(terms).not.toContain(`between you and ${spacedProduct}`);

    const contact = section(terms, "19. Contact");
    expect(contact).toContain("{LEGAL_ENTITY_NAME}");
    expect(contact).toContain("{LEGAL_ENTITY_ADDRESS}");
  });

  it("lists the entity and address in the privacy Contact Us section", () => {
    const privacy = read("src/app/(marketing)/privacy/page.tsx");
    const contact = section(privacy, "18. Contact Us");
    expect(contact).toContain("{LEGAL_ENTITY_NAME}");
    expect(contact).toContain("{LEGAL_ENTITY_ADDRESS}");
  });
});
