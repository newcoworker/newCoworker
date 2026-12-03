import { describe, expect, it, vi } from "vitest";
import {
  isHostingerSender,
  parseHostingerServerIds,
  resolveRetiredBoxGateText,
  shouldSilenceRetiredBoxMail,
  type RetiredBoxLookups
} from "../supabase/functions/_shared/ai_flows/retired_box_gate";

type InventoryStub = { state: string; never_renew: boolean } | null;

function stubLookups(opts: {
  inventory?: Record<number, InventoryStub>;
  businesses?: Record<string, unknown[]>;
  inventoryError?: Error;
  businessesError?: Error;
}): RetiredBoxLookups {
  return {
    getVpsInventoryByVmId: async (vmId: number) => {
      if (opts.inventoryError) throw opts.inventoryError;
      return opts.inventory?.[vmId] ?? null;
    },
    listBusinessesByHostingerVpsId: async (vpsId: string) => {
      if (opts.businessesError) throw opts.businessesError;
      return opts.businesses?.[vpsId] ?? [];
    }
  };
}

const RETIRED_2104436 = { state: "retired", never_renew: true };

/** A Hostinger sender, the only kind the gate may silence for. */
const HOSTINGER_FROM = "no-reply@hostinger.com";

describe("parseHostingerServerIds", () => {
  it("returns an empty list when no server ID is present", () => {
    expect(parseHostingerServerIds("Your KVM 2 plan has expired")).toEqual([]);
    expect(parseHostingerServerIds("")).toEqual([]);
  });

  it("extracts one ID from the body", () => {
    expect(
      parseHostingerServerIds("Your srv2104436.hstgr.cloud VPS is offline")
    ).toEqual([2104436]);
  });

  it("extracts IDs from subject and body and dedupes repeats", () => {
    expect(
      parseHostingerServerIds(
        "KVM 2 plan has expired\nYour KVM 2 for srv2104436.hstgr.cloud plan expired 5 days ago.\nKVM 2 (srv2104436.hstgr.cloud)"
      )
    ).toEqual([2104436]);
    expect(
      parseHostingerServerIds("srv2104436.hstgr.cloud and srv2101058.hstgr.cloud")
    ).toEqual([2104436, 2101058]);
  });

  it("matches case-insensitively", () => {
    expect(parseHostingerServerIds("SRV2104436.HSTGR.CLOUD is offline")).toEqual([2104436]);
  });

  it("ignores lookalikes with no digits or a different host", () => {
    expect(parseHostingerServerIds("srv.hstgr.cloud")).toEqual([]);
    expect(parseHostingerServerIds("srv123.example.com")).toEqual([]);
    expect(parseHostingerServerIds("srv2104436.hstgr.cloud.evil.com")).toEqual([]);
  });

  it("rejects a longer host that only extends hstgr.cloud", () => {
    expect(
      parseHostingerServerIds("open https://srv9999999.hstgr.cloud.evil.com/login")
    ).toEqual([]);
  });

  it("rejects a hostname with a letter prefix before srv", () => {
    expect(parseHostingerServerIds("see xsrv123.hstgr.cloud in the footer")).toEqual([]);
  });

  it("still parses a real host in prose or a URL", () => {
    expect(parseHostingerServerIds("open https://srv2104436.hstgr.cloud/")).toEqual([2104436]);
    expect(parseHostingerServerIds("(srv2101058.hstgr.cloud)")).toEqual([2101058]);
    expect(parseHostingerServerIds("Your srv2104436.hstgr.cloud. VPS is offline")).toEqual([
      2104436
    ]);
    expect(parseHostingerServerIds("srv2104436.hstgr.cloud:8443")).toEqual([2104436]);
  });
});

