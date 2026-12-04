/**
 * Page filter for the flow editor (src/lib/ai-flows/meta-page-filter.ts):
 * which flows listen to Meta events for a given connected Page.
 *
 * A flow matches a Page when it has a webhook trigger pinned to a Meta
 * source (a from_matches condition naming facebook_lead_ads, a comment
 * source, or a DM source) AND either it names no Page at all (it fires for
 * every Page's events) or one of its text conditions mentions this Page's
 * id, name, label, or linked IG account. Anything else (a manual flow, a
 * Zapier flow, a flow scoped to another Page) does not match.
 */
import { describe, expect, it } from "vitest";
import {
  flowMatchesMetaPage,
  META_PAGE_SOURCES,
  type MetaPageFilterOption
} from "@/lib/ai-flows/meta-page-filter";

const ACME: MetaPageFilterOption = {
  pageId: "p1",
  pageName: "Acme Bakery",
  label: "Main Page",
  instagramAccountId: "ig-1"
};
const SECOND: MetaPageFilterOption = {
  pageId: "p2",
  pageName: "Second Shop",
  label: null,
  instagramAccountId: "ig-2"
};
const PAGES = [ACME, SECOND];

function leadFlow(conditions: Array<Record<string, unknown>> = []) {
  return {
    trigger: {
      channel: "webhook",
      conditions: [{ type: "from_matches", value: "facebook_lead_ads" }, ...conditions]
    },
    steps: []
  };
}

describe("flowMatchesMetaPage", () => {
  it("matches a Meta lead flow with no Page condition for every Page", () => {
    expect(flowMatchesMetaPage(leadFlow(), ACME, PAGES)).toBe(true);
    expect(flowMatchesMetaPage(leadFlow(), SECOND, PAGES)).toBe(true);
  });

  it("matches a flow whose text condition names the Page, and only that Page", () => {
    const scoped = leadFlow([{ type: "contains", value: "Acme Bakery" }]);
    expect(flowMatchesMetaPage(scoped, ACME, PAGES)).toBe(true);
    expect(flowMatchesMetaPage(scoped, SECOND, PAGES)).toBe(false);
  });

  it("matches on a Page id, label, or linked IG account, case-insensitively", () => {
    expect(flowMatchesMetaPage(leadFlow([{ type: "contains", value: "p1" }]), ACME, PAGES)).toBe(
      true
    );
    expect(flowMatchesMetaPage(leadFlow([{ type: "contains", value: "main page" }]), ACME, PAGES)).toBe(
      true
    );
    expect(
      flowMatchesMetaPage(leadFlow([{ type: "contains", value: "IG-1" }]), ACME, PAGES)
    ).toBe(true);
    expect(flowMatchesMetaPage(leadFlow([{ type: "regex", value: "Acme" }]), ACME, PAGES)).toBe(
      true
    );
    expect(flowMatchesMetaPage(leadFlow([{ type: "contains", value: "p2" }]), ACME, PAGES)).toBe(
      false
    );
  });

  it("does not treat a lead-scoped condition as Page scoping", () => {
    // "Jane" matches a lead named Jane on any Page, so it says nothing
    // about which Page the flow listens to.
    const scoped = leadFlow([{ type: "contains", value: "Jane" }]);
    expect(flowMatchesMetaPage(scoped, ACME, PAGES)).toBe(true);
    expect(flowMatchesMetaPage(scoped, SECOND, PAGES)).toBe(true);
  });

  it("never matches a flow with no Meta source", () => {
    const manual = { trigger: { channel: "manual" }, steps: [] };
    expect(flowMatchesMetaPage(manual, ACME, PAGES)).toBe(false);
    const zapier = leadFlow().trigger
      ? {
          trigger: {
            channel: "webhook",
            conditions: [{ type: "from_matches", value: "zapier" }]
          },
          steps: []
        }
      : null;
    expect(flowMatchesMetaPage(zapier, ACME, PAGES)).toBe(false);
    expect(flowMatchesMetaPage(null, ACME, PAGES)).toBe(false);
    expect(flowMatchesMetaPage(undefined, ACME, PAGES)).toBe(false);
  });

  it("matches comment and DM flows, not just lead ads", () => {
    for (const source of META_PAGE_SOURCES) {
      const flow = {
        trigger: { channel: "webhook", conditions: [{ type: "from_matches", value: source }] },
        steps: []
      };
      expect(flowMatchesMetaPage(flow, ACME, PAGES)).toBe(true);
    }
  });

  it("matches through an additional trigger, not just the primary one", () => {
    const flow = {
      trigger: { channel: "manual" },
      triggers: [
        {
          channel: "webhook",
          conditions: [
            { type: "from_matches", value: "facebook_comment" },
            { type: "contains", value: "Second Shop" }
          ]
        }
      ],
      steps: []
    };
    expect(flowMatchesMetaPage(flow, SECOND, PAGES)).toBe(true);
    expect(flowMatchesMetaPage(flow, ACME, PAGES)).toBe(false);
  });

  it("ignores conditions on a non-Meta trigger when deciding scope", () => {
    // The Zapier trigger's "Acme Bakery" condition must not scope the
    // Meta trigger: the lead flow still fires for every Page.
    const flow = {
      trigger: {
        channel: "webhook",
        conditions: [{ type: "from_matches", value: "facebook_lead_ads" }]
      },
      triggers: [
        {
          channel: "webhook",
          conditions: [
            { type: "from_matches", value: "zapier" },
            { type: "contains", value: "Acme Bakery" }
          ]
        }
      ],
      steps: []
    };
    expect(flowMatchesMetaPage(flow, ACME, PAGES)).toBe(true);
    expect(flowMatchesMetaPage(flow, SECOND, PAGES)).toBe(true);
  });
});
