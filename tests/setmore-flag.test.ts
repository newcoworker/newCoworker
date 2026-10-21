import { afterEach, describe, expect, it } from "vitest";
import { isSetmoreProEnabled, setmoreApiBase } from "@/lib/setmore/flag";

const PREV_FLAG = process.env.SETMORE_PRO_ENABLED;
const PREV_BASE = process.env.SETMORE_API_BASE_URL;

afterEach(() => {
  if (PREV_FLAG === undefined) delete process.env.SETMORE_PRO_ENABLED;
  else process.env.SETMORE_PRO_ENABLED = PREV_FLAG;
  if (PREV_BASE === undefined) delete process.env.SETMORE_API_BASE_URL;
  else process.env.SETMORE_API_BASE_URL = PREV_BASE;
});

describe("isSetmoreProEnabled", () => {
  it("is on only for the exact string true", () => {
    delete process.env.SETMORE_PRO_ENABLED;
    expect(isSetmoreProEnabled()).toBe(false);
    process.env.SETMORE_PRO_ENABLED = "TRUE";
    expect(isSetmoreProEnabled()).toBe(false);
    process.env.SETMORE_PRO_ENABLED = "true";
    expect(isSetmoreProEnabled()).toBe(true);
  });
});

describe("setmoreApiBase", () => {
  it("uses the default host and strips a trailing slash from an override", () => {
    delete process.env.SETMORE_API_BASE_URL;
    expect(setmoreApiBase()).toBe("https://developer.setmore.com/api/v1");
    process.env.SETMORE_API_BASE_URL = "  https://example.test/setmore/  ";
    expect(setmoreApiBase()).toBe("https://example.test/setmore");
  });
});
