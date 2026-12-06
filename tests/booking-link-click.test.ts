/**
 * KYP platform support: booking link clicks and placeholder industry in
 * owner alerts (NCPO brief, Brian approved Dec 4, pt1418u).
 *
 * Hand-written cases from the brief, written fail-first against the
 * pre-change code:
 *   (1) Kyle style: booking click 24h before the Inactive step, expect no
 *       Inactive tag, James alert says opened calendar but did not book,
 *       one extra Calendly text.
 *   (2) Click 4 days before, expect normal Inactive.
 *   (3) Prefetch only, expect normal Inactive.
 *   (4) Cold alert lists clicks.
 *   (5) "Industry: your business" removed, "Industry: Real Estate" kept.
 *
 * The worker (supabase/functions/ai-flow-worker/index.ts) is Deno-side and
 * outside the vitest coverage gate, so its wiring is pinned here by source
 * assertions, the same style as tests/ai-flows-owner-alert-footer.test.ts.
 * The pure decision/formatting/query helpers live in
 * supabase/functions/_shared/ai_flows/booking_link_click.ts and are unit
 * tested against a stub Supabase client below.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BOOKING_LINK_CHECKED_VAR,
  BOOKING_LINK_CLICK_LOOKBACK_DAYS,
  BOOKING_LINK_CLICK_WINDOW_DAYS,
  BOOKING_LINK_NUDGE_SENT_VAR,
  BOOKING_LINK_REROUTED_VAR,
  bookingLinkCheckAppliesForRun,
  bookingClickNudgeText,
  bookingClickRerouteAlert,
  describeLinkDestination,
  findRecentBookingLinkClick,
  formatClickTime,
  formatLinkClickSummary,
  isBookingLinkUrl,
  isColdLeadOwnerAlert,
  linkDestinationPhrase,
  listRecentLinkClicks,
  recentBookingClick,
  type BookingLinkClick,
  type BookingLinkClickDb,
  type BookingLinkClickQuery
} from "../supabase/functions/_shared/ai_flows/booking_link_click";
import {
  dropPlaceholderIndustryClause,
  isPlaceholderIndustry
} from "../supabase/functions/_shared/ai_flows/industry_source";
import { planStep } from "../supabase/functions/_shared/ai_flows/steps";
import type { FlowStep } from "../supabase/functions/_shared/ai_flows/types";

const BUSINESS_ID = "056034a7-0000-4000-8000-000000000000";
const KYLE_PHONE = "+16025550142";
const CALENDLY_URL = "https://calendly.com/james-kyp-ads/my-free-scale-plan";
const PHOENIX = "America/Phoenix";
// Nov 30 2026, 9:03 AM MST: the moment flow b8c1709f sent the cold alert.
const ALERT_NOW = new Date("2026-11-30T16:03:00.000Z");
// Nov 29 2026, 9:04 AM MST: Kyle tapped the Calendly link, 24h before.
const KYLE_CLICK_AT = "2026-11-29T16:04:00.000Z";
// Nov 26 2026, 9:04 AM MST: 4 days before the alert, outside the window.
const OLD_CLICK_AT = "2026-11-26T16:04:00.000Z";

type LinkRow = {
  id: string;
  short_code: string;
  original_url: string;
  to_e164: string;
  tracked: boolean;
  created_at: string;
};
type ClickRow = {
  id: string;
  link_id: string;
  clicked_at: string;
  likely_prefetch: boolean;
};

/** Minimal thenable query builder over canned rows, in Supabase shape. */
function stubDb(
  links: LinkRow[],
  clicks: ClickRow[],
  errors: {
    linksError?: string;
    clicksError?: string;
    /** Make the read throw instead of answering, to cover the catch path. */
    throwOn?: "links" | "clicks";
    throwValue?: unknown;
    /**
     * Click rows appended AFTER the filters run, so a click for an
     * unknown link id can be pinned: the real query filters clicks to
     * known link ids, so this only happens if the DB surprises us.
     */
    rawClicks?: ClickRow[];
  } = {}
): BookingLinkClickDb {
  const db: BookingLinkClickDb = {
    from: (table: string) => ({
      select: () => {
        const filters: Array<{
          kind: "eq" | "in" | "gte";
          column: string;
          value: unknown;
        }> = [];
        const query = {
          eq: (column: string, value: unknown) => {
            filters.push({ kind: "eq", column, value });
            return query;
          },
          in: (column: string, values: unknown[]) => {
            filters.push({ kind: "in", column, value: values });
            return query;
          },
          gte: (column: string, value: string) => {
            filters.push({ kind: "gte", column, value });
            return query;
          },
          order: () => query,
          limit: () => query,
          then: (
            onFulfilled?: (
              value: { data: unknown; error: { message: string } | null }
            ) => unknown,
            onRejected?: (reason: unknown) => unknown
          ) => {
            const message =
              table === "sms_links" ? errors.linksError : errors.clicksError;
            if (
              (table === "sms_links" && errors.throwOn === "links") ||
              (table === "sms_link_clicks" && errors.throwOn === "clicks")
            ) {
              throw errors.throwValue ?? new Error("stub db threw");
            }
            // Apply the recorded filters the way Supabase would, so a
            // test for the tracked-only read cannot pass on unfiltered rows.
            let data: Array<Record<string, unknown>> =
              table === "sms_links" ? (links as unknown as Array<Record<string, unknown>>) : (clicks as unknown as Array<Record<string, unknown>>);
            for (const filter of filters) {
              if (filter.kind === "eq") {
                data = data.filter(
                  (row) => !(filter.column in row) || row[filter.column] === filter.value
                );
              } else if (filter.kind === "in") {
                const values = filter.value as unknown[];
                data = data.filter(
                  (row) => !(filter.column in row) || values.includes(row[filter.column])
                );
              } else {
                data = data.filter(
                  (row) =>
                    !(filter.column in row) ||
                    String(row[filter.column]) >= String(filter.value)
                );
              }
            }
            const result: { data: unknown; error: { message: string } | null } = message
              ? { data: null, error: { message } }
              : {
                  data:
                    table === "sms_link_clicks" && errors.rawClicks
                      ? [...data, ...(errors.rawClicks as unknown as Array<Record<string, unknown>>)]
                      : data,
                  error: null
                };
            return Promise.resolve(result).then(onFulfilled, onRejected);
          }
        };
        return query as unknown as BookingLinkClickQuery;
      }
    })
  };
  return db;
}