describe("shouldSilenceRetiredBoxMail", () => {
  it("silences the Nov 28 srv2104436 expiry even when classify said billing", async () => {
    const lookups = stubLookups({ inventory: { 2104436: RETIRED_2104436 } });
    const silenced = await shouldSilenceRetiredBoxMail(
      "Your VPS has expired today",
      "Your srv2104436.hstgr.cloud VPS is offline\nYour KVM 2 plan expired today.",
      lookups,
      HOSTINGER_FROM
    );
    expect(silenced).toBe(true);
  });

  it("silences the Dec 2 srv2104436 expiry even when classify said automated_important", async () => {
    const lookups = stubLookups({ inventory: { 2104436: RETIRED_2104436 } });
    const silenced = await shouldSilenceRetiredBoxMail(
      "KVM 2 plan has expired",
      "Your KVM 2 for srv2104436.hstgr.cloud plan expired 5 days ago.\nKVM 2 (srv2104436.hstgr.cloud)",
      lookups,
      HOSTINGER_FROM
    );
    expect(silenced).toBe(true);
  });

  it("silences the srv2101058 expiry (info sender)", async () => {
    const lookups = stubLookups({ inventory: { 2101058: RETIRED_2104436 } });
    expect(
      await shouldSilenceRetiredBoxMail(
        "KVM 2 plan has expired",
        "Your KVM 2 for srv2101058.hstgr.cloud plan expired.",
        lookups,
        "no-reply@info.hostinger.com"
      )
    ).toBe(true);
  });

  it("silences the srv2071799 non-renewal (user sender)", async () => {
    const lookups = stubLookups({ inventory: { 2071799: RETIRED_2104436 } });
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your KVM 2 plan hasn't renewed",
        "Your KVM 2 for srv2071799.hstgr.cloud plan expired on November 17, 2026.",
        lookups,
        "no-reply@user.hostinger.com"
      )
    ).toBe(true);
  });

  it("silences an available box with never_renew and no current pointer", async () => {
    const lookups = stubLookups({
      inventory: { 2104436: { state: "available", never_renew: true } }
    });
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        "Your srv2104436.hstgr.cloud VPS is offline",
        lookups,
        HOSTINGER_FROM
      )
    ).toBe(true);
  });

  it("silences an untracked ID no business points at", async () => {
    const lookups = stubLookups({});
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        "Your srv9999999.hstgr.cloud VPS is offline",
        lookups,
        HOSTINGER_FROM
      )
    ).toBe(true);
  });

  it("does not overwrite when no ID parses, and never calls the lookups", async () => {
    const getVpsInventoryByVmId = vi.fn(async (_vmId: number) => null);
    const listBusinessesByHostingerVpsId = vi.fn(async (_vpsId: string) => []);
    const silenced = await shouldSilenceRetiredBoxMail(
      "Your invoice is ready",
      "Please log in to view your statement.",
      { getVpsInventoryByVmId, listBusinessesByHostingerVpsId },
      HOSTINGER_FROM
    );
    expect(silenced).toBe(false);
    expect(getVpsInventoryByVmId).not.toHaveBeenCalled();
    expect(listBusinessesByHostingerVpsId).not.toHaveBeenCalled();
  });

  it("does not overwrite the live box srv2206540 (assigned, business points at it)", async () => {
    const lookups = stubLookups({
      inventory: { 2206540: { state: "assigned", never_renew: false } },
      businesses: { "2206540": [{ id: "biz-1" }] }
    });
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS renews soon",
        "Your srv2206540.hstgr.cloud VPS renews on Dec 27.",
        lookups,
        HOSTINGER_FROM
      )
    ).toBe(false);
  });

  it("does not overwrite when any parsed ID is live, even if another is retired", async () => {
    const lookups = stubLookups({
      inventory: {
        2104436: RETIRED_2104436,
        2206540: { state: "assigned", never_renew: false }
      },
      businesses: { "2206540": [{ id: "biz-1" }] }
    });
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        "srv2104436.hstgr.cloud is offline. srv2206540.hstgr.cloud renews soon.",
        lookups,
        HOSTINGER_FROM
      )
    ).toBe(false);
  });

  it("silences when every parsed ID is retired", async () => {
    const lookups = stubLookups({
      inventory: { 2104436: RETIRED_2104436, 2101058: RETIRED_2104436 }
    });
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        "srv2104436.hstgr.cloud and srv2101058.hstgr.cloud are offline.",
        lookups,
        HOSTINGER_FROM
      )
    ).toBe(true);
  });

  it("does not overwrite an available box without never_renew", async () => {
    const lookups = stubLookups({
      inventory: { 2104436: { state: "available", never_renew: false } }
    });
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        "Your srv2104436.hstgr.cloud VPS is offline",
        lookups,
        HOSTINGER_FROM
      )
    ).toBe(false);
  });

  it("does not overwrite an assigned box with no business pointer (inconsistent state, stay loud)", async () => {
    const lookups = stubLookups({
      inventory: { 2104436: { state: "assigned", never_renew: false } }
    });
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        "Your srv2104436.hstgr.cloud VPS is offline",
        lookups,
        HOSTINGER_FROM
      )
    ).toBe(false);
  });

  it("leaves the classify result unchanged when the inventory lookup errors", async () => {
    const lookups = stubLookups({ inventoryError: new Error("db down") });
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        "Your srv2104436.hstgr.cloud VPS is offline",
        lookups,
        HOSTINGER_FROM
      )
    ).toBe(false);
  });

  it("leaves the classify result unchanged when the businesses lookup errors", async () => {
    const lookups = stubLookups({ businessesError: new Error("db down") });
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        "Your srv2104436.hstgr.cloud VPS is offline",
        lookups,
        HOSTINGER_FROM
      )
    ).toBe(false);
  });
});

