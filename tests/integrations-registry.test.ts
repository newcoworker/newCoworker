import { describe, expect, it } from "vitest";
import {
  INTEGRATION_CATEGORIES,
  INTEGRATIONS,
  getIntegration,
  retiredIntegrationHref
} from "@/lib/integrations/registry";

describe("integrations registry", () => {
  it("resolves every registered slug and rejects unknown ones", () => {
    for (const def of INTEGRATIONS) {
      expect(getIntegration(def.slug)).toBe(def);
    }
    expect(getIntegration("not-a-real-integration")).toBeNull();
    expect(getIntegration("")).toBeNull();
  });

  it("has unique slugs and only known categories", () => {
    const slugs = INTEGRATIONS.map((i) => i.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const def of INTEGRATIONS) {
      expect(INTEGRATION_CATEGORIES).toContain(def.category);
    }
  });

  it("keeps Google and Microsoft 365, and sends the retired Nango tile to the hub", () => {
    const workspaceSection = INTEGRATIONS.filter((i) => i.category === "Workspace").map(
      (i) => i.slug
    );
    expect(workspaceSection).toContain("google");
    expect(workspaceSection).toContain("microsoft");
    // The old "Other 3rd Party Connections" tile (slug `workspace`) started
    // Nango Connect. It is off the directory, and a bookmark to its URL
    // goes back to the hub.
    expect(workspaceSection).not.toContain("workspace");
    expect(INTEGRATIONS.map((i) => i.name)).not.toContain("Other 3rd Party Connections");
    expect(getIntegration("workspace")).toBeNull();
    expect(retiredIntegrationHref("workspace")).toBe("/dashboard/integrations");
    expect(retiredIntegrationHref("microsoft")).toBeNull();
    expect(retiredIntegrationHref("not-a-real-integration")).toBeNull();
    expect(getIntegration("chatgpt")?.benefit).toContain("place a call");
    expect(getIntegration("ageless")?.category).toBe("Lead sources");
    expect(getIntegration("ageless")?.benefit).toContain("Ageless AI");
  });

  it("marks only the API-key surface as owner-only", () => {
    const ownerOnly = INTEGRATIONS.filter((i) => i.ownerOnly).map((i) => i.slug);
    expect(ownerOnly).toEqual(["zapier-api"]);
  });
});
