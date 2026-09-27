import { describe, expect, it } from "vitest";

import { resolveHardwarePurchaseSize, servingHardwareSize } from "@/lib/vps/size";

describe("resolveHardwarePurchaseSize", () => {
  it("lets an operator override win over a leftover pin (keep kvm2 on Starter)", () => {
    expect(
      resolveHardwarePurchaseSize({
        tier: "starter",
        deployedPin: "kvm2",
        override: "kvm2",
        priorTiers: ["standard"],
        hasLiveBox: true
      })
    ).toBe("kvm2");
  });

  it("ignores a corrupt override and follows the leftover rule", () => {
    expect(
      resolveHardwarePurchaseSize({
        tier: "starter",
        deployedPin: "kvm2",
        override: "bigger",
        priorTiers: ["standard"],
        hasLiveBox: true
      })
    ).toBe("kvm1");
  });

  it("keeps a pin that already matches the current tier default", () => {
    expect(
      resolveHardwarePurchaseSize({
        tier: "standard",
        deployedPin: "kvm2",
        priorTiers: ["starter"],
        hasLiveBox: true
      })
    ).toBe("kvm2");
  });

  it("buys the tier default on a first provision with no pin", () => {
    expect(
      resolveHardwarePurchaseSize({
        tier: "starter",
        deployedPin: null,
        hasLiveBox: false
      })
    ).toBe("kvm1");
    expect(
      resolveHardwarePurchaseSize({
        tier: "enterprise",
        deployedPin: undefined,
        hasLiveBox: false
      })
    ).toBe("kvm8");
  });

  it("keeps legacy hardware when a live box has no pin and no other plan", () => {
    expect(
      resolveHardwarePurchaseSize({
        tier: "starter",
        deployedPin: null,
        hasLiveBox: true
      })
    ).toBe("kvm2");
    expect(
      resolveHardwarePurchaseSize({
        tier: "standard",
        deployedPin: "corrupt",
        priorTiers: ["standard"],
        hasLiveBox: true
      })
    ).toBe("kvm8");
    expect(
      resolveHardwarePurchaseSize({
        tier: "enterprise",
        deployedPin: null,
        hasLiveBox: true
      })
    ).toBe("kvm8");
  });

  it("buys the new default when a tier change has no pin (legacy Standard kvm8 to Starter)", () => {
    expect(
      resolveHardwarePurchaseSize({
        tier: "starter",
        deployedPin: null,
        priorTiers: ["standard"],
        hasLiveBox: true
      })
    ).toBe("kvm1");
  });

  it("steps a Standard kvm2 record down to Starter kvm1 (KIN, 2026-09-27)", () => {
    expect(
      resolveHardwarePurchaseSize({
        tier: "starter",
        deployedPin: "kvm2",
        priorTiers: ["starter", "standard"],
        hasLiveBox: true
      })
    ).toBe("kvm1");
  });

  it("steps a Starter kvm1 record up to Standard kvm2", () => {
    expect(
      resolveHardwarePurchaseSize({
        tier: "standard",
        deployedPin: "kvm1",
        priorTiers: ["starter"],
        hasLiveBox: true
      })
    ).toBe("kvm2");
  });

  it("steps a Standard kvm2 record up to Enterprise kvm8", () => {
    expect(
      resolveHardwarePurchaseSize({
        tier: "enterprise",
        deployedPin: "kvm2",
        priorTiers: ["standard"],
        hasLiveBox: true
      })
    ).toBe("kvm8");
  });

  it("steps an Enterprise kvm8 record down to Standard kvm2", () => {
    expect(
      resolveHardwarePurchaseSize({
        tier: "standard",
        deployedPin: "kvm8",
        priorTiers: ["enterprise"],
        hasLiveBox: true
      })
    ).toBe("kvm2");
  });

  it("keeps Enterprise on kvm1 when that pin is not a previous plan default (HQ)", () => {
    expect(
      resolveHardwarePurchaseSize({
        tier: "enterprise",
        deployedPin: "kvm1",
        priorTiers: ["standard", "enterprise"],
        hasLiveBox: true
      })
    ).toBe("kvm1");
  });

  it("keeps a legacy Starter kvm2 pin that was never a Standard subscription", () => {
    expect(
      resolveHardwarePurchaseSize({
        tier: "starter",
        deployedPin: "kvm2",
        priorTiers: ["starter"],
        hasLiveBox: true
      })
    ).toBe("kvm2");
  });

  it("keeps an escalation that is not any tier default", () => {
    expect(
      resolveHardwarePurchaseSize({
        tier: "starter",
        deployedPin: "kvm4",
        priorTiers: ["standard"],
        hasLiveBox: true
      })
    ).toBe("kvm4");
    expect(
      resolveHardwarePurchaseSize({
        tier: "standard",
        deployedPin: "kvm8",
        priorTiers: [],
        hasLiveBox: true
      })
    ).toBe("kvm8");
  });

  it("keeps a kvm8 escalation after an Enterprise subscription once an override is set", () => {
    expect(
      resolveHardwarePurchaseSize({
        tier: "standard",
        deployedPin: "kvm8",
        override: "kvm8",
        priorTiers: ["enterprise"],
        hasLiveBox: true
      })
    ).toBe("kvm8");
  });
});

describe("servingHardwareSize", () => {
  it("uses an explicit pin, including when history would describe a different box", () => {
    expect(
      servingHardwareSize({
        tier: "standard",
        deployedPin: "kvm4",
        tiersOldestFirst: ["starter", "standard"]
      })
    ).toBe("kvm4");
  });

  it("treats a null pin as the legacy size of the oldest plan", () => {
    // Starter built as kvm2, then upgraded to Standard and the box was kept.
    // Standard's own null-pin fallback is kvm8, which this box is not.
    expect(
      servingHardwareSize({
        tier: "standard",
        deployedPin: null,
        tiersOldestFirst: ["starter", "standard"]
      })
    ).toBe("kvm2");
    expect(
      servingHardwareSize({
        tier: "enterprise",
        deployedPin: null,
        tiersOldestFirst: ["standard", "enterprise"]
      })
    ).toBe("kvm8");
  });

  it("uses the current tier when history is missing or the pin is corrupt", () => {
    expect(servingHardwareSize({ tier: "starter", deployedPin: null })).toBe("kvm2");
    expect(servingHardwareSize({ tier: "standard", deployedPin: null, tiersOldestFirst: [] })).toBe(
      "kvm8"
    );
    expect(
      servingHardwareSize({
        tier: "standard",
        deployedPin: "nope",
        tiersOldestFirst: ["starter"]
      })
    ).toBe("kvm2");
  });
});