function kyleLink(overrides: Partial<LinkRow> = {}): LinkRow {
  return {
    id: "link-1",
    short_code: "2ak67bws",
    original_url: CALENDLY_URL,
    to_e164: KYLE_PHONE,
    tracked: true,
    created_at: "2026-11-29T16:00:00.000Z",
    ...overrides
  };
}

function click(overrides: Partial<ClickRow> = {}): ClickRow {
  return {
    id: "click-1",
    link_id: "link-1",
    clicked_at: KYLE_CLICK_AT,
    likely_prefetch: false,
    ...overrides
  };
}

function kyleClick(): BookingLinkClick {
  return {
    shortCode: "2ak67bws",
    originalUrl: CALENDLY_URL,
    label: "booking link",
    display: "calendly.com/james-kyp-ads/my-free-scale-plan",
    clickedAt: KYLE_CLICK_AT
  };
}

describe("booking link detection", () => {
  it("names calendly, cal.com, janeapp and /book/ destinations booking links", () => {
    expect(isBookingLinkUrl(CALENDLY_URL)).toBe(true);
    expect(isBookingLinkUrl("https://cal.com/james/intro")).toBe(true);
    expect(isBookingLinkUrl("https://clinic.janeapp.com/book")).toBe(true);
    expect(isBookingLinkUrl("https://example.com/book/consult")).toBe(true);
    expect(isBookingLinkUrl("https://example.com/pricing")).toBe(false);
    expect(isBookingLinkUrl("https://checkout.stripe.com/pay/abc")).toBe(false);
    expect(isBookingLinkUrl("not a url")).toBe(false);
  });

  it("labels destinations like link-click-notify.ts", () => {
    expect(describeLinkDestination(CALENDLY_URL).label).toBe("booking link");
    expect(describeLinkDestination("https://checkout.stripe.com/pay/abc").label).toBe(
      "payment link"
    );
    expect(describeLinkDestination("https://example.com/onboard/start").label).toBe(
      "signup questionnaire"
    );
    expect(describeLinkDestination("not a url")).toEqual({ label: "link", display: "link" });
    expect(linkDestinationPhrase(CALENDLY_URL)).toBe(
      "booking link: calendly.com/james-kyp-ads/my-free-scale-plan"
    );
    expect(linkDestinationPhrase("https://example.com/offer")).toBe("example.com/offer");
  });

  it("truncates a very long destination address", () => {
    const long = describeLinkDestination(`https://example.com/${"a".repeat(100)}`);
    expect(long.display).toHaveLength(60);
    expect(long.display.endsWith("...")).toBe(true);
  });
});

