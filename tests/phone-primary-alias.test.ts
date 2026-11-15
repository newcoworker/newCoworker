import { describe, expect, it } from "vitest";

import { usablePhoneAlias } from "@/lib/contacts/phone-primary";

describe("usablePhoneAlias", () => {
  it("returns null when there is no usable phone", () => {
    expect(usablePhoneAlias(null)).toBeNull();
    expect(usablePhoneAlias(undefined)).toBeNull();
    expect(usablePhoneAlias([])).toBeNull();
    expect(usablePhoneAlias(["73339", "email:arcely@example.com", "not-a-phone"])).toBeNull();
  });

  it("returns the first dialable number and ignores a short code in front of it", () => {
    expect(usablePhoneAlias([" 73339 ", " +15555550118 ", "+15555550119"])).toBe("+15555550118");
  });
});
