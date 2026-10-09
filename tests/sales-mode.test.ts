import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getTierCards } from "@/lib/plans/tier-display";
import { formatPriceCents } from "@/lib/pricing";
import { listWhiteGlovePackages } from "@/lib/plans/white-glove";
import { siteUrl } from "@/lib/marketing/site-url";
import { HQ_BUSINESS_ID } from "@/lib/vps/shared-hardware";
import { approvedHqPricingBlock } from "@/lib/sales-mode/pricing";
import {
  renderSalesPlaybook,
  resolveSalesPlaybook,
  salesPlaybookIsCustom,
  SALES_PLAYBOOK_MAX_CHARS
} from "@/lib/sales-mode/playbook";
import { calendarBookingEnabled, composeSalesModePrompt } from "@/lib/sales-mode/prompt";
import type { SalesModeFacts } from "@/lib/sales-mode/types";
import { SALES_MODE_BRAND } from "@/lib/sales-mode/brand";

const HQ_SLUG = "newcoworker"; // pragma: allowlist secret

const OTHER = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";

/** A playbook of an exact length, marked at both ends so a cut is visible. */
function markedPlaybook(length: number): string {
  const start = "STARTPLAY ";
  const end = " ENDPLAY";
  return start + "x".repeat(length - start.length - end.length) + end;
}

function facts(overrides: Partial<SalesModeFacts> = {}): SalesModeFacts {
  return {
    businessId: OTHER,
    businessName: "Amy Laidlaw Real Estate",
    businessType: "real estate",
    websiteUrl: "https://phoenixareasbestrealtor.com",
    isHq: false,
    voiceBooks: false,
    smsBooks: false,
    bookingUrl: null,
    warmTransfer: false,
    ...overrides
  };
}

describe("approved pricing", () => {
  it("quotes the public card prices and refuses an enterprise dollar amount", () => {
    const block = approvedHqPricingBlock("full");
    const monthly = getTierCards("monthly");
    const starter = monthly.find((card) => card.id === "starter");
    const standard = monthly.find((card) => card.id === "standard");
    expect(starter).toBeTruthy();
    expect(standard).toBeTruthy();
    expect(block).toContain(starter!.price);
    expect(block).toContain(standard!.price);
    expect(block).toContain(starter!.renewal!);
    expect(block).toContain("Enterprise: Custom");
    expect(block).not.toContain("$0");
    expect(block).toContain(siteUrl("/signup"));
    expect(block).toContain(siteUrl("/pricing"));
    expect(block).toContain(getTierCards("monthly")[0].setup);
    for (const pack of listWhiteGlovePackages()) {
      expect(block).toContain(formatPriceCents(pack.priceCents));
      expect(block).toContain(pack.name);
    }
    const annual = getTierCards("annual").find((card) => card.id === "starter");
    expect(block).toContain(annual!.price);
    expect(block).toContain("Annual:");
    expect(block).not.toContain("\u2014");
  });

  it("keeps annual and biennial numbers off the compact phone block", () => {
    const block = approvedHqPricingBlock("compact");
    expect(block).toContain(getTierCards("monthly").find((card) => card.id === "starter")!.price);
    expect(block).not.toContain("\nAnnual:");
    expect(block).not.toContain("\nBiennial");
    expect(block).toContain("Do not invent those rates.");
  });
});