describe("formatClickTime", () => {
  it("renders the business zone time", () => {
    expect(formatClickTime(KYLE_CLICK_AT, PHOENIX)).toBe("Nov 29, 9:04 AM MST");
  });

  it("falls back to the raw value when the timestamp or zone is unusable", () => {
    expect(formatClickTime("not-a-date", PHOENIX)).toBe("not-a-date");
    expect(formatClickTime(KYLE_CLICK_AT, "Not/AZone")).toBe("2026-11-29T16:04:00.000Z");
  });
});

describe("findRecentBookingLinkClick (cases 1-3)", () => {
  const base = { businessId: BUSINESS_ID, toE164: KYLE_PHONE, now: ALERT_NOW };

  it("case 1: Kyle style booking click 24h before, found", async () => {
    const db = stubDb([kyleLink()], [click()]);
    const found = await findRecentBookingLinkClick(db, base);
    expect(found).toEqual(kyleClick());
  });

  it("case 2: click 4 days before is outside the 3 day window", async () => {
    const db = stubDb([kyleLink()], [click({ clicked_at: OLD_CLICK_AT })]);
    expect(await findRecentBookingLinkClick(db, base)).toBeNull();
    expect(BOOKING_LINK_CLICK_WINDOW_DAYS).toBe(3);
  });

  it("case 3: prefetch only is ignored", async () => {
    const db = stubDb([kyleLink()], [click({ likely_prefetch: true })]);
    expect(await findRecentBookingLinkClick(db, base)).toBeNull();
  });

  it("ignores untracked links and non booking destinations", async () => {
    const untracked = stubDb(
      [kyleLink({ tracked: false })],
      [click()]
    );
    expect(await findRecentBookingLinkClick(untracked, base)).toBeNull();
    const pricing = stubDb(
      [kyleLink({ original_url: "https://kypads.com/pricing" })],
      [click()]
    );
    expect(await findRecentBookingLinkClick(pricing, base)).toBeNull();
  });

  it("needs a lead phone and fails toward today on a read error", async () => {
    const db = stubDb([kyleLink()], [click()]);
    expect(await findRecentBookingLinkClick(db, { ...base, toE164: "" })).toBeNull();
    expect(
      await findRecentBookingLinkClick(stubDb([kyleLink()], [click()], { linksError: "boom" }), base)
    ).toBeNull();
    expect(
      await listRecentLinkClicks(stubDb([kyleLink()], [click()], { clicksError: "boom" }), base)
    ).toEqual([]);
  });
});

describe("recentBookingClick (pure window filter)", () => {
  it("picks the newest booking click inside the window", () => {
    const clicks: BookingLinkClick[] = [
      { ...kyleClick(), clickedAt: OLD_CLICK_AT },
      kyleClick()
    ];
    expect(recentBookingClick(clicks, ALERT_NOW)).toEqual(kyleClick());
    expect(recentBookingClick([clicks[0]], ALERT_NOW)).toBeNull();
    expect(recentBookingClick([], ALERT_NOW)).toBeNull();
    expect(
      recentBookingClick([{ ...kyleClick(), clickedAt: "not-a-date" }], ALERT_NOW)
    ).toBeNull();
  });

  it("keeps the newer click when an older one comes second", () => {
    // Both taps are inside the 3 day window; the second is older, so the
    // `at > newest` side is false and the first click stays the newest.
    const clicks: BookingLinkClick[] = [
      kyleClick(),
      { ...kyleClick(), clickedAt: "2026-11-29T10:04:00.000Z" }
    ];
    expect(recentBookingClick(clicks, ALERT_NOW)).toEqual(kyleClick());
  });
});

