import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { HQ_BUSINESS_ID } from "@/lib/vps/shared-hardware";
import { siteUrl } from "@/lib/marketing/site-url";
import { loadSalesModePrompt, loadSalesModeState } from "@/lib/sales-mode/load";
import { SALES_MODE_BRAND } from "@/lib/sales-mode/brand";

const HQ_SITE = "https://www.newcoworker.com"; // pragma: allowlist secret
const HQ_SLUG = "newcoworker"; // pragma: allowlist secret

const OTHER = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";

type TableResult = { data: unknown; error: { message: string } | null };

function db(tables: Record<string, TableResult>, filters?: Array<{ table: string; column: string }>) {
  return {
    from(table: string) {
      const result = tables[table] ?? { data: null, error: null };
      const builder = {
        select: () => builder,
        eq: (column: string) => {
          filters?.push({ table, column });
          return builder;
        },
        order: () => builder,
        limit: () => Promise.resolve(result),
        maybeSingle: () => Promise.resolve(result)
      };
      return builder;
    }
  };
}

const quiet = db({});

describe("loadSalesModeState", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reads businesses by id and the other tables by business_id", async () => {
    const filters: Array<{ table: string; column: string }> = [];
    await loadSalesModeState(OTHER, db({}, filters) as never);
    expect(filters).toEqual([
      { table: "business_configs", column: "business_id" },
      { table: "businesses", column: "id" },
      { table: "booking_pages", column: "business_id" },
      { table: "booking_pages", column: "is_primary" },
      { table: "booking_meeting_types", column: "business_id" },
      { table: "business_telnyx_settings", column: "business_id" },
      { table: "agent_tool_settings", column: "business_id" }
    ]);
  });

  it("is off with the generated playbook when no rows exist", async () => {
    const state = await loadSalesModeState(OTHER, quiet as never);
    expect(state.enabled).toBe(false);
    expect(state.customized).toBe(false);
    expect(state.storedPlaybook).toBeNull();
    expect(state.facts.businessName).toBe("this business");
    expect(state.facts.isHq).toBe(false);
    expect(state.facts.voiceBooks).toBe(true);
    expect(state.facts.warmTransfer).toBe(false);
    expect(state.facts.bookingUrl).toBeNull();
    expect(state.playbook).toContain("SALES PLAYBOOK");
  });

  it("turns HQ on from the config flag and fills the booking link and transfer", async () => {
    const client = db({
      business_configs: {
        data: { sales_mode_enabled: true, sales_playbook: "  " },
        error: null
      },
      businesses: {
        data: {
          name: SALES_MODE_BRAND,
          business_type: "software",
          website_url: HQ_SITE
        },
        error: null
      },
      booking_pages: {
        data: { enabled: true, slug: HQ_SLUG, token: "tok" },
        error: null
      },
      business_telnyx_settings: {
        data: { transfer_enabled: true, forward_to_e164: "+16023131823" },
        error: null
      },
      agent_tool_settings: { data: [], error: null }
    });
    const state = await loadSalesModeState(HQ_BUSINESS_ID, client as never);
    expect(state.enabled).toBe(true);
    expect(state.facts.isHq).toBe(true);
    expect(state.facts.bookingUrl).toBe(siteUrl(`/book/${HQ_SLUG}`));
    expect(state.facts.warmTransfer).toBe(true);
    expect(state.facts.businessType).toBe("software");
    expect(state.playbook).toContain(`${SALES_MODE_BRAND.toUpperCase()} SALES PLAYBOOK`);
    expect(state.storedPlaybook).toBeNull();
  });

  it("keeps a customized playbook and honors an explicit booking opt-out", async () => {
    const client = db({
      business_configs: {
        data: { sales_mode_enabled: false, sales_playbook: "Owner text." },
        error: null
      },
      businesses: {
        data: { name: "  ", business_type: "  ", website_url: "  " },
        error: null
      },
      booking_pages: {
        data: { enabled: true, slug: "", token: "abc" },
        error: null
      },
      business_telnyx_settings: {
        data: { transfer_enabled: false, forward_to_e164: "+16025550100" },
        error: null
      },
      agent_tool_settings: {
        data: [
          { agent_key: "voice", tool_key: "calendar_book_appointment", enabled: false },
          { nope: true },
          "bad",
          null
        ],
        error: null
      }
    });
    const state = await loadSalesModeState(OTHER, client as never);
    expect(state.enabled).toBe(false);
    expect(state.customized).toBe(true);
    expect(state.playbook).toBe("Owner text.");
    expect(state.facts.businessName).toBe("this business");
    expect(state.facts.businessType).toBeNull();
    expect(state.facts.websiteUrl).toBeNull();
    expect(state.facts.bookingUrl).toBe(siteUrl("/book/abc"));
    expect(state.facts.warmTransfer).toBe(false);
    expect(state.facts.voiceBooks).toBe(false);
  });

  it("treats a disabled page and a blank forward number as unavailable", async () => {
    const client = db({
      booking_pages: { data: { enabled: false, slug: "x", token: "y" }, error: null },
      business_telnyx_settings: {
        data: { transfer_enabled: null, forward_to_e164: "  " },
        error: null
      },
      agent_tool_settings: { data: "nope", error: null }
    });
    const state = await loadSalesModeState(OTHER, client as never);
    expect(state.facts.bookingUrl).toBeNull();
    expect(state.facts.warmTransfer).toBe(false);
    expect(state.facts.voiceBooks).toBe(true);
  });

  it("uses the token when the page is enabled without a slug", async () => {
    const client = db({
      booking_pages: { data: { enabled: true, slug: "  ", token: "" }, error: null }
    });
    const state = await loadSalesModeState(OTHER, client as never);
    expect(state.facts.bookingUrl).toBeNull();
  });

  it("ignores non-string columns and still reads an enabled tool row", async () => {
    const client = db({
      business_configs: {
        data: { sales_mode_enabled: true, sales_playbook: 12 },
        error: null
      },
      businesses: { data: { name: 1, business_type: 2, website_url: 3 }, error: null },
      booking_pages: { data: { enabled: true, slug: 4, token: 5 }, error: null },
      business_telnyx_settings: {
        data: { transfer_enabled: null, forward_to_e164: 6 },
        error: null
      },
      agent_tool_settings: {
        data: [
          { agent_key: "sms", tool_key: "calendar_find_slots", enabled: true },
          { agent_key: "voice", tool_key: 9, enabled: true }
        ],
        error: null
      }
    });
    const state = await loadSalesModeState(OTHER, client as never);
    expect(state.enabled).toBe(true);
    expect(state.storedPlaybook).toBeNull();
    expect(state.facts.businessName).toBe("this business");
    expect(state.facts.businessType).toBeNull();
    expect(state.facts.websiteUrl).toBeNull();
    expect(state.facts.bookingUrl).toBeNull();
    expect(state.facts.warmTransfer).toBe(false);
    expect(state.facts.smsBooks).toBe(true);
  });

  it("treats a non-object config payload as missing", async () => {
    const client = db({
      business_configs: { data: ["not-a-row"], error: null },
      businesses: { data: 4, error: null }
    });
    const state = await loadSalesModeState(OTHER, client as never);
    expect(state.enabled).toBe(false);
    expect(state.facts.businessName).toBe("this business");
  });

  it("points a menu page at the meeting listed first", async () => {
    const client = db({
      business_configs: {
        data: { sales_mode_enabled: true, sales_playbook: "Stored playbook." },
        error: null
      },
      booking_pages: {
        data: { enabled: true, slug: HQ_SLUG, token: "tok" },
        error: null
      },
      booking_meeting_types: {
        data: [
          {
            slug: "support-call",
            enabled: true,
            hidden: false,
            sort_order: 1,
            created_at: "2026-01-01T00:00:00.000Z"
          },
          {
            slug: "discovery-call",
            enabled: true,
            hidden: false,
            sort_order: 0,
            created_at: "2026-08-01T00:00:00.000Z"
          },
          {
            slug: "white-glove",
            enabled: true,
            hidden: true,
            sort_order: 2,
            created_at: "2026-08-02T00:00:00.000Z"
          }
        ],
        error: null
      }
    });
    const state = await loadSalesModeState(HQ_BUSINESS_ID, client as never);
    const link = siteUrl(`/book/${HQ_SLUG}/discovery-call`);
    expect(state.facts.bookingUrl).toBe(link);
    expect(state.playbook).toBe("Stored playbook.");
    const sms = await loadSalesModePrompt(HQ_BUSINESS_ID, "sms", client as never);
    const voice = await loadSalesModePrompt(HQ_BUSINESS_ID, "voice_inbound", client as never);
    expect(sms).toContain(link);
    expect(sms).toContain("let them pick their own time");
    expect(sms).not.toContain("You may offer a time and book it with the calendar tools.");
    expect(voice).toContain(link);
    expect(voice).toContain("You may offer a time and book it with the calendar tools.");
    expect(voice).not.toContain("pick their own time");
  });

  it("keeps the page URL when only one meeting is on the menu", async () => {
    const client = db({
      booking_pages: {
        data: { enabled: true, slug: "scarfairy", token: "tok" },
        error: null
      },
      booking_meeting_types: {
        data: [
          {
            slug: "virtual-consultation",
            enabled: true,
            hidden: false,
            sort_order: 0,
            created_at: "2026-08-01T00:00:00.000Z"
          }
        ],
        error: null
      }
    });
    const state = await loadSalesModeState(OTHER, client as never);
    expect(state.facts.bookingUrl).toBe(siteUrl("/book/scarfairy"));
  });

  it("throws when the meeting-type read fails", async () => {
    const client = db({
      booking_meeting_types: { data: null, error: { message: "meetings down" } }
    });
    await expect(loadSalesModeState(OTHER, client as never)).rejects.toThrow(
      "sales-mode booking_meeting_types: meetings down"
    );
  });

  it("throws when a read fails", async () => {
    const client = db({
      business_configs: { data: null, error: { message: "boom" } }
    });
    await expect(loadSalesModeState(OTHER, client as never)).rejects.toThrow("sales-mode business_configs: boom");
  });

  it("throws when the tool-settings read fails", async () => {
    const client = db({
      agent_tool_settings: { data: null, error: { message: "tools down" } }
    });
    await expect(loadSalesModeState(OTHER, client as never)).rejects.toThrow(
      "sales-mode agent_tool_settings: tools down"
    );
  });

  it("opens its own client when one is not passed", async () => {
    vi.mocked(createSupabaseServiceClient).mockResolvedValue(quiet as never);
    const state = await loadSalesModeState(OTHER);
    expect(createSupabaseServiceClient).toHaveBeenCalled();
    expect(state.enabled).toBe(false);
  });
});