describe("playbooks", () => {
  it("tells a business that does not book to qualify and hand off", () => {
    const text = renderSalesPlaybook(facts());
    expect(text).toContain("Amy Laidlaw Real Estate");
    expect(text).toContain("Calendar booking is off");
    expect(text).toContain("Do not offer a time");
    expect(text).toContain("real estate");
    expect(text).toContain("https://phoenixareasbestrealtor.com");
    expect(text).not.toContain(siteUrl("/signup"));
    expect(text).not.toContain("\u2014");
  });

  it("offers booking only on the channels where the calendar tools are on", () => {
    const text = renderSalesPlaybook(
      facts({
        voiceBooks: true,
        smsBooks: false,
        bookingUrl: siteUrl("/book/example")
      })
    );
    expect(text).toContain("Phone booking: on. Text booking: off.");
    expect(text).toContain(siteUrl("/book/example"));
  });

  it("does not invent a booking link or a website", () => {
    const text = renderSalesPlaybook(
      facts({
        businessName: "  ",
        businessType: null,
        websiteUrl: null,
        voiceBooks: true,
        smsBooks: true,
        bookingUrl: null
      })
    );
    expect(text).toContain("this business");
    expect(text).toContain("not specified");
    expect(text).toContain("No website is on file");
    expect(text).toContain("No public booking link is on file");
  });

  it("fills the HQ script from the signup URL, the booking link, and live prices", () => {
    const text = renderSalesPlaybook(
      facts({
        businessId: HQ_BUSINESS_ID,
        businessName: SALES_MODE_BRAND,
        isHq: true,
        voiceBooks: true,
        smsBooks: true,
        bookingUrl: siteUrl(`/book/${HQ_SLUG}`),
        warmTransfer: true
      })
    );
    expect(text).toContain(`${SALES_MODE_BRAND.toUpperCase()} SALES PLAYBOOK`);
    expect(text).toContain(siteUrl("/signup"));
    expect(text).toContain(siteUrl(`/book/${HQ_SLUG}`));
    expect(text).toContain(getTierCards("monthly").find((card) => card.id === "starter")!.price);
    expect(text).toContain("Inbound opening");
    expect(text).toContain("Outbound opening");
    expect(text).toContain("transfer_to_owner");
    expect(text).not.toContain("\u2014");
    expect(text.length).toBeLessThan(SALES_PLAYBOOK_MAX_CHARS);
    expect(SALES_PLAYBOOK_MAX_CHARS).toBe(32_000);
  });

  it("does not invent an HQ booking link when none is on file", () => {
    const text = renderSalesPlaybook(
      facts({
        businessId: HQ_BUSINESS_ID,
        isHq: true,
        bookingUrl: null
      })
    );
    expect(text).toContain("No public booking link is on file");
    expect(text).not.toContain("Public link:");
  });

  it("uses a stored edit and treats a blank or matching copy as the default", () => {
    const base = facts();
    const generated = renderSalesPlaybook(base);
    expect(resolveSalesPlaybook(null, base)).toBe(generated);
    expect(resolveSalesPlaybook("   ", base)).toBe(generated);
    expect(salesPlaybookIsCustom(generated, base)).toBe(false);
    expect(salesPlaybookIsCustom("  ", base)).toBe(false);
    expect(resolveSalesPlaybook("Custom line.", base)).toBe("Custom line.");
    expect(salesPlaybookIsCustom("Custom line.", base)).toBe(true);
  });
});