describe("coverage: defaults, root paths, and read failures", () => {
  it("names a booking host with no path and falls back to plain link", () => {
    expect(describeLinkDestination("https://calendly.com")).toEqual({
      label: "booking link",
      display: "calendly.com"
    });
    expect(describeLinkDestination("file:///")).toEqual({
      label: "link",
      display: "link"
    });
  });

  it("formats in the system zone when no zone is passed", () => {
    expect(formatClickTime(KYLE_CLICK_AT)).toMatch(/Nov 29/);
  });

  it("defaults now and days on the list and find helpers", async () => {
    const freshAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const db = stubDb([kyleLink()], [click({ clicked_at: freshAt })]);
    const listed = await listRecentLinkClicks(db, {
      businessId: BUSINESS_ID,
      toE164: KYLE_PHONE
    });
    expect(listed).toHaveLength(1);
    expect(
      await findRecentBookingLinkClick(db, {
        businessId: BUSINESS_ID,
        toE164: KYLE_PHONE
      })
    ).toEqual({ ...kyleClick(), clickedAt: freshAt });
  });

  it("defaults now and days on the pure window filter", () => {
    const freshAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    expect(recentBookingClick([{ ...kyleClick(), clickedAt: freshAt }])).toEqual({
      ...kyleClick(),
      clickedAt: freshAt
    });
  });

  it("answers [] when a read throws, Error or otherwise", async () => {
    const base = { businessId: BUSINESS_ID, toE164: KYLE_PHONE, now: ALERT_NOW };
    const errorThrow = stubDb([kyleLink()], [click()], {
      throwOn: "links",
      throwValue: new Error("db blew up")
    });
    expect(await listRecentLinkClicks(errorThrow, base)).toEqual([]);
    const stringThrow = stubDb([kyleLink()], [click()], {
      throwOn: "clicks",
      throwValue: "plain string failure"
    });
    expect(await listRecentLinkClicks(stringThrow, base)).toEqual([]);
  });

  it("skips a click whose link id has no link row", async () => {
    const db = stubDb([kyleLink()], [click()], {
      rawClicks: [click({ id: "click-orphan", link_id: "link-99" })]
    });
    const found = await listRecentLinkClicks(db, {
      businessId: BUSINESS_ID,
      toE164: KYLE_PHONE,
      now: ALERT_NOW
    });
    expect(found).toEqual([kyleClick()]);
  });
});

describe("listRecentLinkClicks and the cold alert summary (case 4)", () => {
  it("lists tracked non prefetch clicks for the contact in business time", async () => {
    const db = stubDb(
      [
        kyleLink(),
        kyleLink({
          id: "link-2",
          short_code: "9zz111aa",
          original_url: "https://kypads.com/pricing"
        })
      ],
      [
        click(),
        click({ id: "click-2", link_id: "link-2", clicked_at: "2026-11-28T18:30:00.000Z" }),
        click({ id: "click-3", likely_prefetch: true })
      ]
    );
    const found = await listRecentLinkClicks(db, {
      businessId: BUSINESS_ID,
      toE164: KYLE_PHONE,
      now: ALERT_NOW
    });
    expect(found).toHaveLength(2);
    expect(found[0].label).toBe("booking link");
    expect(found[1].label).toBe("kypads.com/pricing");
    expect(BOOKING_LINK_CLICK_LOOKBACK_DAYS).toBe(30);
  });

  it("formats the summary with the label and the business timezone time", () => {
    const summary = formatLinkClickSummary([kyleClick()], PHOENIX);
    expect(summary).toBe(
      "Link clicks:\n- booking link: calendly.com/james-kyp-ads/my-free-scale-plan (Nov 29, 9:04 AM MST)"
    );
    expect(formatLinkClickSummary([], PHOENIX)).toBe("");
  });

  it("recognizes cold lead and Inactive owner alerts", () => {
    expect(
      isColdLeadOwnerAlert("Website lead went cold: Kyle Weaver never replied.")
    ).toBe(true);
    expect(
      isColdLeadOwnerAlert(
        "Personal touch needed: Kyle Weaver went through all 5 touches over 8 days without replying"
      )
    ).toBe(true);
    expect(isColdLeadOwnerAlert("New lead: Kyle Weaver just came in.")).toBe(false);
  });

  it("does not match a mid-sequence update", () => {
    // A progress update mentions inactive / no reply without the lead
    // having gone cold; replacing it with the calendar reroute text would
    // mislead the owner about where the sequence is.
    for (const message of [
      "Touch 3 sent to Kyle Weaver, still no reply yet.",
      "Lead is inactive in the CRM, following up tomorrow.",
      "Kyle hasn't replied yet, sending another touch.",
      "No reply from Kyle so far, touch 4 goes out Monday.",
      "Kyle Weaver has not replied to the last 3 texts.",
      "Kyle Weaver is without replying to the last touch."
    ]) {
      expect(isColdLeadOwnerAlert(message)).toBe(false);
    }
  });

  it("matches the marked-Inactive completion form, narrowly", () => {
    // KYP's two live cold alerts, plus the bare completion form other
    // tenants may send on its own: the "marked ... Inactive" wording is
    // itself a completion signal, not a mid-sequence mention.
    for (const message of [
      "Personal touch needed: Kyle Weaver went through all 5 touches over 8 days without replying. I've marked them Inactive.",
      "Website lead went cold: Kyle Weaver never replied. Four touches, no reply. Marked Inactive, not deleted.",
      "Kyle Weaver was marked Inactive after the sequence ended.",
      "I've marked him Inactive.",
      "Marked her Inactive, not deleted."
    ]) {
      expect(isColdLeadOwnerAlert(message)).toBe(true);
    }
    // A bare "inactive" or "no reply" without the completion form is
    // still a mid-sequence update, not a cold alert.
    for (const message of [
      "Touch 3 sent to Kyle Weaver, still no reply yet.",
      "Lead is inactive in the CRM, following up tomorrow.",
      "Kyle Weaver is inactive for now, will retry next week."
    ]) {
      expect(isColdLeadOwnerAlert(message)).toBe(false);
    }
  });
});

