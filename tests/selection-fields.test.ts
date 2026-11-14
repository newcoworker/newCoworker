import { describe, expect, it } from "vitest";
import {
  boundedBusinessTypeField,
  persistedBusinessTypeString,
  persistedCrmString
} from "@/lib/onboarding/selectionFields";

describe("persisted selection zod fields", () => {
  it("trims industry and CRM strings and resolves the other-word collision", () => {
    expect(persistedBusinessTypeString.parse(" Drone Photography ")).toBe("Drone Photography");
    expect(persistedBusinessTypeString.parse(" other ")).toBe("Other");
    expect(persistedBusinessTypeString.parse("other")).toBe("other");
    expect(persistedCrmString.parse("Other: Wise Agent ")).toBe("Other: Wise Agent");
    expect(persistedCrmString.parse("Other:    ")).toBe("Other:");
  });

  it("rejects an industry longer than 120 characters after trim", () => {
    const tooLong = "a".repeat(121);
    const over = boundedBusinessTypeField().safeParse(tooLong);
    expect(over.success).toBe(false);
    if (!over.success) expect(over.error.issues[0]?.message).toBe("Industry is too long");

    const custom = boundedBusinessTypeField("Custom industry cap").safeParse(tooLong);
    expect(custom.success).toBe(false);
    if (!custom.success) expect(custom.error.issues[0]?.message).toBe("Custom industry cap");

    expect(boundedBusinessTypeField().parse("a".repeat(120))).toBe("a".repeat(120));
    expect(boundedBusinessTypeField().parse(` ${"b".repeat(120)} `)).toBe("b".repeat(120));
  });
});