describe("loadSalesModePrompt", () => {
  it("returns null while the toggle is off and the block once it is on", async () => {
    const off = await loadSalesModePrompt(OTHER, "sms", quiet as never);
    expect(off).toBeNull();
    const on = await loadSalesModePrompt(
      OTHER,
      "voice_inbound",
      db({
        business_configs: { data: { sales_mode_enabled: true, sales_playbook: null }, error: null }
      }) as never
    );
    expect(on).toContain("SALES MODE IS ON");
    expect(on).toContain("inbound call");
  });
});

describe("loadSalesModeState brand identity", () => {
  const BRANDY = { key: "brandy", displayName: "Brand Y" };
  const PAGES = [
    { enabled: true, slug: "example", token: null, brand_name: null, is_primary: true },
    { enabled: true, slug: "brand-y", token: null, brand_name: "Brand Y", is_primary: false },
    { enabled: true, slug: "brand-x", token: null, brand_name: "brandx", is_primary: false }
  ];
  const enabled = {
    business_configs: { data: { sales_mode_enabled: true, sales_playbook: null }, error: null },
    businesses: { data: { name: "Example Co" }, error: null }
  };

  it("links the brand page and names the brand in the facts", async () => {
    const client = db({ ...enabled, booking_pages: { data: PAGES, error: null } });
    const state = await loadSalesModeState(OTHER, client as never, { brandIdentity: BRANDY });
    expect(state.facts.businessName).toBe("Brand Y");
    expect(state.facts.bookingUrl).toBe(siteUrl("/book/brand-y"));
    const prompt = await loadSalesModePrompt(OTHER, "voice_inbound", client as never, {
      brandIdentity: BRANDY
    });
    expect(prompt).toContain(siteUrl("/book/brand-y"));
    expect(prompt).not.toContain(siteUrl("/book/example"));
  });

  it("matches the brand page by key too", async () => {
    const client = db({ ...enabled, booking_pages: { data: PAGES, error: null } });
    const state = await loadSalesModeState(OTHER, client as never, {
      brandIdentity: { key: "brandx", displayName: "Brand X" }
    });
    expect(state.facts.bookingUrl).toBe(siteUrl("/book/brand-x"));
  });

  it("falls back to the primary page when the brand has none", async () => {
    const client = db({
      ...enabled,
      booking_pages: { data: [PAGES[0]], error: null }
    });
    const state = await loadSalesModeState(OTHER, client as never, { brandIdentity: BRANDY });
    expect(state.facts.businessName).toBe("Brand Y");
    expect(state.facts.bookingUrl).toBe(siteUrl("/book/example"));
  });

  it("tolerates malformed page rows and a missing page list", async () => {
    const malformed = db({
      ...enabled,
      booking_pages: {
        data: [null, "bad", { enabled: "yes", slug: 4, token: 5, brand_name: 6, is_primary: "no" }],
        error: null
      }
    });
    const state = await loadSalesModeState(OTHER, malformed as never, {
      brandIdentity: BRANDY
    });
    expect(state.facts.bookingUrl).toBeNull();

    const missing = db({ ...enabled, booking_pages: { data: null, error: null } });
    const missingState = await loadSalesModeState(OTHER, missing as never, {
      brandIdentity: BRANDY
    });
    expect(missingState.facts.bookingUrl).toBeNull();
  });

  it("throws when the brand page read fails", async () => {
    const client = db({
      ...enabled,
      booking_pages: { data: null, error: { message: "pages down" } }
    });
    await expect(
      loadSalesModeState(OTHER, client as never, { brandIdentity: BRANDY })
    ).rejects.toThrow("sales-mode booking_pages: pages down");
  });
});

describe("loadSalesModeState brand page token ref", () => {
  it("uses the token when the brand page has no slug", async () => {
    const client = db({
      business_configs: { data: { sales_mode_enabled: true, sales_playbook: null }, error: null },
      businesses: { data: { name: "Example Co" }, error: null },
      booking_pages: {
        data: [
          { enabled: true, slug: "example", token: "tok-primary", brand_name: null, is_primary: true },
          { enabled: true, slug: null, token: "tok-y", brand_name: "Brand Y", is_primary: false }
        ],
        error: null
      }
    });
    const state = await loadSalesModeState(OTHER, client as never, {
      brandIdentity: { key: "brandy", displayName: "Brand Y" }
    });
    expect(state.facts.bookingUrl).toBe(siteUrl("/book/tok-y"));
  });
});