describe("item A reroute copy (case 1)", () => {
  it("tells James the lead opened the calendar but did not book", () => {
    const alert = bookingClickRerouteAlert("Kyle Weaver", kyleClick(), PHOENIX, [kyleClick()]);
    expect(alert).toBe(
      "Kyle Weaver opened the calendar but didn't book (tapped the booking link Nov 29, 9:04 AM MST). Not marked Inactive."
    );
    expect(alert).not.toContain("—");
  });

  it("lists other clicks after the reroute line instead of repeating the tap", () => {
    const other: BookingLinkClick = {
      shortCode: "9zz111aa",
      originalUrl: "https://kypads.com/pricing",
      label: "kypads.com/pricing",
      display: "kypads.com/pricing",
      clickedAt: "2026-11-28T18:30:00.000Z"
    };
    const alert = bookingClickRerouteAlert("Kyle Weaver", kyleClick(), PHOENIX, [
      kyleClick(),
      other
    ]);
    expect(alert).toContain("Not marked Inactive.");
    expect(alert).toContain("Also tapped:\n- kypads.com/pricing (Nov 28, 11:30 AM MST)");
    expect(alert.match(/Nov 29, 9:04 AM MST/g)).toHaveLength(1);
  });

  it("the lead nudge re-sends the same booking link", () => {
    const text = bookingClickNudgeText("Kyle Weaver", CALENDLY_URL);
    expect(text).toContain(CALENDLY_URL);
    expect(text).toContain("Hi Kyle,");
    expect(text).not.toContain("—");
    expect(bookingClickNudgeText("", CALENDLY_URL)).toContain("Hi there,");
  });

  it("the reroute and the nudge are once per run markers", () => {
    expect(BOOKING_LINK_REROUTED_VAR).toBe("__booking_link_click_rerouted");
    expect(BOOKING_LINK_NUDGE_SENT_VAR).toBe("__booking_link_click_nudge_sent");
    expect(BOOKING_LINK_CHECKED_VAR).toBe("__booking_link_click_checked");
  });
});

describe("flow option checkBookingLinkBeforeInactive", () => {
  it("defaults on, an explicit false opts the flow out", () => {
    expect(bookingLinkCheckAppliesForRun(undefined)).toBe(true);
    expect(bookingLinkCheckAppliesForRun({ options: {} })).toBe(true);
    expect(bookingLinkCheckAppliesForRun({ options: { checkBookingLinkBeforeInactive: true } })).toBe(true);
    expect(
      bookingLinkCheckAppliesForRun({ options: { checkBookingLinkBeforeInactive: false } })
    ).toBe(false);
  });
});