describe("isHostingerSender", () => {
  it("accepts a bare Hostinger address", () => {
    expect(isHostingerSender("no-reply@hostinger.com")).toBe(true);
    expect(isHostingerSender("no-reply@info.hostinger.com")).toBe(true);
    expect(isHostingerSender("no-reply@user.hostinger.com")).toBe(true);
    expect(isHostingerSender("No-Reply@HOSTINGER.COM")).toBe(true);
  });

  it("accepts a display name plus angle-bracket address", () => {
    expect(isHostingerSender("Hostinger <no-reply@hostinger.com>")).toBe(true);
    expect(isHostingerSender("Hostinger <no-reply@support.hostinger.com>")).toBe(true);
  });

  it("accepts a subdomain of an official sending domain", () => {
    expect(isHostingerSender("x@mail.hostinger.com")).toBe(true);
  });

  it("rejects a longer host that only extends a Hostinger domain", () => {
    expect(isHostingerSender("x@hostinger.com.evil.com")).toBe(false);
    expect(isHostingerSender("x@hostinger.com.attacker.net")).toBe(false);
  });

  it("rejects a lookalike domain", () => {
    expect(isHostingerSender("x@nothostinger.com")).toBe(false);
    expect(isHostingerSender("x@fakehostinger.com")).toBe(false);
  });

  it("rejects a missing, empty, or non-address From", () => {
    expect(isHostingerSender(undefined)).toBe(false);
    expect(isHostingerSender("")).toBe(false);
    expect(isHostingerSender("   ")).toBe(false);
    expect(isHostingerSender("Hostinger")).toBe(false);
    expect(isHostingerSender("user@")).toBe(false);
    expect(isHostingerSender(42)).toBe(false);
  });

  it("rejects a non-Hostinger sender", () => {
    expect(isHostingerSender("attacker@evil.com")).toBe(false);
  });
});

describe("shouldSilenceRetiredBoxMail sender check", () => {
  it("does not silence a retired-box expiry from a non-Hostinger sender", async () => {
    const lookups = stubLookups({ inventory: { 2104436: RETIRED_2104436 } });
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        "Your srv2104436.hstgr.cloud VPS is offline",
        lookups,
        "attacker@evil.com"
      )
    ).toBe(false);
  });

  it("does not silence a retired-box expiry from a lookalike domain", async () => {
    const lookups = stubLookups({ inventory: { 2104436: RETIRED_2104436 } });
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        "Your srv2104436.hstgr.cloud VPS is offline",
        lookups,
        "no-reply@nothostinger.com"
      )
    ).toBe(false);
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        "Your srv2104436.hstgr.cloud VPS is offline",
        lookups,
        "no-reply@hostinger.com.evil.com"
      )
    ).toBe(false);
  });

  it("does not silence when the From is missing or empty", async () => {
    const lookups = stubLookups({ inventory: { 2104436: RETIRED_2104436 } });
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        "Your srv2104436.hstgr.cloud VPS is offline",
        lookups,
        undefined
      )
    ).toBe(false);
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        "Your srv2104436.hstgr.cloud VPS is offline",
        lookups,
        ""
      )
    ).toBe(false);
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        "Your srv2104436.hstgr.cloud VPS is offline",
        lookups,
        42
      )
    ).toBe(false);
  });

  it("still silences a retired-box expiry from a display-name Hostinger sender", async () => {
    const lookups = stubLookups({ inventory: { 2104436: RETIRED_2104436 } });
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        "Your srv2104436.hstgr.cloud VPS is offline",
        lookups,
        "Hostinger <no-reply@hostinger.com>"
      )
    ).toBe(true);
  });

  it("does not silence an untracked ID quoted by an outside sender", async () => {
    const lookups = stubLookups({});
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        "Your srv9999999.hstgr.cloud VPS is offline",
        lookups,
        "someone@example.com"
      )
    ).toBe(false);
  });
});