describe("prompt", () => {
  it("returns null when sales mode is off", () => {
    expect(
      composeSalesModePrompt({
        enabled: false,
        playbook: "hello",
        facts: facts(),
        surface: "sms"
      })
    ).toBeNull();
  });

  it("uses an inbound opener on inbound calls and does not pretend a transfer exists", () => {
    const text = composeSalesModePrompt({
      enabled: true,
      playbook: "Play body.",
      facts: facts(),
      surface: "voice_inbound"
    });
    expect(text).toContain("SALES MODE IS ON");
    expect(text).toContain("inbound call");
    expect(text).toContain("PLAYBOOK:\nPlay body.");
    expect(text).toContain("Calendar booking on this phone channel: OFF");
    expect(text).toContain("Warm transfer: NOT AVAILABLE");
    expect(text).toContain("Website you may text: https://phoenixareasbestrealtor.com");
    expect(text).not.toContain(siteUrl("/signup"));
  });

  it("uses the outbound opener and the warm-transfer tool when both are real", () => {
    const text = composeSalesModePrompt({
      enabled: true,
      playbook: "",
      facts: facts({
        voiceBooks: true,
        bookingUrl: siteUrl("/book/example"),
        warmTransfer: true,
        websiteUrl: "  "
      }),
      surface: "voice_outbound"
    })!;
    expect(text).toContain("outbound call");
    expect(text).toContain("Warm transfer: AVAILABLE");
    expect(text).toContain("Calendar booking on this phone channel: ON");
    expect(text).toContain("You may offer a time and book it with the calendar tools.");
    expect(text).toContain(siteUrl("/book/example"));
    expect(text).not.toContain("pick their own time");
    expect(text).not.toContain("PLAYBOOK:");
    expect(text).not.toContain("Website you may text");
    expect(text).not.toContain("\u2014");
  });

  it("quotes only monthly prices on an HQ phone call", () => {
    const text = composeSalesModePrompt({
      enabled: true,
      playbook: "HQ call",
      facts: facts({
        businessId: HQ_BUSINESS_ID,
        isHq: true,
        voiceBooks: true,
        bookingUrl: siteUrl("/book/example")
      }),
      surface: "voice_inbound"
    })!;
    expect(text).toContain("HQ call");
    expect(text).toContain("Do not invent those rates.");
    expect(text).not.toContain("\nAnnual:");
  });

  it("tells a text thread there is no warm transfer and, for HQ, quotes full prices", () => {
    const text = composeSalesModePrompt({
      enabled: true,
      playbook: "HQ body",
      facts: facts({
        businessId: HQ_BUSINESS_ID,
        isHq: true,
        smsBooks: true,
        bookingUrl: null,
        websiteUrl: null
      }),
      surface: "sms"
    })!;
    expect(text).toContain("text conversation");
    expect(text).toContain("Warm transfer is not available over text");
    expect(text).toContain("send_signup_payment_link");
    expect(text).toContain("Annual:");
    expect(text).toContain(siteUrl("/signup"));
    expect(text).toContain("Do not invent a booking link.");
    expect(text).toContain("You may offer a time and book it with the calendar tools.");
    expect(text).toContain(
      "calendar_find_slots and calendar_book_appointment only if live facts say booking is on for text."
    );
  });

  it("tells a text thread to send the booking link instead of offering times", () => {
    const link = siteUrl(`/book/${HQ_SLUG}/discovery-call`);
    const text = composeSalesModePrompt({
      enabled: true,
      playbook: "Play body.",
      facts: facts({
        smsBooks: true,
        bookingUrl: link,
        websiteUrl: null
      }),
      surface: "sms"
    })!;
    expect(text).toContain("Calendar booking on this text channel: ON.");
    expect(text).toContain(
      "Send the public booking link and let them pick their own time. Do not offer a time or book a slot yourself over text."
    );
    expect(text).toContain(`Public booking link: ${link}`);
    expect(text).toContain(
      "send the public booking link from live facts and let them pick their own time. Do not book a slot yourself over text."
    );
    expect(text).not.toContain("You may offer a time and book it with the calendar tools.");
    expect(text).not.toContain("calendar_find_slots");
    expect(text).not.toContain("\u2014");
  });

  it("keeps offering times on a call even when the link names a meeting", () => {
    const link = siteUrl(`/book/${HQ_SLUG}/discovery-call`);
    const text = composeSalesModePrompt({
      enabled: true,
      playbook: "Call body.",
      facts: facts({
        voiceBooks: true,
        bookingUrl: link,
        websiteUrl: null
      }),
      surface: "voice_inbound"
    })!;
    expect(text).toContain("You may offer a time and book it with the calendar tools.");
    expect(text).toContain(`Public booking link: ${link}`);
    expect(text).toContain("Book with calendar_find_slots, then calendar_book_appointment");
    expect(text).not.toContain("pick their own time");
    expect(text).not.toContain("\u2014");
  });

  it("omits the payment-link tool for a non-HQ text", () => {
    const text = composeSalesModePrompt({
      enabled: true,
      playbook: "Body",
      facts: facts({ smsBooks: false, websiteUrl: null }),
      surface: "sms"
    })!;
    expect(text).not.toContain("send_signup_payment_link");
    expect(text).toContain(`Do not text a ${SALES_MODE_BRAND} signup link.`);
  });

  it("keeps a 24180 character playbook whole on a call and in a text", () => {
    const playbook = markedPlaybook(24_180);
    const hq = facts({
      businessId: HQ_BUSINESS_ID,
      isHq: true,
      voiceBooks: true,
      smsBooks: true,
      bookingUrl: siteUrl("/book/example"),
      warmTransfer: true,
      websiteUrl: `https://example.com/${"w".repeat(2_000)}`
    });
    for (const surface of ["voice_inbound", "voice_outbound", "sms"] as const) {
      const text = composeSalesModePrompt({
        enabled: true,
        playbook,
        facts: hq,
        surface
      })!;
      const rulesAt = text.indexOf("SALES MODE IS ON");
      const factsAt = text.indexOf("LIVE FACTS");
      const playbookAt = text.indexOf("PLAYBOOK:\n");
      expect(rulesAt).toBeGreaterThanOrEqual(0);
      expect(factsAt).toBeGreaterThan(rulesAt);
      expect(playbookAt).toBeGreaterThan(factsAt);
      expect(text).toContain(playbook);
      expect(text).not.toContain("shortened for prompt size");
    }
  });

  it("keeps a playbook at the storage cap whole on a call and in a text", () => {
    const playbook = markedPlaybook(SALES_PLAYBOOK_MAX_CHARS);
    for (const surface of ["voice_inbound", "sms"] as const) {
      const text = composeSalesModePrompt({
        enabled: true,
        playbook,
        facts: facts({ isHq: true, businessId: HQ_BUSINESS_ID, smsBooks: true, voiceBooks: true }),
        surface
      })!;
      expect(text).toContain(playbook);
      expect(text).not.toContain("shortened for prompt size");
    }
  });

  it("shortens a playbook past the storage cap and still keeps the rules", () => {
    const huge = markedPlaybook(SALES_PLAYBOOK_MAX_CHARS + 5_000);
    const text = composeSalesModePrompt({
      enabled: true,
      playbook: huge,
      facts: facts(),
      surface: "voice_inbound"
    })!;
    expect(text).toContain("SALES MODE IS ON");
    expect(text).toContain("STARTPLAY");
    expect(text).not.toContain("ENDPLAY");
    expect(text).toContain("shortened for prompt size");
    expect(text.indexOf("LIVE FACTS")).toBeLessThan(text.indexOf("PLAYBOOK:"));
  });

  it("drops the playbook when the live facts already fill the budget", () => {
    const text = composeSalesModePrompt({
      enabled: true,
      playbook: "SHOULD NOT APPEAR",
      facts: facts({ websiteUrl: `https://example.com/${"a".repeat(80_000)}` }),
      surface: "sms"
    })!;
    expect(text).toContain("SALES MODE IS ON");
    expect(text).toContain("LIVE FACTS");
    expect(text).not.toContain("SHOULD NOT APPEAR");
    expect(text).not.toContain("PLAYBOOK:");
  });
});