describe("item C: placeholder industry (case 5)", () => {
  it("recognizes the placeholder family", () => {
    for (const value of [
      "your business",
      "your industry",
      "none",
      "n/a",
      "N/A",
      "other",
      "unknown"
    ]) {
      expect(isPlaceholderIndustry(value)).toBe(true);
    }
    expect(isPlaceholderIndustry("Real Estate")).toBe(false);
    expect(isPlaceholderIndustry("Excavation")).toBe(false);
  });

  it("drops the whole Industry clause inline and as its own line", () => {
    expect(
      dropPlaceholderIndustryClause(
        "New lead [Website]: Chrissy Randel. Industry: your business. Biggest challenge: getting more excavation jobs."
      )
    ).toBe(
      "New lead [Website]: Chrissy Randel. Biggest challenge: getting more excavation jobs."
    );
    expect(
      dropPlaceholderIndustryClause("New lead: Danielle Grey\nIndustry: N/A\nPhone: +16025550100")
    ).toBe("New lead: Danielle Grey\nPhone: +16025550100");
    expect(dropPlaceholderIndustryClause("Industry: your business")).toBe("");
  });

  it("keeps a real industry", () => {
    const body =
      "New lead [Website]: John Luis. Industry: Real Estate. Biggest challenge: leads.";
    expect(dropPlaceholderIndustryClause(body)).toBe(body);
  });

  it("keeps a real industry that starts with a placeholder word", () => {
    // The placeholder is the whole value; "Other Services" or "Unknown
    // trades" is a real industry, not the placeholder "Other" / "Unknown".
    for (const body of [
      "New lead [Website]: Chrissy Randel. Industry: Other Services. Biggest challenge: getting more excavation jobs.",
      "Industry: None of the above",
      "Industry: Unknown trades",
      "Industry: your business type",
      "Industry: Other Construction",
      "New lead: Danielle Grey\nIndustry: Other Services\nPhone: +16025550100"
    ]) {
      expect(dropPlaceholderIndustryClause(body)).toBe(body);
    }
  });

  it("still drops a placeholder followed by punctuation or end of line", () => {
    expect(dropPlaceholderIndustryClause("Industry: Other.")).toBe("");
    expect(dropPlaceholderIndustryClause("Industry: Other, and more")).toBe("and more");
    expect(dropPlaceholderIndustryClause("Industry: your business.")).toBe("");
    expect(dropPlaceholderIndustryClause("Industry: N/A.")).toBe("");
  });

  it("returns the body unchanged when nothing matched", () => {
    // Double spaces, a blank line, and a space before a period all survive:
    // with no placeholder there is nothing to normalize.
    const body = "New lead:  Kyle Weaver\n\nPhone: +16025550100 .";
    expect(dropPlaceholderIndustryClause(body)).toBe(body);
  });

  it("touches only the matched lines and keeps blank lines", () => {
    const body =
      "New lead:  Kyle Weaver\n\nIndustry: your business\nPhone: +16025550100";
    expect(dropPlaceholderIndustryClause(body)).toBe(
      "New lead:  Kyle Weaver\n\nPhone: +16025550100"
    );
    // A non-matched line keeps its own spacing even when a sibling matched.
    expect(
      dropPlaceholderIndustryClause(
        "New lead:  Kyle Weaver\nIndustry: your business\nPhone: +16025550100"
      )
    ).toBe("New lead:  Kyle Weaver\nPhone: +16025550100");
  });

  it("the planner drops the placeholder from owner alerts only", () => {
    const step: FlowStep = {
      id: "s_notify",
      type: "notify_owner",
      message:
        "New lead [{{vars.route}}]: {{vars.lead_name}}. Industry: {{vars.lead_industry}}. Biggest challenge: {{vars.challenge}}."
    };
    const plan = planStep(step, {
      vars: {
        route: "Website",
        lead_name: "Chrissy Randel",
        lead_industry: "your business",
        challenge: "getting more jobs"
      }
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok || plan.action.kind !== "notify_owner") return;
    expect(plan.action.message).not.toContain("Industry:");
    expect(plan.action.message).toContain("Biggest challenge: getting more jobs");
    expect(plan.action.message).toContain("Chrissy Randel");

    const real = planStep(step, {
      vars: {
        route: "Website",
        lead_name: "John Luis",
        lead_industry: "Real Estate",
        challenge: "leads"
      }
    });
    expect(real.ok).toBe(true);
    if (!real.ok || real.action.kind !== "notify_owner") return;
    expect(real.action.message).toContain("Industry: Real Estate");

    const team = planStep(
      { id: "s_notify", type: "notify_lead_owner", message: "New lead. Industry: your business." },
      { vars: {} }
    );
    expect(team.ok).toBe(true);
    if (!team.ok || team.action.kind !== "notify_lead_owner") return;
    expect(team.action.message).not.toContain("Industry:");

    // Lead facing texts keep reading naturally: the industry var stays.
    const lead = planStep(
      {
        id: "s_text",
        type: "send_sms",
        to: "{{vars.lead_phone}}",
        body: "Here is what that would realistically produce in {{vars.lead_industry}}."
      },
      {
        vars: { lead_phone: "+16025550142", lead_industry: "your business" },
        trigger: {}
      }
    );
    expect(lead.ok).toBe(true);
    if (!lead.ok || lead.action.kind !== "send_sms") return;
    expect(lead.action.body).toContain("your business");
  });
});

describe("worker wiring pins", () => {
  const worker = readFileSync("supabase/functions/ai-flow-worker/index.ts", "utf8");
  const schema = readFileSync("src/lib/ai-flows/schema.ts", "utf8");
  const compile = readFileSync("src/lib/ai-flows/compile.ts", "utf8");

  it("the executor checks booking clicks before a cold owner alert", () => {
    const start = worker.indexOf('case "notify_owner":');
    expect(start).toBeGreaterThan(-1);
    const end = worker.indexOf('case "notify_lead_owner":', start);
    const fn = worker.slice(start, end);
    expect(fn).toContain("applyBookingLinkClickToOwnerAlert");
  });

  it("the executor guards the Inactive tag in update_contact", () => {
    const start = worker.indexOf('case "update_contact":');
    expect(start).toBeGreaterThan(-1);
    const end = worker.indexOf('case "classify":', start);
    const fn = worker.slice(start, end);
    expect(fn).toContain("maybeRerouteInactiveForBookingClick");
  });

  it("the flow option reaches the run scope like skipIfBooked", () => {
    expect(worker).toContain("bookingLinkCheckAppliesForRun");
    expect(worker).toContain("scope.bookingLinkCheckApplies");
  });

  it("the cold owner alert lookup coerces the lead phone like the step does", () => {
    // sms_links.to_e164 and the step's action.e164 are coerced with
    // coerceDialableE164; a loose NANP lead phone must be coerced the same
    // way before the click lookup, or the lookup finds nothing.
    const start = worker.indexOf("function applyBookingLinkClickToOwnerAlert");
    expect(start).toBeGreaterThan(-1);
    const end = worker.indexOf("function maybeRerouteInactiveForBookingClick", start);
    const fn = worker.slice(start, end);
    expect(fn).toContain("coerceDialableE164");
    expect(fn).not.toContain("toE164: phone");
  });

  it("the Inactive guard looks up clicks for the contact being updated", () => {
    // The step's phoneVar may be something other than lead_phone; the
    // click lookup and the nudge must use the step's own coerced number
    // (action.e164), not the raw lead_phone var.
    const start = worker.indexOf("function maybeRerouteInactiveForBookingClick");
    expect(start).toBeGreaterThan(-1);
    const end = worker.indexOf("function bookingLinkNudgeQuiet", start);
    const fn = worker.slice(start, end);
    expect(fn).not.toContain("bookingLinkLeadPhone");
    expect(fn).toContain("action.e164");
  });

  it("the lead nudge gets the raw lead name, not the \"This lead\" fallback", () => {
    // bookingLinkLeadName falls back to the owner-facing "This lead";
    // that value must only feed the owner alert. The lead-facing nudge
    // gets the raw lead_name (empty when absent) so a nameless lead
    // hears "Hi there," instead of "Hi This,".
    const start = worker.indexOf("function maybeRerouteInactiveForBookingClick");
    expect(start).toBeGreaterThan(-1);
    const end = worker.indexOf("async function notifyOwnerStep", start);
    const fn = worker.slice(start, end);
    expect(fn).toContain("bookingClickNudgeText(bookingLinkLeadNameRaw(scope), recent.originalUrl)");
    expect(fn).not.toContain("bookingClickNudgeText(leadName,");
    // The owner alert keeps the fallback.
    expect(fn).toContain("bookingClickRerouteAlert(leadName, recent, zone, clicks)");
  });

  it("the cold owner alert path reads the rerouted flag before rerouting", () => {
    // A flow that tags Inactive before the cold alert already sent the
    // calendar alert from the update_contact path; the notify_owner path
    // must not send it a second time.
    const start = worker.indexOf("function applyBookingLinkClickToOwnerAlert");
    expect(start).toBeGreaterThan(-1);
    const end = worker.indexOf("function maybeRerouteInactiveForBookingClick", start);
    const fn = worker.slice(start, end);
    // A read of the flag (not the set that already follows the reroute):
    // the notify_owner path must check it before rerouting.
    const flagRead = fn.indexOf('BOOKING_LINK_REROUTED_VAR] !== "1"');
    expect(flagRead).toBeGreaterThan(-1);
    const rerouteAt = fn.indexOf("bookingClickRerouteAlert");
    expect(rerouteAt).toBeGreaterThan(-1);
    expect(flagRead).toBeLessThan(rerouteAt);
  });

  it("the cold owner alert path skips with a recorded reason when already rerouted", () => {
    // update_contact already sent the calendar alert and set the flag;
    // the owner already has the calendar alert with the click info, so
    // sending the cold text again would restate "marked Inactive" after
    // the reroute said otherwise. The alert is skipped, not appended to.
    const start = worker.indexOf("function applyBookingLinkClickToOwnerAlert");
    expect(start).toBeGreaterThan(-1);
    const end = worker.indexOf("function maybeRerouteInactiveForBookingClick", start);
    const fn = worker.slice(start, end);
    const flagSet = fn.indexOf('BOOKING_LINK_REROUTED_VAR] === "1"');
    expect(flagSet).toBeGreaterThan(-1);
    const nullAt = fn.indexOf("return null", flagSet);
    expect(nullAt).toBeGreaterThan(-1);
    const summaryAt = fn.indexOf("formatLinkClickSummary", nullAt);
    expect(summaryAt).toBeGreaterThan(-1);
    // The skip is recorded: the notify_owner case returns a skipped
    // outcome carrying the reason, mirroring the skipHomeLightDetailsNotify
    // branch above it.
    const caseStart = worker.indexOf('case "notify_owner":');
    expect(caseStart).toBeGreaterThan(-1);
    const caseEnd = worker.indexOf('case "notify_lead_owner":', caseStart);
    const notifyCase = worker.slice(caseStart, caseEnd);
    expect(notifyCase).toContain("booking_link_click_rerouted");
    expect(notifyCase).toContain("skipped: true");
  });

  it("the booking nudge quiet plan carries the flow time window days", () => {
    // The extra booking text from update_contact is outside the flow
    // time-window gate, so its fallback quiet plan must carry daysOfWeek
    // (the windows list does not exist on FlowTimeWindow) into the
    // quiet-hours decision, and sendSmsStep must pass it through.
    const start = worker.indexOf("function bookingLinkNudgeQuiet");
    expect(start).toBeGreaterThan(-1);
    const end = worker.indexOf("function applyBookingLinkClickToOwnerAlert", start);
    const fn = worker.slice(start, end);
    expect(fn).toContain("daysOfWeek");
    const sendStart = worker.indexOf("async function sendSmsStep");
    expect(sendStart).toBeGreaterThan(-1);
    const sendEnd = worker.indexOf("async function sendSmsStepWithRetry", sendStart);
    const sendFn = worker.slice(sendStart, sendEnd);
    expect(sendFn).toContain("daysOfWeek: action.quiet.daysOfWeek");
  });

  it("the schema keeps the option through validation and salvage", () => {
    expect(schema).toContain("checkBookingLinkBeforeInactive");
    expect(schema).toContain("checkBookingLinkBeforeInactive: z.boolean().optional()");
  });

  it("the compile prompt documents the option", () => {
    expect(compile).toContain("checkBookingLinkBeforeInactive");
  });
});