describe("shouldSilenceRetiredBoxMail ID cap", () => {
  it("leaves the classify result unchanged when a mail names more than 20 distinct IDs", async () => {
    const getVpsInventoryByVmId = vi.fn(async (_vmId: number) => null);
    const listBusinessesByHostingerVpsId = vi.fn(async (_vpsId: string) => []);
    const ids = Array.from({ length: 21 }, (_, i) => `srv${2100000 + i}.hstgr.cloud`).join(
      " "
    );
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        ids,
        { getVpsInventoryByVmId, listBusinessesByHostingerVpsId },
        HOSTINGER_FROM
      )
    ).toBe(false);
    expect(getVpsInventoryByVmId).not.toHaveBeenCalled();
    expect(listBusinessesByHostingerVpsId).not.toHaveBeenCalled();
  });

  it("still silences a mail naming exactly 20 distinct dead IDs", async () => {
    const lookups = stubLookups({});
    const ids = Array.from({ length: 20 }, (_, i) => `srv${2100000 + i}.hstgr.cloud`).join(
      " "
    );
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        ids,
        lookups,
        HOSTINGER_FROM
      )
    ).toBe(true);
  });
});

describe("resolveRetiredBoxGateText", () => {
  it("prefers newestText when it is a non-empty string", () => {
    expect(resolveRetiredBoxGateText("newest subject\nnewest body", "window text")).toBe(
      "newest subject\nnewest body"
    );
  });

  it("falls back to action.text when newestText is absent", () => {
    expect(resolveRetiredBoxGateText(undefined, "window text")).toBe("window text");
    expect(resolveRetiredBoxGateText(null, "window text")).toBe("window text");
  });

  it("falls back to action.text when newestText is an empty string", () => {
    expect(resolveRetiredBoxGateText("", "window text")).toBe("window text");
  });

  it("falls back to action.text when newestText is not a string", () => {
    expect(resolveRetiredBoxGateText(42, "window text")).toBe("window text");
  });
});

describe("retired-box gate reads newestText, not windowText", () => {
  it("does not silence a new message with no server ID when only history names a dead box", async () => {
    const lookups = stubLookups({ inventory: { 2104436: RETIRED_2104436 } });
    // windowText (action.text) prepends prior-thread context: the dead
    // srv2104436 ID is only in history, the new message names no server.
    const windowText =
      "Prior thread:\nYour srv2104436.hstgr.cloud VPS is offline.\n\nNew message:\nPlease send the invoice.";
    const newestText = "Please send the invoice\nPlease send the invoice.";
    const body = resolveRetiredBoxGateText(newestText, windowText);
    expect(
      await shouldSilenceRetiredBoxMail(
        "Please send the invoice",
        body,
        lookups,
        HOSTINGER_FROM
      )
    ).toBe(false);
  });

  it("still silences a real retired-box expiry when only history names a live box", async () => {
    const lookups = stubLookups({
      inventory: {
        2104436: RETIRED_2104436,
        2206540: { state: "assigned", never_renew: false }
      },
      businesses: { "2206540": [{ id: "biz-1" }] }
    });
    // windowText (action.text) carries a live srv2206540 ID in history plus
    // the real retired srv2104436 expiry in the new message. The live
    // history ID must not veto silencing the real expiry.
    const windowText =
      "Prior thread:\nYour srv2206540.hstgr.cloud VPS renews Dec 27.\n\nNew message:\nYour srv2104436.hstgr.cloud VPS is offline.";
    const newestText =
      "Your VPS has expired today\nYour srv2104436.hstgr.cloud VPS is offline.";
    const body = resolveRetiredBoxGateText(newestText, windowText);
    expect(
      await shouldSilenceRetiredBoxMail(
        "Your VPS has expired today",
        body,
        lookups,
        HOSTINGER_FROM
      )
    ).toBe(true);
  });
});