describe("calendar tool flags", () => {
  it("treats a missing row as on and an explicit off row as off", () => {
    expect(calendarBookingEnabled([], "voice")).toBe(true);
    expect(calendarBookingEnabled([], "sms")).toBe(true);
    expect(
      calendarBookingEnabled(
        [{ agent_key: "voice", tool_key: "calendar_book_appointment", enabled: false }],
        "voice"
      )
    ).toBe(false);
    expect(
      calendarBookingEnabled(
        [
          { agent_key: "sms", tool_key: "calendar_find_slots", enabled: true },
          { agent_key: "sms", tool_key: "calendar_book_appointment", enabled: true }
        ],
        "sms"
      )
    ).toBe(true);
    expect(calendarBookingEnabled([], "nope" as "voice")).toBe(false);
  });
});

describe("migration", () => {
  it("defaults sales mode off and turns on only the live HQ business", () => {
    const sql = readFileSync("supabase/migrations/20261007072951_sales_mode.sql", "utf8");
    expect(sql).toContain("sales_mode_enabled boolean not null default false");
    expect(sql).toContain("sales_playbook text");
    expect(sql).toContain(HQ_BUSINESS_ID);
    expect(sql).toContain("set sales_mode_enabled = false");
    expect(sql).toContain("set sales_mode_enabled = true");
    expect(sql).not.toContain("\u2014");
  });
});
