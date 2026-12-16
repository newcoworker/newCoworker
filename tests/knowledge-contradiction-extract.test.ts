import { describe, expect, it } from "vitest";
import {
  collapsedExcerptSpans,
  dayQualifiedExcerptSpans,
  dayQualifierForConflict,
  daySegmentOccurrenceKinds,
  daySentenceSpans,
  extractFacts,
  moneySpellings,
  moneyValuesAgree,
  plainHoursOccurrences,
  replaceExactMoneySpellings,
  type ExtractInput
} from "@/lib/knowledge-contradictions/extract";

import {
  DAY_BINDING_CORPUS,
  daysForKey,
  type CorpusRange
} from "./knowledge-contradiction-corpus";

function input(text: string, overrides: Partial<ExtractInput> = {}): ExtractInput {
  return {
    source: "identity",
    location: "identity.md",
    ref: { kind: "identity" },
    text,
    ...overrides
  };
}

describe("knowledge-contradiction extract", () => {
  it("extracts a weekly rate and normalizes it to monthly", () => {
    const facts = extractFacts(input("Our rate is $100/week."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.factKey).toBe("price");
    expect(facts[0]?.displayValue).toBe("$100/week");
    expect(facts[0]?.normalized).toBeCloseTo((100 * 52) / 12, 5);
  });

  it("records the unit on price facts and leaves it off other facts", () => {
    expect(extractFacts(input("Our rate is $100/week."))[0]?.unit).toBe("week");
    expect(extractFacts(input("Ad spend runs $25-$30/day."))[0]?.unit).toBe("day");
    expect(extractFacts(input("Setup fee is $500."))[0]?.unit).toBeNull();
    expect(extractFacts(input("We are open 9am-5pm every weekday."))[0]?.unit).toBeUndefined();
    expect(extractFacts(input("Call us at (480) 555-1234."))[0]?.unit).toBeUndefined();
  });

  it("extracts a monthly rate on the same fact key", () => {
    const facts = extractFacts(input("Membership is $800/month."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.factKey).toBe("price");
    expect(facts[0]?.normalized).toBe(800);
  });

  it("keeps a daily rate on its own family key, apart from the weekly fee", () => {
    const daily = extractFacts(input("Ad spend runs $25-$30/day."));
    expect(daily).toHaveLength(1);
    expect(daily[0]?.factKey).toBe("price:daily");
    expect(daily[0]?.factLabel).toBe("daily price");
    expect(daily[0]?.normalized).toBe(750);
  });

  it("extracts a yearly rate onto the monthly key", () => {
    const yearly = extractFacts(input("Annual plan is $1200/year."));
    expect(yearly).toHaveLength(1);
    expect(yearly[0]?.factKey).toBe("price");
    expect(yearly[0]?.normalized).toBe(100);
  });

  it("extracts per-visit and per-each rates onto the session key", () => {
    const visit = extractFacts(input("Drop-in is $60/visit."));
    expect(visit).toHaveLength(1);
    expect(visit[0]?.factKey).toBe("price:session");
    expect(visit[0]?.normalized).toBe(60);
    const each = extractFacts(input("One class is $40 each."));
    expect(each).toHaveLength(1);
    expect(each[0]?.factKey).toBe("price:session");
    expect(each[0]?.normalized).toBe(40);
  });

  it("reads 'each week' as a weekly rate, not a session price", () => {
    // Bugbot (round 36, c7BDhFa): the money matcher treated "each"
    // as a finished unit and stopped, so "$50 each week" landed on
    // price:session instead of the recurring rate key. "each" now
    // takes a following time unit.
    const week = extractFacts(input("Plan is $50 each week."));
    expect(week).toHaveLength(1);
    expect(week[0]?.displayValue).toBe("$50 each week");
    expect(week[0]?.factKey).toBe("price");
    expect(week[0]?.normalized).toBe((50 * 52) / 12);
    const month = extractFacts(input("Plan is $50 each month."));
    expect(month).toHaveLength(1);
    expect(month[0]?.displayValue).toBe("$50 each month");
    expect(month[0]?.factKey).toBe("price");
    expect(month[0]?.normalized).toBe(50);
    const day = extractFacts(input("Plan is $50 each day."));
    expect(day).toHaveLength(1);
    expect(day[0]?.displayValue).toBe("$50 each day");
    expect(day[0]?.factKey).toBe("price:daily");
    expect(day[0]?.normalized).toBe(50 * 30);
    const year = extractFacts(input("Plan is $50 each year."));
    expect(year).toHaveLength(1);
    expect(year[0]?.displayValue).toBe("$50 each year");
    expect(year[0]?.factKey).toBe("price");
    expect(year[0]?.normalized).toBe(50 / 12);
    const hour = extractFacts(input("Plan is $50 each hour."));
    expect(hour).toHaveLength(1);
    expect(hour[0]?.displayValue).toBe("$50 each hour");
    expect(hour[0]?.factKey).toBe("price:hourly");
    expect(hour[0]?.normalized).toBe(50);
    // Bare "each" still reads as a session price.
    expect(extractFacts(input("One class is $40 each."))[0]?.factKey).toBe("price:session");
  });

  it("parses thousands separators instead of reading $1,200 as $1", () => {
    const facts = extractFacts(input("Membership is $1,200/month."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.displayValue).toBe("$1,200/month");
    expect(facts[0]?.factKey).toBe("price");
    expect(facts[0]?.normalized).toBe(1200);
    const ranged = extractFacts(input("Plans run $1,000-$2,500/month."));
    expect(ranged).toHaveLength(1);
    expect(ranged[0]?.displayValue).toBe("$1,000-$2,500/month");
    expect(ranged[0]?.normalized).toBe(1000);
    expect(ranged[0]?.rangeHigh).toBe(2500);
  });

  it("does not swallow the next word after a bare amount", () => {
    const up = extractFacts(input("Setup is $500 and up."));
    expect(up).toHaveLength(1);
    expect(up[0]?.displayValue).toBe("$500");
    expect(up[0]?.factKey).toBe("price:amount");
    const person = extractFacts(input("A session is $100 person."));
    expect(person).toHaveLength(1);
    expect(person[0]?.displayValue).toBe("$100");
    expect(person[0]?.factKey).toBe("price:amount");
  });

  it("still reads a, per, and slash connectors only before a real unit", () => {
    expect(extractFacts(input("Rate is $100 a week."))[0]?.displayValue).toBe("$100 a week");
    expect(extractFacts(input("Rate is $100 per week."))[0]?.displayValue).toBe("$100 per week");
    expect(extractFacts(input("Rate is $100/week."))[0]?.displayValue).toBe("$100/week");
    expect(extractFacts(input("Rate is $100 an hour."))[0]?.displayValue).toBe("$100 an hour");
    expect(extractFacts(input("Rate is $100 each."))[0]?.displayValue).toBe("$100 each");
  });
  it("finds every spelling of one money value", () => {
    expect(
      moneySpellings("Rate is $100/week ($100 per week), not $200/week.", "price", {
        normalized: (100 * 52) / 12
      })
    ).toEqual(["$100/week", "$100 per week"]);
    expect(
      moneySpellings("$100/week and $100/week again.", "price", {
        normalized: (100 * 52) / 12
      })
    ).toEqual(["$100/week"]);
    expect(
      moneySpellings("Plans run $100-$150/week.", "price", {
        normalized: (100 * 52) / 12,
        rangeHigh: (150 * 52) / 12
      })
    ).toEqual(["$100-$150/week"]);
    expect(
      moneySpellings("Drop-in is $50-$75/session.", "price:session", {
        normalized: 50,
        rangeHigh: 75
      })
    ).toEqual(["$50-$75/session"]);
  });

  it("returns only exact spellings of the target value, never a nearby price", () => {
    const week100 = { normalized: (100 * 52) / 12, unit: "week" as const };
    // Both writings of $100/week come back; $109/week next to them does not.
    expect(
      moneySpellings("Rate is $100/week ($100 per week), not $109/week.", "price", week100)
    ).toEqual(["$100/week", "$100 per week"]);
    // The same number in another unit is a different price, not a spelling.
    expect(moneySpellings("Rate is $100/month.", "price", week100)).toEqual([]);
    expect(
      moneySpellings("Rate is $100/week.", "price", {
        normalized: 100,
        unit: "month" as const
      })
    ).toEqual([]);
    // A point inside a range is not a spelling of the range, and a range
    // containing a point is not a spelling of the point.
    const range = {
      normalized: (100 * 52) / 12,
      rangeHigh: (150 * 52) / 12,
      unit: "week" as const
    };
    expect(moneySpellings("Plans run $100/week.", "price", range)).toEqual([]);
    expect(moneySpellings("Plans run $100-$150/week.", "price", week100)).toEqual([]);
    expect(moneySpellings("Plans run $100-$150/week.", "price", range)).toEqual([
      "$100-$150/week"
    ]);
    // A nearby range is not a spelling either.
    expect(
      moneySpellings("Plans run $100-$140/week.", "price", range)
    ).toEqual([]);
    // A bare amount is a spelling of a bare target.
    expect(
      moneySpellings("Setup is $500.", "price:amount", { normalized: 500, unit: null })
    ).toEqual(["$500"]);
    expect(
      moneySpellings("Setup is $500.", "price:amount", { normalized: 600, unit: null })
    ).toEqual([]);
  });

  it("skips unparseable amounts when finding spellings", () => {
    expect(
      moneySpellings(`Founders rate is $${"9".repeat(400)} and the rate is $100/week.`, "price", {
        normalized: (100 * 52) / 12
      })
    ).toEqual(["$100/week"]);
    expect(
      moneySpellings(`Plans run $100-$${"9".repeat(400)}/week.`, "price", {
        normalized: (100 * 52) / 12
      })
    ).toHaveLength(1);
  });
  it("skips a money match too large to be finite", () => {
    const facts = extractFacts(input(`Founders rate is $${"9".repeat(400)}.`));
    expect(facts.filter((f) => f.kind === "price")).toHaveLength(0);
  });

  it("replaces only whole money mentions that are exact spellings of the target", () => {
    const week100 = { normalized: (100 * 52) / 12, unit: "week" as const };
    // A range that contains the target is a different value, not a spelling.
    expect(
      replaceExactMoneySpellings("Range plan is $50-$100/week.", "price", week100, "$200/week")
    ).toBe("Range plan is $50-$100/week.");
    // The whole range itself is replaced when it is the target.
    expect(
      replaceExactMoneySpellings(
        "Range plan is $50-$100/week.",
        "price",
        { normalized: (50 * 52) / 12, rangeHigh: (100 * 52) / 12, unit: "week" as const },
        "$60-$120/week"
      )
    ).toBe("Range plan is $60-$120/week.");
    // A decimal amount that starts with the target's digits is untouched.
    expect(
      replaceExactMoneySpellings("Setup is $100.50, rate is $100/week.", "price", week100, "$200/week")
    ).toBe("Setup is $100.50, rate is $200/week.");
    // A thousands-separated amount that starts with the target's digits is untouched.
    expect(
      replaceExactMoneySpellings(
        "Budget is $100,000, rate is $100/week.",
        "price",
        week100,
        "$200/week"
      )
    ).toBe("Budget is $100,000, rate is $200/week.");
    // Every spelling of the target is replaced, including the per form.
    expect(
      replaceExactMoneySpellings(
        "Rate is $100/week ($100 per week).",
        "price",
        week100,
        "$200/week"
      )
    ).toBe("Rate is $200/week ($200/week).");
    // A bare amount is replaced only as a whole mention, never inside
    // a decimal or a thousands-separated amount.
    expect(
      replaceExactMoneySpellings(
        "Setup is $100.50, budget is $100,000, fee is $100.",
        "price:amount",
        { normalized: 100, unit: null },
        "$200"
      )
    ).toBe("Setup is $100.50, budget is $100,000, fee is $200.");
    // A nearby price is never a spelling of the target.
    expect(
      replaceExactMoneySpellings("Premium is $109/week.", "price", week100, "$200/week")
    ).toBe("Premium is $109/week.");
  });

  it("keeps hourly and per-session rates on their own keys", () => {
    const facts = extractFacts(input("Coaching is $50/hour. A consult is $75/session."));
    expect(facts.map((f) => f.factKey)).toEqual(["price:hourly", "price:session"]);
    expect(facts.map((f) => f.normalized)).toEqual([50, 75]);
  });

  it("keeps a bare amount off the rate key", () => {
    const facts = extractFacts(input("Setup fee is $500."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.factKey).toBe("price:amount");
    expect(facts[0]?.normalized).toBe(500);
  });

  it("extracts a range by its low end and keeps the high end", () => {
    const facts = extractFacts(input("Plans run $100-$150/week."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.displayValue).toBe("$100-$150/week");
    expect(facts[0]?.normalized).toBeCloseTo((100 * 52) / 12, 5);
    expect(facts[0]?.rangeHigh).toBeCloseTo((150 * 52) / 12, 5);
    const daily = extractFacts(input("Ad spend runs $25-$30/day."));
    expect(daily[0]?.normalized).toBe(750);
    expect(daily[0]?.rangeHigh).toBe(900);
    const session = extractFacts(input("Drop-in is $50-$75/session."));
    expect(session[0]?.normalized).toBe(50);
    expect(session[0]?.rangeHigh).toBe(75);
    expect(extractFacts(input("Rate is $100/week."))[0]?.rangeHigh).toBeUndefined();
  });

  it("agrees a range with any amount inside it", () => {
    expect(moneyValuesAgree({ normalized: 750, rangeHigh: 900 }, { normalized: 900 })).toBe(true);
    expect(moneyValuesAgree({ normalized: 750, rangeHigh: 900 }, { normalized: 750 })).toBe(true);
    expect(moneyValuesAgree({ normalized: 750, rangeHigh: 900 }, { normalized: 825 })).toBe(true);
    expect(moneyValuesAgree({ normalized: 750, rangeHigh: 900 }, { normalized: 1200 })).toBe(false);
    expect(moneyValuesAgree({ normalized: 750, rangeHigh: 900 }, { normalized: 750, rangeHigh: 900 })).toBe(true);
    expect(moneyValuesAgree({ normalized: 750, rangeHigh: 900 }, { normalized: 870, rangeHigh: 1050 })).toBe(true);
    expect(moneyValuesAgree({ normalized: 100 }, { normalized: 110 })).toBe(false);
    expect(moneyValuesAgree({ normalized: 100 }, { normalized: 112 })).toBe(false);
    // The same range with its unit carried still agrees with an amount
    // inside it (KYP $25-$30/day vs $30/day) and not with one outside it.
    expect(
      moneyValuesAgree(
        { normalized: 750, rangeHigh: 900, unit: "day" },
        { normalized: 900, unit: "day" }
      )
    ).toBe(true);
    expect(
      moneyValuesAgree(
        { normalized: 750, rangeHigh: 900, unit: "day" },
        { normalized: 1200, unit: "day" }
      )
    ).toBe(false);
  });

  it("dedupes the same value twice in one source", () => {
    const facts = extractFacts(input("$100/week. Yes, $100/week."));
    expect(facts).toHaveLength(1);
  });

  it("keeps a range beside a point with the same low end in one source", () => {
    // Bugbot (round 34, c7A_DEi): the same-source price dedupe keyed on
    // factKey + normalized and ignored rangeHigh, so a point seen before
    // a range with the same low end dropped the range, and a later amount
    // inside the range was stored as a conflict. The dedupe key now
    // carries rangeHigh, so the point and the range are two facts.
    const facts = extractFacts(input("Ad spend is $25/day. Typical range $25-$30/day."));
    expect(facts).toHaveLength(2);
    expect(facts.map((f) => f.displayValue)).toEqual(["$25/day", "$25-$30/day"]);
    expect(facts[0]?.rangeHigh).toBeUndefined();
    expect(facts[1]?.rangeHigh).toBe(900);
  });

  it("still dedupes the same range twice in one source", () => {
    const facts = extractFacts(input("Ad spend runs $25-$30/day. Yes, $25-$30/day."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.rangeHigh).toBe(900);
  });

  it("keeps equivalent spellings across units as two facts in one source", () => {
    // Bugbot (round 35, c7BCNb1): the same-source price dedupe keyed on
    // factKey + normalized, so $100/month and $1200/year in one source
    // collapsed to the first spelling, and isExactSpelling later replaced
    // only that spelling, so the other stayed live and the next sweep
    // reopened the conflict. The dedupe key now carries the raw unit and
    // amount, so both spellings are facts.
    const facts = extractFacts(input("Membership is $100/month, or $1200/year."));
    expect(facts).toHaveLength(2);
    expect(facts.map((f) => f.displayValue)).toEqual(["$100/month", "$1200/year"]);
    expect(facts.map((f) => f.normalized)).toEqual([100, 100]);
  });

  it("still dedupes the same price spelling twice in one source", () => {
    expect(extractFacts(input("Membership is $100/month. Yes, $100/month."))).toHaveLength(1);
    expect(extractFacts(input("Rate is $100/week ($100 per week)."))).toHaveLength(1);
  });

  it("keeps a day abbreviation with its hours instead of cutting the day off", () => {
    // Bugbot (round 35, c7BCNbp): sentenceSpan and sentenceSpans treated
    // every period as a sentence boundary, so "Mon. 9am-5pm" cut the day
    // off the hours, bindRangeDays stored bare hours, and different days
    // collided as one fact. A period ending a known day abbreviation (or
    // a.m./p.m.) no longer splits the sentence when it continues.
    const facts = extractFacts(input("Mon. 9am-5pm. Tue. 10am-2pm."));
    expect(facts).toHaveLength(2);
    expect(facts.map((f) => f.factKey)).toEqual(["hours:monday", "hours:tuesday"]);
    expect(facts.map((f) => f.normalized)).toEqual([`${9 * 60}-${17 * 60}`, `${10 * 60}-${14 * 60}`]);
  });

  it("keeps two days with the same hours as separate facts when written with abbreviations", () => {
    const facts = extractFacts(input("Mon. 9am-5pm. Tue. 9am-5pm."));
    expect(facts).toHaveLength(2);
    expect(facts.map((f) => f.factKey)).toEqual(["hours:monday", "hours:tuesday"]);
    expect(facts.map((f) => f.normalized)).toEqual([`${9 * 60}-${17 * 60}`, `${9 * 60}-${17 * 60}`]);
  });

  it("keeps abbreviated Tues and Thurs with their hours", () => {
    const facts = extractFacts(input("Tues. 9am-5pm. Thurs. 10am-2pm."));
    expect(facts).toHaveLength(2);
    expect(facts.map((f) => f.factKey)).toEqual(["hours:tuesday", "hours:thursday"]);
  });

  it("does not split a sentence on the periods inside a.m. and p.m.", () => {
    expect(
      extractFacts(input("Mon. 9am-5pm, open at 9 a.m. sharp."))[0]?.factKey
    ).toBe("hours:monday");
    expect(
      extractFacts(input("Mon. 9am-5pm, doors close at 5 p.m. sharp."))[0]?.factKey
    ).toBe("hours:monday");
    expect(
      extractFacts(input("Doors open 9 a.m. Mon. 9am-5pm."))[0]?.factKey
    ).toBe("hours:monday");
  });

  it("still ends the sentence when a capital letter follows a day abbreviation", () => {
    // "Mon." ends the sentence here, so the range belongs to Tuesday,
    // not Monday: the abbreviation only holds the span open when the
    // sentence continues after it.
    expect(extractFacts(input("We are closed Mon. Open 9am-5pm Tue."))[0]?.factKey).toBe(
      "hours:tuesday"
    );
  });

  it("keeps a trailing day abbreviation with the range before it", () => {
    expect(extractFacts(input("Open 9am-5pm Mon."))[0]?.factKey).toBe("hours:monday");
    // A period after a bare number is no abbreviation at all: the
    // sentence still ends there.
    expect(extractFacts(input("Room 9. Open 9am-5pm."))[0]?.factKey).toBe("hours");
  });

  it("splits and keeps day-abbreviation sentences by one explicit walk rule", () => {
    // Round 39 (Bugbot c7BH-wI): rounds 37 and 38 patched
    // nextDayAbbreviationIsListItem one way and then the other,
    // swapping a split bug for a merge bug in the same function. The
    // patching is replaced with one explicit rule: after a period
    // that closes a day abbreviation, walk forward over day
    // abbreviations and list connectors (comma, &, and, or). The span
    // stays open only when the walk passes at least one more day
    // abbreviation and then reaches an hours range or digit, the
    // words open or from, or the end of the text; a connector
    // followed by anything that is not a day abbreviation always
    // ends it. This table lists every case from rounds 36 to 39.
    // "Mon. Tue. Wed." states no hours, so its fact list is empty
    // either way; its span behavior is pinned by the trailing-hours
    // row below, which is the same walk reaching the end of the text.
    const cases: Array<{
      text: string;
      facts: Array<{ factKey: string; normalized: string }>;
    }> = [
      // Stays one span: the hours bind every day in the list.
      { text: "Mon. Tue. Wed. 9am-5pm.", facts: [{ factKey: "hours:monday+tuesday+wednesday", normalized: "540-1020" }] },
      { text: "Mon. Tue, Wed. 9am-5pm.", facts: [{ factKey: "hours:monday+tuesday+wednesday", normalized: "540-1020" }] },
      { text: "Open Mon. Tue and Wed 9am-5pm.", facts: [{ factKey: "hours:monday+tuesday+wednesday", normalized: "540-1020" }] },
      { text: "Mon. Tue & Wed. 9am-5pm.", facts: [{ factKey: "hours:monday+tuesday+wednesday", normalized: "540-1020" }] },
      { text: "Mon. Tue. and Wed. 9am-5pm.", facts: [{ factKey: "hours:monday+tuesday+wednesday", normalized: "540-1020" }] },
      { text: "Mon. Tue. Wed. open 9am-5pm.", facts: [{ factKey: "hours:monday+tuesday+wednesday", normalized: "540-1020" }] },
      { text: "Mon. Tue. Wed.", facts: [] },
      { text: "Mon. Tue 9am-5pm.", facts: [{ factKey: "hours:monday+tuesday", normalized: "540-1020" }] },
      { text: "Mon. Tue or Wed 9am-5pm.", facts: [{ factKey: "hours:monday+tuesday+wednesday", normalized: "540-1020" }] },
      { text: "Mon. Tue, and Wed. 9am-5pm.", facts: [{ factKey: "hours:monday+tuesday+wednesday", normalized: "540-1020" }] },
      { text: "Open 9am-5pm Mon. Tue. Wed.", facts: [{ factKey: "hours:monday+tuesday+wednesday", normalized: "540-1020" }] },
      { text: "Mon. Tue. Wed. from 9am-5pm.", facts: [{ factKey: "hours:monday+tuesday+wednesday", normalized: "540-1020" }] },
      // Splits: the hours bind only the later day (or no day).
      { text: "We are closed Mon. Tue. is open 9am-5pm.", facts: [{ factKey: "hours:tuesday", normalized: "540-1020" }] },
      { text: "5 p.m. Sat. open 10am-2pm.", facts: [{ factKey: "hours:saturday", normalized: "600-840" }] },
      { text: "We are closed Mon. And the gym is open 9am-5pm.", facts: [{ factKey: "hours", normalized: "540-1020" }] },
      { text: "Closed Mon. or by appointment. Tue 9am-5pm.", facts: [{ factKey: "hours:tuesday", normalized: "540-1020" }] },
      { text: "Mon. 9am-5pm doors close 5 p.m. Sat. open 10am-2pm.", facts: [{ factKey: "hours:monday", normalized: "540-1020" }, { factKey: "hours:saturday", normalized: "600-840" }] },
      { text: "Mon. Tue. and then we open 9am-5pm.", facts: [{ factKey: "hours:tuesday", normalized: "540-1020" }] },
      { text: "Mon. Tue, is open 9am-5pm.", facts: [{ factKey: "hours:tuesday", normalized: "540-1020" }] },
      // Round 39 rule 5: a connector followed by anything that is
      // not a day abbreviation always ends it, so a comma before
      // the hours and a connector trailing at the end of the text
      // both end the list (the round-38 helper kept both open).
      { text: "Mon. Tue, 9am-5pm.", facts: [{ factKey: "hours:tuesday", normalized: "540-1020" }] },
      { text: "Open 9am-5pm Mon. Tue. and", facts: [{ factKey: "hours:monday", normalized: "540-1020" }] }
    ];
    for (const { text, facts: expected } of cases) {
      expect(
        extractFacts(input(text)).map((f) => ({
          factKey: f.factKey,
          normalized: f.normalized as string
        }))
      ).toEqual(expected);
    }
  });

  it("does not read a discount or a duration as a money range", () => {
    // Bugbot (round 35, c7BCH6o): the MONEY_RE range branch made the
    // second $ optional, so "$200 - 20% off", "$99 - 3 months included"
    // and "$100 - 30 days" read as money ranges. The high end must now
    // be a plain amount, not followed by %, months, days, or similar
    // units.
    const discount = extractFacts(input("Sale is $200 - 20% off."));
    expect(discount).toHaveLength(1);
    expect(discount[0]?.displayValue).toBe("$200");
    expect(discount[0]?.rangeHigh).toBeUndefined();
    expect(extractFacts(input("Plan is $99 - 3 months included."))[0]?.displayValue).toBe("$99");
    expect(extractFacts(input("Trial is $100 - 30 days."))[0]?.displayValue).toBe("$100");
    // Real ranges still parse: a second $ or a shared unit after the
    // high end.
    expect(extractFacts(input("Plans run $100-$150/week."))[0]?.rangeHigh).toBe(
      (150 * 52) / 12
    );
    expect(extractFacts(input("Plans run $100 - $150/month."))[0]?.rangeHigh).toBe(150);
    expect(extractFacts(input("Plans run $100 - 150/month."))[0]?.rangeHigh).toBe(150);
  });

  it("restores the real money ranges the round-35 lookahead regressed", () => {
    // Bugbot (round 36, c7BCH6o follow-up): the round-35 lookahead's
    // \b bound only to the last UNIT_PATTERN alternative (each), so
    // a trailing word starting with a unit ("monthly", "daylight",
    // "weekend") killed the range, and a shared unit after a second
    // $ ("$50 - $100 each") did too. The unit guard now applies only
    // when the second $ is absent, and the \b covers every unit.
    const each = extractFacts(input("Plans run $50 - $100 each."));
    expect(each).toHaveLength(1);
    expect(each[0]?.displayValue).toBe("$50 - $100 each");
    expect(each[0]?.factKey).toBe("price:session");
    expect(each[0]?.rangeHigh).toBe(100);
    const cases: Array<{ unit: string; factKey: string; rangeHigh: number }> = [
      { unit: "sessions", factKey: "price:session", rangeHigh: 150 },
      { unit: "visits", factKey: "price:session", rangeHigh: 150 },
      { unit: "hours", factKey: "price:hourly", rangeHigh: 150 },
      { unit: "years", factKey: "price", rangeHigh: 150 / 12 }
    ];
    for (const { unit, factKey, rangeHigh } of cases) {
      const facts = extractFacts(input(`Plans run $100 - $150 ${unit}.`));
      expect(facts).toHaveLength(1);
      expect(facts[0]?.displayValue).toBe(`$100 - $150 ${unit}`);
      expect(facts[0]?.factKey).toBe(factKey);
      expect(facts[0]?.rangeHigh).toBe(rangeHigh);
    }
    for (const word of ["monthly", "yearly", "weekly", "hourly", "daylight", "weekend"]) {
      const facts = extractFacts(input(`Plans run $100 - $200 ${word}.`));
      expect(facts).toHaveLength(1);
      expect(facts[0]?.displayValue).toBe("$100 - $200");
      expect(facts[0]?.factKey).toBe("price:amount");
      expect(facts[0]?.rangeHigh).toBe(200);
    }
    // The round-35 bare cases still read as bare amounts.
    expect(extractFacts(input("Sale is $200 - 20% off."))[0]?.displayValue).toBe("$200");
    expect(extractFacts(input("Plan is $99 - 3 months included."))[0]?.displayValue).toBe(
      "$99"
    );
    expect(extractFacts(input("Trial is $100 - 30 days."))[0]?.displayValue).toBe("$100");
  });

  it("reads a bare range followed by each plus a time unit", () => {
    // Round 37 (Bugbot c7BEyeV): the bare high end lookahead treated
    // a following "each" as a blocking unit even when a time unit
    // followed, so "$100 - 150 each week" lost its high end. "Each"
    // plus a time unit now passes the lookahead the same way the unit
    // pattern reads it, so the range parses with the shared rate.
    const week = extractFacts(input("Plans run $100 - 150 each week."));
    expect(week).toHaveLength(1);
    expect(week[0]?.displayValue).toBe("$100 - 150 each week");
    expect(week[0]?.factKey).toBe("price");
    expect(week[0]?.rangeHigh).toBe((150 * 52) / 12);
    const month = extractFacts(input("Plans run $100 - 150 each month."));
    expect(month).toHaveLength(1);
    expect(month[0]?.displayValue).toBe("$100 - 150 each month");
    expect(month[0]?.factKey).toBe("price");
    expect(month[0]?.rangeHigh).toBe(150);
    const day = extractFacts(input("Plans run $100 - 150 each day."));
    expect(day).toHaveLength(1);
    expect(day[0]?.displayValue).toBe("$100 - 150 each day");
    expect(day[0]?.factKey).toBe("price:daily");
    expect(day[0]?.rangeHigh).toBe(150 * 30);
    // A bare "each" still blocks the range, as does "each" plus a
    // non-time unit: only "each" plus a time unit passes.
    expect(extractFacts(input("Plans run $100 - 150 each."))[0]?.displayValue).toBe("$100");
    expect(extractFacts(input("Plans run $100 - 150 each."))[0]?.rangeHigh).toBeUndefined();
    expect(extractFacts(input("Plans run $100 - 150 each session."))[0]?.displayValue).toBe(
      "$100"
    );
    expect(extractFacts(input("Plans run $100 - 150 each session."))[0]?.rangeHigh).toBeUndefined();
  });

  it("does not read a percent discount as a money range when the high end carries a second dollar sign", () => {
    // Round 37 (lupe c7BCH6o, still open): the round-36 split dropped
    // the percent guard on the second-$ branch, so "$100 - $20% off"
    // parsed as the range $100 to $20. The second-$ branch now
    // carries its own percent guard; the two dollar amounts still
    // extract as bare amounts.
    const facts = extractFacts(input("Sale is $100 - $20% off."));
    expect(facts).toHaveLength(2);
    expect(facts.map((f) => f.displayValue)).toEqual(["$100", "$20"]);
    expect(facts.every((f) => f.rangeHigh === undefined)).toBe(true);
    const spaced = extractFacts(input("Sale is $100 - $20 % off."));
    expect(spaced).toHaveLength(2);
    expect(spaced.map((f) => f.displayValue)).toEqual(["$100", "$20"]);
    expect(spaced.every((f) => f.rangeHigh === undefined)).toBe(true);
    // The round-36 second-$ ranges still parse.
    expect(extractFacts(input("Plans run $50 - $100 each."))[0]?.rangeHigh).toBe(100);
    expect(extractFacts(input("Plans run $100 - $150 sessions."))[0]?.rangeHigh).toBe(150);
    expect(extractFacts(input("Plans run $100 - $200 monthly."))[0]?.rangeHigh).toBe(200);
  });

  it("extracts business hours as start and end minutes, qualified by weekday", () => {
    const facts = extractFacts(input("We are open 9am-5pm every weekday."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.factKey).toBe("hours:weekday");
    expect(facts[0]?.factLabel).toBe("business hours (Weekday)");
    expect(facts[0]?.normalized).toBe(`${9 * 60}-${17 * 60}`);
  });

  it("keeps unqualified hours on the bare key and qualifies Saturday and Sunday", () => {
    expect(extractFacts(input("Open 9am-5pm."))[0]?.factKey).toBe("hours");
    expect(extractFacts(input("Saturday hours are 10am-2pm."))[0]?.factKey).toBe("hours:saturday");
    expect(extractFacts(input("Open 10am-2pm Sunday."))[0]?.factKey).toBe("hours:sunday");
    expect(extractFacts(input("Mon-Fri 9am-5pm."))[0]?.factKey).toBe("hours:weekday");
    expect(extractFacts(input("Weekend hours are 10am-2pm."))[0]?.factKey).toBe("hours:weekend");
  });

  it("labels each hours fact by its qualifier, so two open hours conflicts can be told apart", () => {
    // Bugbot (new thread): every hours fact was labeled "business
    // hours", so the UNCONFIRMED FACTS note showed the same label
    // twice and the chat tool's fact match refused as ambiguous.
    // The label now names the qualifier, and the bare key keeps the
    // bare label.
    expect(extractFacts(input("Open 9am-5pm."))[0]?.factLabel).toBe("business hours");
    expect(extractFacts(input("Saturday hours are 10am-2pm."))[0]?.factLabel).toBe(
      "business hours (Saturday)"
    );
    expect(extractFacts(input("Open 10am-2pm Sunday."))[0]?.factLabel).toBe(
      "business hours (Sunday)"
    );
    expect(extractFacts(input("Weekend hours are 10am-2pm."))[0]?.factLabel).toBe(
      "business hours (Weekend)"
    );
  });

  it("qualifies hours by abbreviated and full day names", () => {
    expect(extractFacts(input("Mon 9am-5pm."))[0]?.factKey).toBe("hours:monday");
    expect(extractFacts(input("Tue 9am-5pm."))[0]?.factKey).toBe("hours:tuesday");
    expect(extractFacts(input("Tues 9am-5pm."))[0]?.factKey).toBe("hours:tuesday");
    expect(extractFacts(input("Wed 9am-5pm."))[0]?.factKey).toBe("hours:wednesday");
    expect(extractFacts(input("Thu 9am-5pm."))[0]?.factKey).toBe("hours:thursday");
    expect(extractFacts(input("Thur 9am-5pm."))[0]?.factKey).toBe("hours:thursday");
    expect(extractFacts(input("Thurs 9am-5pm."))[0]?.factKey).toBe("hours:thursday");
    expect(extractFacts(input("Fri 9am-5pm."))[0]?.factKey).toBe("hours:friday");
    expect(extractFacts(input("Sat 10am-2pm."))[0]?.factKey).toBe("hours:saturday");
    expect(extractFacts(input("Sun 10am-2pm."))[0]?.factKey).toBe("hours:sunday");
    expect(extractFacts(input("Monday 9am-5pm."))[0]?.factKey).toBe("hours:monday");
    expect(extractFacts(input("Tuesday 9am-5pm."))[0]?.factKey).toBe("hours:tuesday");
    expect(extractFacts(input("Wednesday 9am-5pm."))[0]?.factKey).toBe("hours:wednesday");
    expect(extractFacts(input("Thursday 9am-5pm."))[0]?.factKey).toBe("hours:thursday");
    expect(extractFacts(input("Friday 9am-5pm."))[0]?.factKey).toBe("hours:friday");
    expect(extractFacts(input("Weekends 10am-2pm."))[0]?.factKey).toBe("hours:weekend");
    expect(extractFacts(input("Open 9am-5pm"))[0]?.factKey).toBe("hours");
  });

  it("binds a trailing day range written with a hyphen, to, through, or thru", () => {
    // Bugbot (round 36, c7BDhFQ): isBareDayList left a hyphen, "to",
    // "through", or "thru" in place, so a later day range was not a
    // bare day list, segmentLaterDays bound no days, and the range
    // was stored as plain hours.
    for (const list of ["Tue-Thu", "Tue to Thu", "Tue through Thu", "Tue thru Thu"]) {
      const facts = extractFacts(input(`Open 9am-5pm, ${list}.`));
      expect(facts.map((f) => f.factKey)).toEqual(["hours:tuesday+wednesday+thursday"]);
      expect(facts.map((f) => f.normalized)).toEqual([`${9 * 60}-${17 * 60}`]);
    }
    // The Mon-Fri form already bound.
    expect(extractFacts(input("Open 9am-5pm, Mon-Fri."))[0]?.factKey).toBe("hours:weekday");
  });
  it("binds each hours range to the day in its own segment, not a day from another segment", () => {
    // Round 14 (spYl): hoursDayQualifier took the last day word
    // before a range anywhere in the sentence, so the Saturday range
    // inherited the weekday from the range before it and raised a
    // false weekday conflict.
    const andFacts = extractFacts(input("We are open 9am-5pm weekdays and 10am-2pm Saturdays."));
    expect(andFacts.map((fact) => fact.factKey)).toEqual(["hours:weekday", "hours:saturday"]);
    expect(andFacts.map((fact) => fact.normalized)).toEqual(["540-1020", "600-840"]);
    const commaFacts = extractFacts(input("Open 9am-5pm weekdays, 10am-2pm Saturdays."));
    expect(commaFacts.map((fact) => fact.factKey)).toEqual(["hours:weekday", "hours:saturday"]);
    expect(commaFacts.map((fact) => fact.normalized)).toEqual(["540-1020", "600-840"]);
  });

  it("still binds a day before the range when it sits in the same segment", () => {
    // Round 14 (spYl): "Saturdays 10am-2pm, weekdays 9am-5pm" keys
    // each range to the day before it in its own segment.
    const facts = extractFacts(input("Saturdays 10am-2pm, weekdays 9am-5pm."));
    expect(facts.map((fact) => fact.factKey)).toEqual(["hours:saturday", "hours:weekday"]);
    expect(facts.map((fact) => fact.normalized)).toEqual(["600-840", "540-1020"]);
  });

  it("falls back to a day in a neighboring segment when the range's own segment names none", () => {
    // Round 14 (spYl): "9am-5pm, Mon-Fri" still binds to weekdays
    // through the neighbor fallback, and a day in an earlier segment
    // binds a later day-less range the same way.
    expect(extractFacts(input("Open 9am-5pm, Mon-Fri."))[0]?.factKey).toBe("hours:weekday");
    // Round 19 (blocker 2): a bare "open <hours>" after a day range
    // states general hours, so it must not inherit the range's days.
    // The second range keys bare hours, not weekday.
    const facts = extractFacts(input("Mon-Fri 9am-5pm, open 10am-2pm."));
    expect(facts.map((fact) => fact.factKey)).toEqual(["hours:weekday", "hours"]);
  });

  it("does not let a day-less range take a day from a later segment with its own hours", () => {
    // Round 15 (item 2): the hoursDayQualifier fallback took the
    // first day word after the range anywhere in the sentence, so
    // "9am-5pm" in "Open 9am-5pm, Saturdays 10am-2pm." keyed
    // hours:saturday and conflicted with the Saturday range. A later
    // day binds only from a bare list of days, the round 12 rule, so
    // the day-less range stays on the bare hours key, while
    // "9am-5pm, Mon-Fri" still binds to weekdays.
    const facts = extractFacts(input("Open 9am-5pm, Saturdays 10am-2pm."));
    expect(facts.map((fact) => fact.factKey)).toEqual(["hours", "hours:saturday"]);
    expect(facts.map((fact) => fact.normalized)).toEqual(["540-1020", "600-840"]);
    expect(extractFacts(input("Hours: 9am-5pm, Mon-Fri."))[0]?.factKey).toBe("hours:weekday");
    // The same shape joined by "and" instead of a comma: the later
    // segment still states its own hours, so it binds nothing.
    const andFacts = extractFacts(input("Open 9am-5pm and Saturdays 10am-2pm."));
    expect(andFacts.map((fact) => fact.factKey)).toEqual(["hours", "hours:saturday"]);
    // A day after a semicolon belongs to a different part of the
    // sentence, so even a bare list there binds nothing.
    expect(extractFacts(input("Open 9am-5pm; Mon-Fri."))[0]?.factKey).toBe("hours");
    // An "and" after a day word but before a plain word still splits:
    // the later range takes the weekday from the earlier segment,
    // unless it is a bare "open <hours>" stating general hours with a
    // different value (round 19, blocker 2): then it keys bare hours.
    const splitFacts = extractFacts(input("Weekdays 9am-5pm and open 10am-2pm."));
    expect(splitFacts.map((fact) => fact.factKey)).toEqual(["hours:weekday", "hours"]);
  });

  it("keys a day range to weekday and never keys two days to one alone", () => {
    // Round 15 (item 3): "Monday through Friday" and "Mon to Fri"
    // are one weekday span, not two day words, so they key weekday
    // instead of friday, before the range and after it. "Monday and
    // Tuesday" names two days, so the range keys to the pair, not to
    // tuesday, or monday, alone.
    expect(extractFacts(input("Monday through Friday 9am-5pm."))[0]?.factKey).toBe(
      "hours:weekday"
    );
    expect(extractFacts(input("Mon to Fri 9am-5pm."))[0]?.factKey).toBe("hours:weekday");
    expect(extractFacts(input("9am-5pm Monday through Friday."))[0]?.factKey).toBe(
      "hours:weekday"
    );
    expect(extractFacts(input("Monday and Tuesday 9am-5pm."))[0]?.factKey).toBe(
      "hours:monday+tuesday"
    );
    expect(extractFacts(input("9am-5pm Monday and Tuesday."))[0]?.factKey).toBe(
      "hours:monday+tuesday"
    );
    expect(extractFacts(input("Mon-Fri 9am-5pm."))[0]?.factKey).toBe("hours:weekday");
    // Only the day words beside a range count: in a segment holding
    // two ranges with no separator, the first range still takes the
    // day right after it, not the day after the second range.
    expect(extractFacts(input("9am-5pm weekdays 10am-2pm Saturdays"))[0]?.factKey).toBe(
      "hours:weekday"
    );
  });

  it("never drops a multi-day range to bare hours", () => {
    // Round 16 (item 3a): a range naming two days keyed bare hours,
    // so it false-conflicted with general hours and with the other
    // range in its own sentence. A multi-day set keys to the pair,
    // and Sat plus Sun keys to the weekend.
    const daily = extractFacts(input("We open at 9am-5pm daily, Saturdays and Sundays 10am-4pm."));
    expect(daily.map((fact) => fact.factKey)).toEqual(["hours", "hours:weekend"]);
    expect(daily.map((fact) => fact.normalized)).toEqual(["540-1020", "600-960"]);
    expect(extractFacts(input("Sat and Sun 10am-2pm."))[0]?.factKey).toBe("hours:weekend");
    expect(extractFacts(input("Monday and Tuesday 10am-2pm."))[0]?.factKey).toBe(
      "hours:monday+tuesday"
    );
  });

  it("keys a comma-separated pair from the whole earlier segment, not the last word", () => {
    // Round 16 (item 3b, Bugbot t9q4): "Monday and Tuesday,
    // 9am-5pm." detected hours:tuesday while rewrite said bothDays.
    // The range takes the earlier segment's whole day set.
    expect(extractFacts(input("Monday and Tuesday, 9am-5pm."))[0]?.factKey).toBe(
      "hours:monday+tuesday"
    );
  });

  it("stops the later-day lookup at any semicolon after the range", () => {
    // Round 16 (item 3c, Bugbot t9q-): the later-day loop only
    // checked for a semicolon before the day segment, so a bare list
    // after "call first," bound the range across the semicolon.
    expect(extractFacts(input("Open 9am-5pm; call first, Mon-Fri."))[0]?.factKey).toBe("hours");
  });

  it("keys every hours range from the same binding the rewrite classifies by", () => {
    // Round 16: detection and rewrite each decided day binding with
    // their own rules, so one kept trading a binding bug for another.
    // One function now binds both: for every phrasing in the corpus,
    // the detection key for each range is the key of the day set the
    // rewrite classifier derives for that same range, and the range
    // classifies as counts (or ambiguous, when the binding is
    // ambiguous) for that key and for no other day.
    for (const { sentence, ranges, suppressed } of DAY_BINDING_CORPUS) {
      const facts = extractFacts(input(`${sentence}.`));
      // extractFacts dedupes the same key and value in one source, so
      // two identical ranges yield one fact; the classifier walk
      // below still checks every range occurrence. A suppressed row
      // emits no hours fact at all: the conservative rule drops a
      // sentence that would bind one key to two values, or the same
      // excerpt to two different day sets.
      const expectedKeys: string[] = [];
      const seenKeys = new Set<string>();
      for (const range of ranges) {
        // Round 17 (item 3): an ambiguous range with a day set is
        // skipped in detection, so it emits no key at all.
        if (range.skipped || suppressed) continue;
        const dedupKey = `${range.key}|${range.excerpt}`;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);
        expectedKeys.push(range.key);
      }
      expect(facts.map((fact) => fact.factKey)).toEqual(expectedKeys);
      // Round 19 (blocker 4): no emitted key is a non-canonical
      // spelling of weekday or weekend. A full Mon-Fri set keys
      // hours:weekday and Sat plus Sun keys hours:weekend, never
      // the expanded day list.
      for (const fact of facts) {
        const keyDays = daysForKey(fact.factKey);
        const isWeekday =
          keyDays.size === 5 &&
          ["monday", "tuesday", "wednesday", "thursday", "friday"].every((day) =>
            keyDays.has(day)
          );
        const isWeekend =
          keyDays.size === 2 && keyDays.has("saturday") && keyDays.has("sunday");
        if (isWeekday) expect(fact.factKey).toBe("hours:weekday");
        if (isWeekend) expect(fact.factKey).toBe("hours:weekend");
      }
      let cursor = 0;
      for (const range of ranges) {
        const offset = sentence.indexOf(range.excerpt, cursor);
        expect(offset).toBeGreaterThanOrEqual(0);
        cursor = offset + range.excerpt.length;
        const plain = plainHoursOccurrences(sentence, range.excerpt).find(
          (found) => found.index === offset
        );
        expect(plain?.days.size).toBe(range.key === "hours" ? 0 : daysForKey(range.key).size);
        if (range.key === "hours") {
          if (range.ambiguous) {
            expect(
              daySegmentOccurrenceKinds(sentence, range.excerpt, "saturday").ambiguous
            ).toContain(offset);
            expect(
              daySegmentOccurrenceKinds(sentence, range.excerpt, "weekday").ambiguous
            ).toContain(offset);
          } else {
            // Round 19 (blocker 3): a day-less occurrence states
            // plain hours, not any day's hours, so it counts for no
            // day at all. A day-keyed confirm must never rewrite it.
            // Before this round it counted for every day, so a
            // Saturday confirm rewrote the general hours across a
            // semicolon too.
            for (const day of ["saturday", "weekday"] as const) {
              const dayKinds = daySegmentOccurrenceKinds(sentence, range.excerpt, day);
              expect(dayKinds.counts).not.toContain(offset);
              expect(dayKinds.bothDays).not.toContain(offset);
              expect(dayKinds.ambiguous).not.toContain(offset);
            }
          }
          continue;
        }
        const qualifier = range.key.slice("hours:".length);
        const kinds = daySegmentOccurrenceKinds(sentence, range.excerpt, qualifier);
        if (range.ambiguous) {
          if (range.skipped) {
            // Round 18 (item 2): the classifier skips exactly what
            // detection skips, so a skipped range lands in no bucket
            // at all: it is not ambiguous for its own key either.
            expect(kinds.counts).not.toContain(offset);
            expect(kinds.bothDays).not.toContain(offset);
            expect(kinds.ambiguous).not.toContain(offset);
          } else {
            expect(kinds.ambiguous).toContain(offset);
          }
        } else {
          expect(kinds.counts).toContain(offset);
        }
        expect(kinds.bothDays).not.toContain(offset);
        // Round 17 (item 3): every key detection emits is rewritable.
        // A day-qualified range the rewrite path cannot pin to exactly
        // one sentence span is a conflict no confirm can resolve, so
        // it must not reach detection. Bare "hours" ranges rewrite
        // through the plain-hours path instead, and skipped ranges
        // emit no key, so neither takes this check. A suppressed row
        // emits no key at all, so its ranges take no rewritable check
        // either: the sentence is dropped before any confirm runs.
        if (!range.ambiguous && !range.skipped && !suppressed) {
          expect(daySentenceSpans(sentence, range.excerpt, qualifier)).toHaveLength(1);
        }
        const keyDays = daysForKey(range.key);
        // Round 23: a key naming every day (Mon-Sun) has no
        // disjoint day: the occurrence states that day's hours
        // too, so there is nothing to check for it.
        const disjoint = keyDays.has("sunday") && !keyDays.has("monday") ? "monday" : "sunday";
        if (!keyDays.has(disjoint)) {
          const other = daySegmentOccurrenceKinds(sentence, range.excerpt, disjoint);
          expect(other.counts).not.toContain(offset);
          expect(other.bothDays).not.toContain(offset);
          expect(other.ambiguous).not.toContain(offset);
        }
      }
    }
  });

  it("never emits a non-canonical spelling of weekday or weekend", () => {
    // Round 19 (blocker 4): "Weekdays 8am-6pm except Fridays
    // 8am-2pm." keyed the Fridays part as
    // hours:monday+tuesday+wednesday+thursday+friday, because the
    // plural "Fridays" canonicalized to "fridays" and never matched
    // the weekday set. A full Mon-Fri set keys hours:weekday and
    // Sat plus Sun keys hours:weekend, everywhere, and a plural day
    // word names the same day as the singular.
    expect(extractFacts(input("Fridays 9am-5pm."))[0]?.factKey).toBe("hours:friday");
    expect(extractFacts(input("Mondays 9am-5pm."))[0]?.factKey).toBe("hours:monday");
    expect(extractFacts(input("Tuesdays 9am-5pm."))[0]?.factKey).toBe("hours:tuesday");
    expect(extractFacts(input("Wednesdays 9am-5pm."))[0]?.factKey).toBe("hours:wednesday");
    expect(extractFacts(input("Thursdays 9am-5pm."))[0]?.factKey).toBe("hours:thursday");
    expect(extractFacts(input("Saturdays 9am-5pm."))[0]?.factKey).toBe("hours:saturday");
    expect(extractFacts(input("Sundays 9am-5pm."))[0]?.factKey).toBe("hours:sunday");
    const facts = extractFacts(input("Weekdays 8am-6pm except Fridays 8am-2pm."));
    expect(facts.map((fact) => fact.factKey)).toEqual(["hours:weekday", "hours:friday"]);
    expect(facts.map((fact) => fact.normalized)).toEqual(["480-1080", "480-840"]);
  });

  it("emits no hours fact for a sentence that binds one key to two values", () => {
    // Round 19 (blocker 2): "Saturdays 9am-5pm 10am-2pm" states
    // two values for hours:saturday, and "9am-5pm 10am-2pm
    // Saturdays" does the same. A sentence that would bind one key
    // to two values emits no hours fact at all: a missed conflict is
    // acceptable, a self-conflict is not.
    expect(extractFacts(input("Saturdays 9am-5pm 10am-2pm."))).toHaveLength(0);
    expect(extractFacts(input("9am-5pm 10am-2pm Saturdays."))).toHaveLength(0);
  });

  it("emits no hours fact when the same excerpt appears with no day and tied to a day", () => {
    // Round 19 (blockers 1 and 3), narrowed in round 20: the same
    // "9am-5pm" stated for plain hours and for a day can never
    // resolve: the plain-hours path refuses when another occurrence
    // has a day, and the day confirm fails at the ambiguous spot.
    // The sentence emits no hours fact at all, for either key. The
    // suppression fires only on the day-less (or unclear) copy: two
    // days sharing the same hours, each inside its own day segment,
    // keep their facts (see the next test).
    expect(extractFacts(input("Open 9am-5pm, Mon-Fri 9am-5pm."))).toHaveLength(0);
    expect(
      extractFacts(input("Open 9am-5pm; Mon-Fri 9am-5pm, Saturdays 9am-5pm."))
    ).toHaveLength(0);
    expect(extractFacts(input("Open 9am-5pm, Mon-Fri; Saturdays 9am-5pm."))).toHaveLength(0);
  });

  it("keeps facts when each occurrence sits inside its own day segment", () => {
    // Round 20 (item 1): round 19 dropped every sentence below,
    // because the same excerpt bound to two day sets. Two days
    // sharing the same hours is an ordinary sentence: each
    // occurrence sits inside its own day segment and resolves with
    // exactly one span, so each keeps its fact.
    expect(extractFacts(input("Mon-Fri 9am-5pm, Sat 9am-5pm.")).map((f) => f.factKey)).toEqual([
      "hours:weekday",
      "hours:saturday"
    ]);
    expect(
      extractFacts(input("Monday-Friday 8am-5pm, Saturday 8am-5pm.")).map((f) => f.factKey)
    ).toEqual(["hours:weekday", "hours:saturday"]);
    expect(
      extractFacts(input("Weekdays 8am-6pm, weekends 8am-6pm.")).map((f) => f.factKey)
    ).toEqual(["hours:weekday", "hours:weekend"]);
    expect(
      extractFacts(input("Weekdays 9am-5pm and Saturdays 9am-5pm.")).map((f) => f.factKey)
    ).toEqual(["hours:weekday", "hours:saturday"]);
    expect(
      extractFacts(input("Open Mon-Sat 9am-5pm, Sun 9am-5pm.")).map((f) => f.factKey)
    ).toEqual([
      "hours:monday+tuesday+wednesday+thursday+friday+saturday",
      "hours:sunday"
    ]);
    expect(
      extractFacts(input("Sundays 11am-3pm, Saturdays 11am-3pm.")).map((f) => f.factKey)
    ).toEqual(["hours:sunday", "hours:saturday"]);
    expect(
      extractFacts(
        input("Mon 9am-5pm, Tue 9am-5pm, Wed 9am-5pm, Thu 9am-5pm, Fri 9am-5pm.")
      ).map((f) => f.factKey)
    ).toEqual([
      "hours:monday",
      "hours:tuesday",
      "hours:wednesday",
      "hours:thursday",
      "hours:friday"
    ]);
    expect(
      extractFacts(input("Mon-Thu 9am-5pm, Fri 9am-5pm, Sat 10am-2pm.")).map((f) => f.factKey)
    ).toEqual([
      "hours:monday+tuesday+wednesday+thursday",
      "hours:friday",
      "hours:saturday"
    ]);
  });

  it("skips only the range in a segment naming something other than a day", () => {
    // Round 20 (item 2): "holidays", "lunch", "dinner", and "by
    // appointment" name no day, so a range in such a segment states
    // no day's hours: only that range is skipped, and it never
    // inherits a neighbouring day. The rest of the sentence keeps
    // its facts. Round 21 (blocker 4): the skip applies even when
    // the segment also names a day, and it covers brunch, happy
    // hour, phones, and kitchen too: a qualified range never
    // becomes plain hours.
    expect(
      extractFacts(input("Mon-Fri 9am-5pm, Sat 10am-2pm, holidays 9am-5pm.")).map(
        (f) => f.factKey
      )
    ).toEqual(["hours:weekday", "hours:saturday"]);
    expect(extractFacts(input("Open 9am-5pm, lunch 12pm-1pm.")).map((f) => f.factKey)).toEqual([
      "hours"
    ]);
    expect(extractFacts(input("Dinner 5pm-9pm, open 9am-5pm.")).map((f) => f.factKey)).toEqual([
      "hours"
    ]);
    expect(extractFacts(input("Open 9am-5pm by appointment.")).map((f) => f.factKey)).toEqual([]);
    // A segment naming a day and a label is skipped too: lunch
    // hours are not the day's open hours.
    expect(extractFacts(input("Saturdays lunch 11am-2pm.")).map((f) => f.factKey)).toEqual([]);
    expect(
      extractFacts(input("Mon-Fri lunch 11am-2pm, dinner 5pm-9pm.")).map((f) => f.factKey)
    ).toEqual([]);
    expect(
      extractFacts(input("Weekdays 9am-5pm, happy hour 4pm-6pm.")).map((f) => f.factKey)
    ).toEqual(["hours:weekday"]);
    expect(
      extractFacts(input("Mon-Fri 9am-5pm, phones 8am-6pm.")).map((f) => f.factKey)
    ).toEqual(["hours:weekday"]);
    expect(
      extractFacts(input("Mon-Fri 9am-5pm, kitchen 11am-10pm.")).map((f) => f.factKey)
    ).toEqual(["hours:weekday"]);
    expect(
      extractFacts(input("Sundays 9am-5pm, brunch 10am-2pm.")).map((f) => f.factKey)
    ).toEqual(["hours:sunday"]);
  });

  it("does not let one amenity sentence make another amenity main hours", () => {
    // Round 25 (item 1): the source-level check only counts an
    // unlabeled range as main hours, so one amenity sentence never
    // makes another amenity secondary. Round 26 (item 2): an
    // amenity-labeled range counts as business hours only when the
    // source states no other hours range outside its own bare
    // continuations, so two amenity-only sentences state no
    // business hours at all and neither emits a fact.
    expect(extractFacts(input("Gym 5am-11pm. Spa 9am-5pm.")).map((f) => f.factKey)).toEqual([]);
    expect(extractFacts(input("Gym 5am-11pm. Spa 9am-5pm.")).map((f) => f.normalized)).toEqual(
      []
    );
  });

  it("counts all-day hours in another sentence as main hours", () => {
    // Round 25 (item 1): "Front desk 24 hours" states main hours
    // for the whole source, so the gym range in the next sentence
    // is secondary and skipped, and the source emits no hours fact.
    expect(extractFacts(input("Front desk 24 hours. Gym 5am-11pm.")).map((f) => f.factKey)).toEqual(
      []
    );
  });

  it("keeps a bare range after a day-less amenity range as its continuation", () => {
    // Round 25 (item 2): the day-less rule only fires when the
    // later range names days. A bare range after a day-less amenity
    // range is still its continuation, so both ranges state the same
    // amenity's hours and the sentence emits no hours fact.
    expect(extractFacts(input("Gym 5am-11pm, 9am-5pm.")).map((f) => f.factKey)).toEqual([]);
  });

  it("keeps a through/thru day range as an amenity continuation", () => {
    // Bugbot (round 36, c7BDhFe): segmentNamesMainHours stripped day
    // words and hour ranges but not "through" or "thru", so a later
    // day range using those connectors looked like it named
    // something else, isBareContinuation rejected it, the earlier
    // range was dropped, and only the later range was stored. Both
    // ranges now state the amenity's hours, so both facts are kept,
    // exactly as the hyphen form already did.
    const through = extractFacts(
      input("Our gym hours are Mon-Fri 5am-10pm, Tue through Thu 7am-7pm.")
    );
    expect(through.map((f) => f.factKey)).toEqual([
      "hours:weekday",
      "hours:tuesday+wednesday+thursday"
    ]);
    expect(through.map((f) => f.normalized)).toEqual([
      `${5 * 60}-${22 * 60}`,
      `${7 * 60}-${19 * 60}`
    ]);
    const thru = extractFacts(
      input("Our gym hours are Mon-Fri 5am-10pm, Tue thru Thu 7am-7pm.")
    );
    expect(thru.map((f) => f.factKey)).toEqual([
      "hours:weekday",
      "hours:tuesday+wednesday+thursday"
    ]);
    // The hyphen form already kept both.
    const hyphen = extractFacts(
      input("Our gym hours are Mon-Fri 5am-10pm, Sat-Sun 7am-7pm.")
    );
    expect(hyphen.map((f) => f.factKey)).toEqual(["hours:weekday", "hours:weekend"]);
  });

  it("treats a pipe as a segment separator", () => {
    // Round 20 (item 4): "Mon: 9am-5pm | Tue: 9am-5pm |
    // Sat: 10am-2pm" must never emit monday+tuesday+saturday: each
    // range binds to the day in its own pipe-separated segment. A
    // pipe ends a comma run like a semicolon, so a day after one
    // does not bind a day-less range before it. Round 21 (blocker
    // 2): a bare day list right after a pipe and after a day-less
    // range leaves the binding unclear, so the sentence is dropped
    // instead of pinning the range to plain hours.
    expect(
      extractFacts(input("Mon: 9am-5pm | Tue: 9am-5pm | Sat: 10am-2pm.")).map((f) => f.factKey)
    ).toEqual(["hours:monday", "hours:tuesday", "hours:saturday"]);
    expect(extractFacts(input("Open 9am-5pm | Mon-Fri.")).map((f) => f.factKey)).toEqual([]);
    expect(
      extractFacts(input("Open 9am-5pm | Mon-Fri | Sat 10am-2pm.")).map((f) => f.factKey)
    ).toEqual([]);
    expect(
      extractFacts(input("9am-5pm | Mon-Fri, Sat 10am-2pm.")).map((f) => f.factKey)
    ).toEqual([]);
    // A bare day list must never merge with the next segment's day
    // into a combined key: the Saturday range keys Saturday.
    expect(
      extractFacts(input("Open 9am-5pm, Mon-Fri | Sat 10am-2pm.")).map((f) => f.factKey)
    ).toEqual(["hours:weekday", "hours:saturday"]);
    expect(
      extractFacts(input("Open 9am-5pm, Mon-Fri, Sat 10am-2pm.")).map((f) => f.factKey)
    ).toEqual(["hours:weekday", "hours:saturday"]);
  });

  it("drops a sentence where one excerpt binds two containing day sets", () => {
    // Round 21 (blocker 1): when a day sits inside a wider range
    // with the same time, the day-key confirm fails at the wider
    // occurrence ("Some locations could not be updated..."), so the
    // sentence emits no hours fact. Separate day sets with the
    // same hours keep emitting.
    expect(
      extractFacts(input("Weekdays 9am-5pm, Monday 9am-5pm.")).map((f) => f.factKey)
    ).toEqual([]);
    expect(extractFacts(input("Mon-Fri 9am-5pm, Fri 9am-5pm.")).map((f) => f.factKey)).toEqual([]);
    expect(
      extractFacts(input("Mon-Sat 9am-5pm, Saturday 9am-5pm.")).map((f) => f.factKey)
    ).toEqual([]);
    expect(
      extractFacts(input("Weekends 10am-4pm, Sunday 10am-4pm.")).map((f) => f.factKey)
    ).toEqual([]);
    expect(
      extractFacts(input("Mon-Fri 9am-5pm, Sat 9am-5pm.")).map((f) => f.factKey)
    ).toEqual(["hours:weekday", "hours:saturday"]);
    // The same guard applies across sentences: one excerpt stating
    // the same day's hours in two sentences has no single span to
    // rewrite, so no fact is emitted for that day.
    expect(
      extractFacts(input("Monday 9am-5pm. Monday 9am-5pm.")).map((f) => f.factKey)
    ).toEqual([]);
  });

  it("never counts a day-less occurrence for a day", () => {
    // Round 19 (blocker 3): in "Open 9am-5pm; Mon-Fri 9am-5pm,
    // Saturdays 9am-5pm", the leading "9am-5pm" states plain hours
    // across a semicolon from the day ranges. A Saturday confirm
    // rewrote it too, because a day-less occurrence counted for
    // every day. Now it counts for no day: only the Saturdays
    // occurrence counts for Saturday, and only the weekday one for
    // the weekday.
    const sentence = "Open 9am-5pm; Mon-Fri 9am-5pm, Saturdays 9am-5pm";
    expect(daySegmentOccurrenceKinds(sentence, "9am-5pm", "saturday")).toEqual({
      counts: [41],
      bothDays: [],
      ambiguous: []
    });
    expect(daySegmentOccurrenceKinds(sentence, "9am-5pm", "weekday")).toEqual({
      counts: [22],
      bothDays: [],
      ambiguous: []
    });
    expect(daySentenceSpans(sentence, "9am-5pm", "saturday")).toHaveLength(1);
  });

  it("extracts hours with minutes and a to separator", () => {
    const facts = extractFacts(input("Open 9:30 AM to 6:00 PM."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.normalized).toBe(`${9 * 60 + 30}-${18 * 60}`);
  });

  it("extracts a phone number as ten digits", () => {
    const facts = extractFacts(input("Call us at (480) 555-1234."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.factKey).toBe("phone");
    expect(facts[0]?.normalized).toBe("4805551234");
  });

  it("keeps the leading paren of a parenthesized phone number", () => {
    // lupe O7wh ("phone excerpt drops the leading '('"): PHONE_RE's
    // prefix group consumes the "(" before the area code, then the
    // excerpt is sliced from the area-code digits, so "(480) 555-1234"
    // extracts as "480) 555-1234" with an unbalanced close paren.
    // The excerpt and display value must keep the opening paren.
    const facts = extractFacts(input("Call us at (480) 555-1234."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.factKey).toBe("phone");
    expect(facts[0]?.excerpt).toBe("(480) 555-1234");
    expect(facts[0]?.displayValue).toBe("(480) 555-1234");
    expect(facts[0]?.normalized).toBe("4805551234");
  });

  it("extracts a street address and normalizes case and punctuation", () => {
    const facts = extractFacts(input("Visit us at 123 Main Street, Tempe."));
    expect(facts).toHaveLength(1);
    expect(facts[0]?.factKey).toBe("address");
    expect(facts[0]?.displayValue).toBe("123 Main Street");
    expect(facts[0]?.normalized).toBe("123 main street");
  });

  it("does not let an address match span leading prose or another sentence", () => {
    // Bugbot (new thread): the address pattern started at any number
    // and its body allowed periods, so "Open 7 days a week at 100 Main
    // St" extracted the whole run as the address, and "2 locations.
    // Visit 100 Main St" did the same. Only the real address extracts.
    const first = extractFacts(input("Open 7 days a week at 100 Main St"));
    expect(first).toHaveLength(1);
    expect(first[0]?.factKey).toBe("address");
    expect(first[0]?.displayValue).toBe("100 Main St");
    const second = extractFacts(input("2 locations. Visit 100 Main St"));
    expect(second).toHaveLength(1);
    expect(second[0]?.factKey).toBe("address");
    expect(second[0]?.displayValue).toBe("100 Main St");
  });

  it("does not reach a real address from an earlier number, and keeps abbreviated names", () => {
    // lupe and Bugbot (new threads on the word-count fix): four words
    // still reach "100 Main St" from "7" in "Open 7 days at 100 Main
    // St", and banning periods dropped "123 N. Main St" entirely.
    // Street-name words must start with a letter, so a later number
    // can never be swallowed, and abbreviations keep their period.
    const reached = extractFacts(input("Open 7 days at 100 Main St"));
    expect(reached).toHaveLength(1);
    expect(reached[0]?.factKey).toBe("address");
    expect(reached[0]?.displayValue).toBe("100 Main St");
    for (const text of ["123 N. Main St", "456 W. Elm Ave", "10 St. Louis Ave"]) {
      const facts = extractFacts(input(`Visit us at ${text}.`));
      expect(facts).toHaveLength(1);
      expect(facts[0]?.factKey).toBe("address");
      expect(facts[0]?.displayValue).toBe(text);
    }
  });

  it("does not extract ordinary sentences as addresses, and keeps real abbreviated addresses", () => {
    // NCPO (J9T5): ordinary sentences still extract as addresses.
    // A period is allowed only after a short abbreviation (N., W.,
    // St.), so "2 days. Visit Main St" no longer matches on the
    // period. And a street-name word may not be a common lowercase
    // function word (on, of, at, in, for, the, and, to, with), so
    // "3 dogs on Main St", "5 stars on Google Place" and "4 kinds of
    // court" no longer match on the shared words either.
    for (const text of [
      "3 dogs on Main St",
      "2 days. Visit Main St",
      "5 stars on Google Place",
      "4 kinds of court"
    ]) {
      const facts = extractFacts(input(text));
      expect(facts.filter((fact) => fact.factKey === "address")).toHaveLength(0);
    }
    for (const text of [
      "123 N. Main St",
      "10 St. Louis Ave",
      "1600 Martin Luther King Jr Boulevard"
    ]) {
      const facts = extractFacts(input(`Visit us at ${text}.`));
      expect(facts).toHaveLength(1);
      expect(facts[0]?.factKey).toBe("address");
      expect(facts[0]?.displayValue).toBe(text);
    }
    const reached = extractFacts(input("Open 7 days at 100 Main St"));
    expect(reached).toHaveLength(1);
    expect(reached[0]?.factKey).toBe("address");
    expect(reached[0]?.displayValue).toBe("100 Main St");
  });

  it("ignores template placeholders", () => {
    const facts = extractFacts(input("Your price is {{vars.price}} per week."));
    expect(facts).toHaveLength(0);
  });

  it("returns nothing for text with no comparable facts", () => {
    expect(extractFacts(input("We love helping our customers."))).toHaveLength(0);
  });

  it("leaves non-recurring rates unconverted", () => {
    // The monthly conversion is internal now: an hourly, per-session,
    // or unitless amount keeps its raw number as normalized, while
    // week, day, month and year convert (pinned by the extraction
    // tests above: $100/week normalizes to (100*52)/12, $25/day to
    // 750, $1200/year to 100).
    expect(extractFacts(input("Tutoring is $50/hour."))[0]?.normalized).toBe(50);
    expect(extractFacts(input("Drop-in is $50/session."))[0]?.normalized).toBe(50);
    expect(extractFacts(input("Setup is $500."))[0]?.normalized).toBe(500);
  });

  it("agrees only on an exact match for the same unit, within 1 percent across week, month, and year", () => {
    // Cross-unit: $200/week is $800/month by the x4 conversion, and
    // $100/week is not $800/month by either conversion.
    expect(
      moneyValuesAgree(
        { normalized: (200 * 52) / 12, unit: "week" },
        { normalized: 800, unit: "month" }
      )
    ).toBe(true);
    expect(
      moneyValuesAgree(
        { normalized: 800, unit: "month" },
        { normalized: (200 * 52) / 12, unit: "week" }
      )
    ).toBe(true);
    expect(
      moneyValuesAgree(
        { normalized: (100 * 52) / 12, unit: "week" },
        { normalized: 800, unit: "month" }
      )
    ).toBe(false);
    // The x52/12 conversion also agrees: $200/week is $866.67/month.
    expect(
      moneyValuesAgree(
        { normalized: (200 * 52) / 12, unit: "week" },
        { normalized: (200 * 52) / 12, unit: "month" }
      )
    ).toBe(true);
    // Near misses on the x52/12 conversion still agree within 1%.
    expect(
      moneyValuesAgree(
        { normalized: (200 * 52) / 12, unit: "week" },
        { normalized: 867, unit: "month" }
      )
    ).toBe(true);
    expect(
      moneyValuesAgree(
        { normalized: 867, unit: "month" },
        { normalized: (200 * 52) / 12, unit: "week" }
      )
    ).toBe(true);
    expect(
      moneyValuesAgree(
        { normalized: (200 * 52) / 12, unit: "week" },
        { normalized: 875, unit: "month" }
      )
    ).toBe(true);
    expect(
      moneyValuesAgree(
        { normalized: (200 * 52) / 12, unit: "week" },
        { normalized: 880, unit: "month" }
      )
    ).toBe(false);
    // Year conversions near the 1% edge, both directions.
    expect(
      moneyValuesAgree(
        { normalized: (100 * 52) / 12, unit: "week" },
        { normalized: 5205 / 12, unit: "year" }
      )
    ).toBe(true);
    expect(
      moneyValuesAgree(
        { normalized: 5205 / 12, unit: "year" },
        { normalized: (100 * 52) / 12, unit: "week" }
      )
    ).toBe(true);
    expect(moneyValuesAgree({ normalized: 100, unit: "month" }, { normalized: 1205 / 12, unit: "year" })).toBe(
      true
    );
    expect(moneyValuesAgree({ normalized: 1205 / 12, unit: "year" }, { normalized: 100, unit: "month" })).toBe(
      true
    );
    // Year conversions in both directions: $1200/year is $100/month,
    // and $5200/year is $100/week.
    expect(
      moneyValuesAgree({ normalized: 100, unit: "year" }, { normalized: 100, unit: "month" })
    ).toBe(true);
    expect(
      moneyValuesAgree({ normalized: 100, unit: "month" }, { normalized: 100, unit: "year" })
    ).toBe(true);
    expect(
      moneyValuesAgree(
        { normalized: (100 * 52) / 12, unit: "week" },
        { normalized: 100, unit: "year" }
      )
    ).toBe(false);
    expect(
      moneyValuesAgree(
        { normalized: (100 * 52) / 12, unit: "week" },
        { normalized: 5200 / 12, unit: "year" }
      )
    ).toBe(true);
    expect(
      moneyValuesAgree(
        { normalized: 5200 / 12, unit: "year" },
        { normalized: (100 * 52) / 12, unit: "week" }
      )
    ).toBe(true);
    // Same unit, no tolerance band: $100 vs $109 is a conflict.
    expect(
      moneyValuesAgree(
        { normalized: (100 * 52) / 12, unit: "week" },
        { normalized: (109 * 52) / 12, unit: "week" }
      )
    ).toBe(false);
    expect(
      moneyValuesAgree(
        { normalized: (99 * 52) / 12, unit: "week" },
        { normalized: (109 * 52) / 12, unit: "week" }
      )
    ).toBe(false);
    expect(moneyValuesAgree({ normalized: 1000, unit: "month" }, { normalized: 1090, unit: "month" })).toBe(false);
    // The same amount in the same unit still agrees, however it is written.
    expect(
      moneyValuesAgree(
        { normalized: (100 * 52) / 12, unit: "week" },
        { normalized: (100 * 52) / 12, unit: "week" }
      )
    ).toBe(true);
    expect(moneyValuesAgree({ normalized: 100 }, { normalized: 100 })).toBe(true);
    expect(moneyValuesAgree({ normalized: 0 }, { normalized: 0 })).toBe(true);
    expect(
      moneyValuesAgree({ normalized: 0, unit: "week" }, { normalized: 0, unit: "month" })
    ).toBe(true);
    // Different families never agree, even on the same number.
    expect(
      moneyValuesAgree(
        { normalized: (100 * 52) / 12, unit: "week" },
        { normalized: 3000, unit: "day" }
      )
    ).toBe(false);
    expect(
      moneyValuesAgree(
        { normalized: 100, unit: "month" },
        { normalized: (100 * 52) / 12, unit: "week" }
      )
    ).toBe(false);
    // Per-session spellings of one occurrence agree with each other.
    expect(
      moneyValuesAgree({ normalized: 50, unit: "session" }, { normalized: 50, unit: "visit" })
    ).toBe(true);
    expect(
      moneyValuesAgree({ normalized: 50, unit: "session" }, { normalized: 60, unit: "session" })
    ).toBe(false);
    // A per-session price is not a weekly rate, even on the same number.
    expect(
      moneyValuesAgree(
        { normalized: 50, unit: "session" },
        { normalized: (50 * 52) / 12, unit: "week" }
      )
    ).toBe(false);
    // No unit carried: the raw numbers must match exactly.
    expect(moneyValuesAgree({ normalized: 100 }, { normalized: 110 })).toBe(false);
    expect(moneyValuesAgree({ normalized: 100 }, { normalized: 112 })).toBe(false);
    // A unit on one side only: the comparable numbers must match exactly.
    expect(
      moneyValuesAgree(
        { normalized: (100 * 52) / 12, unit: "week" },
        { normalized: (100 * 52) / 12 }
      )
    ).toBe(true);
    expect(
      moneyValuesAgree({ normalized: (100 * 52) / 12, unit: "week" }, { normalized: 100 })
    ).toBe(false);
    // Bare amounts carry a null unit: they agree with each other, never
    // with a rate.
    expect(
      moneyValuesAgree({ normalized: 100, unit: null }, { normalized: 100, unit: null })
    ).toBe(true);
    expect(
      moneyValuesAgree({ normalized: 100, unit: null }, { normalized: 110, unit: null })
    ).toBe(false);
    expect(
      moneyValuesAgree(
        { normalized: 100, unit: null },
        { normalized: (100 * 52) / 12, unit: "week" }
      )
    ).toBe(false);
    expect(
      moneyValuesAgree(
        { normalized: (100 * 52) / 12, unit: "week" },
        { normalized: 100, unit: null }
      )
    ).toBe(false);
  });

  it("marks a day-less part ambiguous when the later segment has its own hours", () => {
    // Round 12 (item 1): "Saturdays 10am-2pm" states its own hours,
    // so it is not a bare list of days and the leading "9am-5pm"
    // takes no day from it. The sentence names a day but the part is
    // bound to none, so it is ambiguous for every day: the rewrite
    // fails at that spot and redaction errs toward hiding it.
    expect(daySegmentOccurrenceKinds("Open 9am-5pm, Saturdays 10am-2pm", "9am-5pm", "saturday")).toEqual({
      counts: [],
      bothDays: [],
      ambiguous: [5]
    });
    expect(daySegmentOccurrenceKinds("Open 9am-5pm, Saturdays 10am-2pm", "9am-5pm", "weekday")).toEqual({
      counts: [],
      bothDays: [],
      ambiguous: [5]
    });
    expect(dayQualifiedExcerptSpans("Open 9am-5pm, Saturdays 10am-2pm", "9am-5pm", "saturday").map((span) => span.start)).toEqual([5]);
    expect(dayQualifiedExcerptSpans("Open 9am-5pm, Saturdays 10am-2pm", "9am-5pm", "weekday").map((span) => span.start)).toEqual([5]);
  });

  it("marks a day-less part ambiguous when the later segment closes or excepts a day", () => {
    // Round 12 (item 1): "closed Sundays" and "except Sundays" state
    // something of their own, so neither is a bare list of days and
    // the leading "9am-5pm" takes no day from them. A Sunday confirm
    // fails at that spot, while a plain-hours confirm still rewrites
    // the day-less occurrence.
    expect(daySegmentOccurrenceKinds("Hours: 9am-5pm, closed Sundays", "9am-5pm", "sunday")).toEqual({
      counts: [],
      bothDays: [],
      ambiguous: [7]
    });
    expect(daySegmentOccurrenceKinds("open 9am-5pm, except Sundays", "9am-5pm", "sunday")).toEqual({
      counts: [],
      bothDays: [],
      ambiguous: [5]
    });
    expect(
      plainHoursOccurrences("Hours: 9am-5pm, closed Sundays", "9am-5pm").map((found) => ({
        index: found.index,
        days: found.days.size
      }))
    ).toEqual([{ index: 7, days: 0 }]);
    expect(
      plainHoursOccurrences("open 9am-5pm, except Sundays", "9am-5pm").map((found) => ({
        index: found.index,
        days: found.days.size
      }))
    ).toEqual([{ index: 5, days: 0 }]);
  });

  it("still binds a bare later day list to weekdays and keeps the semicolon pin", () => {
    // Round 12 (item 1): "Mon-Fri" names days and nothing else, so
    // the leading "9am-5pm" still takes the weekday from it, and the
    // Saturday segment is the only Saturday occurrence. Round 19
    // (blocker 3): a semicolon ends the run, so the leading part of
    // a semicolon sentence takes no day from across it, and with no
    // day on either side it states plain hours, not Saturday's
    // hours, so only the Saturdays occurrence counts for Saturday.
    expect(daySegmentOccurrenceKinds("Open 9am-5pm, Mon-Fri; Saturdays 9am-5pm", "9am-5pm", "saturday")).toEqual({
      counts: [33],
      bothDays: [],
      ambiguous: []
    });
    expect(daySegmentOccurrenceKinds("Open 9am-5pm, Mon-Fri; Saturdays 9am-5pm", "9am-5pm", "weekday")).toEqual({
      counts: [5],
      bothDays: [],
      ambiguous: []
    });
    expect(
      daySegmentOccurrenceKinds("Open 9am-5pm; Mon-Fri 9am-5pm, Saturdays 9am-5pm", "9am-5pm", "saturday")
    ).toEqual({
      counts: [41],
      bothDays: [],
      ambiguous: []
    });
  });

  it("marks a day-less part ambiguous when the run names a day but the part is bound to none", () => {
    // Round 12 (item 1): "Mon-Fri 9am-5pm" states its own hours, so
    // it is not a bare list and the leading part takes no day from
    // it, but the run names a day, so the part is ambiguous for every
    // day. When the later list is bare, the part binds to weekdays
    // and is not ambiguous for Saturday.
    expect(daySegmentOccurrenceKinds("Open 9am-5pm, Mon-Fri 9am-5pm", "9am-5pm", "saturday")).toEqual({
      counts: [],
      bothDays: [],
      ambiguous: [5]
    });
    expect(daySegmentOccurrenceKinds("Open 9am-5pm, Mon-Fri", "9am-5pm", "saturday")).toEqual({
      counts: [],
      bothDays: [],
      ambiguous: []
    });
  });

  it("skips a day-less later segment when collecting a bare day list, and agrees when both sides name the weekday", () => {
    // Round 12 (item 1): "holidays" names no day, so it binds
    // nothing and the leading part still takes the weekday from the
    // bare "Mon-Fri" before it. A bare "weekdays" after the part
    // agrees with the weekday before it, so the part is weekday
    // hours, not ambiguous.
    expect(daySegmentOccurrenceKinds("Open 9am-5pm, Mon-Fri, holidays", "9am-5pm", "weekday")).toEqual({
      counts: [5],
      bothDays: [],
      ambiguous: []
    });
    expect(daySegmentOccurrenceKinds("Open 9am-5pm, Mon-Fri, holidays", "9am-5pm", "saturday")).toEqual({
      counts: [],
      bothDays: [],
      ambiguous: []
    });
    expect(daySegmentOccurrenceKinds("Mon-Fri 9am-5pm, open 9am-5pm, weekdays", "9am-5pm", "weekday")).toEqual({
      counts: [8, 22],
      bothDays: [],
      ambiguous: []
    });
  });

  it("leaves an ambiguous part alone when the target day is not among its candidates", () => {
    // Round 12 (item 1): the day-less part sits between a weekday
    // before it and a bare "Sat" after it, so it is ambiguous for
    // the weekday and Saturday, but provably not Sunday's hours.
    // Round 18 (item 2): detection skips an ambiguous range bound
    // to a day set, so the rewrite classifier skips it too: the
    // part lands in no bucket for Saturday either, not in the
    // ambiguous bucket it used to take.
    expect(daySegmentOccurrenceKinds("Mon-Fri 9am-5pm, open 9am-5pm, Sat", "9am-5pm", "sunday")).toEqual({
      counts: [],
      bothDays: [],
      ambiguous: []
    });
    expect(daySegmentOccurrenceKinds("Mon-Fri 9am-5pm, open 9am-5pm, Sat", "9am-5pm", "saturday")).toEqual({
      counts: [],
      bothDays: [],
      ambiguous: []
    });
  });

  it("does not count a group-word sentence as a single-day sentence", () => {
    // Round 17 (item 2): a sentence states a day set's hours only
    // when its bound set equals the target set. "Weekends" states
    // weekend hours, not Saturday hours, so it neither counts for
    // Saturday nor lands in bothDays, and the Saturday sentence is
    // the only span a Saturday confirm can rewrite. The same holds
    // for "Weekdays" against Monday. A segment that names the target
    // qualifier and another day still lands in bothDays.
    expect(daySegmentOccurrenceKinds("Weekends 9am-5pm", "9am-5pm", "saturday")).toEqual({
      counts: [],
      bothDays: [],
      ambiguous: []
    });
    expect(daySegmentOccurrenceKinds("Weekdays 9am-5pm", "9am-5pm", "monday")).toEqual({
      counts: [],
      bothDays: [],
      ambiguous: []
    });
    expect(daySegmentOccurrenceKinds("Mon-Fri and Sat 9am-5pm", "9am-5pm", "weekday")).toEqual({
      counts: [],
      bothDays: [16],
      ambiguous: []
    });
    expect(daySentenceSpans("Weekends 9am-5pm. Saturday 9am-5pm.", "9am-5pm", "saturday")).toHaveLength(
      1
    );
    expect(daySentenceSpans("Weekdays 9am-5pm. Monday 9am-5pm.", "9am-5pm", "monday")).toHaveLength(
      1
    );
  });

  it("skips an ambiguous range in detection", () => {
    // Round 17 (item 3): an ambiguous range binds to a day set no
    // confirm can pin down, so detection emits no fact for it and no
    // conflict we cannot resolve. Both repros key to a union that
    // every confirm fails on.
    expect(extractFacts(input("Weekdays, 9am-5pm, Saturday."))).toHaveLength(0);
    expect(extractFacts(input("Open Monday, 9am-5pm, Sat."))).toHaveLength(0);
    // An ambiguous bare-hours range still emits "hours": the
    // plain-hours path can rewrite it.
    const bare = extractFacts(input("Open 9am-5pm, Saturdays 10am-2pm."));
    expect(bare.map((fact) => fact.factKey)).toEqual(["hours", "hours:saturday"]);
  });

  it("never binds an excepted or closed day to the range before it", () => {
    // Round 18 (item 1): a day word after except, excluding,
    // closed, or "not on" never binds the range before it, with or
    // without a comma: the range is plain hours, like the comma
    // form, and the part stays ambiguous for every day because the
    // sentence still names the excluded day.
    for (const text of [
      "Open 9am-5pm except Sundays.",
      "Open 9am-5pm (closed Sundays).",
      "Open 9am-5pm but closed Sundays.",
      "We are open 9am-5pm except on Saturdays.",
      "Open 9am-5pm excluding Sundays.",
      "Open 9am-5pm not on Sundays.",
      "We are open 9am-5pm except Sundays.",
      "Open 9am-5pm except on Sunday."
    ]) {
      const facts = extractFacts(input(text));
      expect(facts.map((fact) => fact.factKey)).toEqual(["hours"]);
    }
    // The exception's own hours still bind the day after the
    // marker: "except Sundays 10am-2pm" is Sunday hours.
    const withOwn = extractFacts(input("Open 9am-5pm except Sundays 10am-2pm."));
    expect(withOwn.map((fact) => fact.factKey)).toEqual(["hours", "hours:sunday"]);
    // The classifier agrees: the excluded range is ambiguous for
    // every day, never a Sunday or Saturday occurrence.
    expect(daySegmentOccurrenceKinds("Open 9am-5pm except Sundays", "9am-5pm", "sunday")).toEqual({
      counts: [],
      bothDays: [],
      ambiguous: [5]
    });
    expect(
      daySegmentOccurrenceKinds("Open 9am-5pm (closed Sundays)", "9am-5pm", "sunday")
    ).toEqual({
      counts: [],
      bothDays: [],
      ambiguous: [5]
    });
    expect(
      plainHoursOccurrences("Open 9am-5pm except Sundays", "9am-5pm").map((found) => ({
        index: found.index,
        days: found.days.size
      }))
    ).toEqual([{ index: 5, days: 0 }]);
  });

  it("finds plain hours occurrences through collapsed spellings with raw ends", () => {
    // Round 38 (Bugbot PRRT_kwDOOKLE_c6_CIT5): the stored excerpt is
    // collapsed ("9am- 5pm") but the raw source has two spaces in
    // the plain occurrence and an exact Saturday one. Both are
    // found, with raw starts and ends, so the caller splices to the
    // raw span end, not the excerpt length.
    expect(
      plainHoursOccurrences("Hours 9am-  5pm. Sat 9am-  5pm", "9am- 5pm").map((found) => ({
        index: found.index,
        end: found.end,
        days: found.days.size
      }))
    ).toEqual([
      { index: 6, end: 15, days: 0 },
      { index: 21, end: 30, days: 1 }
    ]);
    expect(
      plainHoursOccurrences("Hours 9am-\n5pm.", "9am- 5pm").map((found) => ({
        index: found.index,
        end: found.end,
        days: found.days.size
      }))
    ).toEqual([{ index: 6, end: 14, days: 0 }]);
  });

  it("skips in the rewrite classifier exactly the occurrences detection skips", () => {
    // Round 18 (item 2): detection skips the second, ambiguous
    // 9am-5pm in "Mon-Fri 9am-5pm, open 9am-5pm, Sat.", so the
    // classifier must skip it too: only the first occurrence counts
    // for weekday, and the second lands in no bucket. A part bound
    // to no day stays ambiguous for every day, so the plain-hours
    // path still rewrites it.
    expect(daySegmentOccurrenceKinds("Mon-Fri 9am-5pm, open 9am-5pm, Sat", "9am-5pm", "weekday")).toEqual({
      counts: [8],
      bothDays: [],
      ambiguous: []
    });
    expect(daySegmentOccurrenceKinds("Mon-Fri 9am-5pm, open 9am-5pm, Sat", "9am-5pm", "saturday")).toEqual({
      counts: [],
      bothDays: [],
      ambiguous: []
    });
    expect(daySentenceSpans("Mon-Fri 9am-5pm, open 9am-5pm, Sat", "9am-5pm", "weekday")).toHaveLength(
      1
    );
    expect(daySegmentOccurrenceKinds("Open 9am-5pm, Saturdays 10am-2pm", "9am-5pm", "saturday")).toEqual({
      counts: [],
      bothDays: [],
      ambiguous: [5]
    });
  });

  it("redacts a disputed value on overlap, while the rewrite keeps the equal-set rule", () => {
    // Round 18 (item 3, Bugbot wgMe): a disputed weekday value in
    // a "Monday through Saturday" sentence is neither redacted nor
    // stale today, because the rewrite classifier needs the bound
    // set to equal the target set. Redaction hides on overlap
    // instead: any occurrence whose bound days touch the target
    // states that day's hours, exactly or as part of a wider set.
    // The rewrite classifier keeps the equal-set rule, so the
    // multi-day occurrence still lands in no rewrite bucket.
    expect(daySegmentOccurrenceKinds("Monday through Saturday 9am-5pm", "9am-5pm", "weekday")).toEqual({
      counts: [],
      bothDays: [],
      ambiguous: []
    });
    expect(dayQualifiedExcerptSpans("Monday through Saturday 9am-5pm", "9am-5pm", "weekday").map((span) => span.start)).toEqual([
      24
    ]);
    expect(dayQualifiedExcerptSpans("Weekends 9am-5pm", "9am-5pm", "saturday").map((span) => span.start)).toEqual([9]);
    expect(dayQualifiedExcerptSpans("Weekends 9am-5pm", "9am-5pm", "weekend").map((span) => span.start)).toEqual([9]);
    expect(dayQualifiedExcerptSpans("Weekdays 9am-5pm", "9am-5pm", "monday").map((span) => span.start)).toEqual([9]);
    // A bound set that is only part of the target still hides: a
    // Saturday occurrence states Saturday hours inside a weekend
    // dispute, so it is not left quotable.
    expect(dayQualifiedExcerptSpans("Weekends 9am-5pm. Saturday 9am-5pm.", "9am-5pm", "weekend").map((span) => span.start)).toEqual([
      9, 27
    ]);
    // Only an occurrence bound to days that never touch the target
    // stays quotable: a Saturday occurrence is not disputed for
    // weekday, and a weekday occurrence is not disputed for
    // Saturday.
    expect(dayQualifiedExcerptSpans("Saturday 9am-5pm", "9am-5pm", "weekday").map((span) => span.start)).toEqual([]);
    expect(dayQualifiedExcerptSpans("Mon-Fri 9am-5pm, Sat 9am-5pm", "9am-5pm", "saturday").map((span) => span.start)).toEqual([
      21
    ]);
    expect(dayQualifiedExcerptSpans("Mon-Fri 9am-5pm, Sat 9am-5pm", "9am-5pm", "weekday").map((span) => span.start)).toEqual([
      8
    ]);
  });
});

describe("collapsedExcerptSpans", () => {
  it("finds a collapsed excerpt across extra spaces and line breaks", () => {
    // Round 36 (Job A): extractFacts stores the collapsed excerpt, but
    // the raw source can hold the same value with a double space or a
    // line break inside it. The spans are the raw spellings.
    const text = "Hours: Mon-Fri 9  AM to 5 PM. Call us at 480\n555-0199.";
    expect(collapsedExcerptSpans(text, "9 AM to 5 PM")).toEqual([{ start: 15, end: 28 }]);
    expect(collapsedExcerptSpans(text, "480 555-0199")).toEqual([{ start: 41, end: 53 }]);
  });

  it("returns no spans for a blank excerpt", () => {
    // Without the guard, an empty pattern would match between every
    // character of the text.
    expect(collapsedExcerptSpans("Open 9am-5pm.", "")).toEqual([]);
    expect(collapsedExcerptSpans("Open 9am-5pm.", "   ")).toEqual([]);
  });

  it("does not match an excerpt as a prefix of a longer token", () => {
    // Bugbot K-e9 ("Excerpt replace clips longer tokens"): the
    // excerpt "100 Main St" is a prefix of "100 Main Street", so a
    // boundary-free match splices the confirmed address into the
    // longer token and produces "200 Oak Avereet.". The excerpt
    // must not match there, in either direction.
    expect(collapsedExcerptSpans("Visit 100 Main Street.", "100 Main St")).toEqual([]);
    expect(collapsedExcerptSpans("Visit 2100 Main St.", "100 Main St")).toEqual([]);
    expect(collapsedExcerptSpans("Visit 100 Main Street, then 100 Main St.", "100 Main St")).toEqual([
      { start: 28, end: 39 }
    ]);
  });

  it("still matches an exact excerpt at a word boundary", () => {
    // K-e9 control: the exact spelling still matches when it ends
    // at a word boundary (period, comma, or end of text).
    expect(collapsedExcerptSpans("Visit 100 Main St.", "100 Main St")).toEqual([
      { start: 6, end: 17 }
    ]);
    expect(collapsedExcerptSpans("Visit 100 Main St", "100 Main St")).toEqual([
      { start: 6, end: 17 }
    ]);
    expect(collapsedExcerptSpans("100 Main St, Suite 2", "100 Main St")).toEqual([
      { start: 0, end: 11 }
    ]);
  });
});

describe("price units, labels, and phone roles", () => {
  it("reads mo, wk, yr, and hr as month, week, year, and hour", () => {
    expect(extractFacts(input("Plan is $10/mo."))[0]?.unit).toBe("month");
    expect(extractFacts(input("Plan is $10/wk."))[0]?.unit).toBe("week");
    expect(extractFacts(input("Plan is $120/yr."))[0]?.unit).toBe("year");
    const hourly = extractFacts(input("Labor is $25/hr."));
    expect(hourly[0]?.unit).toBe("hour");
    expect(hourly[0]?.factKey).toBe("price:hourly");
    expect(extractFacts(input("Plan is $50 each wk."))[0]?.unit).toBe("week");
    expect(extractFacts(input("Plan is $50 each mo."))[0]?.unit).toBe("month");
    expect(extractFacts(input("Plan is $50 each yr."))[0]?.unit).toBe("year");
    expect(extractFacts(input("Labor is $25 each hr."))[0]?.unit).toBe("hour");
  });

  it("does not label a following plus, total, or upfront, and strips a trailing 's", () => {
    const plus = extractFacts(input("Commission is $100 a week plus 10%."));
    expect(plus[0]?.label ?? "").not.toBe("plus");
    expect(plus[0]?.label).toBe("commission");
    const upfront = extractFacts(input("$100 upfront fee."));
    expect(upfront[0]?.label).toBe("fee");
    const owned = extractFacts(input("The plan's fee is $50."));
    expect(owned[0]?.label).toBe("plan fee");
  });

  it("does not let the next price inherit the previous price's unit", () => {
    const facts = extractFacts(
      input("Membership is $99 for 24-month customers then HQ $10.99/mo.")
    );
    const hq = facts.find((fact) => fact.displayValue.includes("10.99"));
    expect(hq?.label ?? "").not.toContain("24-month");
    expect(hq?.label ?? "").toContain("hq");
    expect(hq?.unit).toBe("month");
  });

  it("labels a phone by the role on its line and marks a replaced number stale", () => {
    const facts = extractFacts(
      input(
        [
          "Business phone: (480) 555-9005.",
          "Brett's personal line: (480) 555-2372.",
          "Brett's number: (480) 555-2373.",
          "(480) 555-2374 is Brett's personal line.",
          "business's phone: (480) 555-2375.",
          "(480) 555-8192 will NOT work in Hong Kong.",
          "(480) 555-8193 won't work.",
          "Use (480) 555-0607 (replacing (480) 555-8194).",
          "Use (480) 555-0608 replacing 480-555-8195.",
          "Use (480) 555-0609 (replacing +1 (480) 555-8196).",
          "Use (480) 555-0610 replacing 1-800-555-0199.",
          "Call (480) 555-3333 to replace the filter.",
          "Call (480) 555-5555 if the line will not work.",
          "The old motor will not work, call (480) 555-4444."
        ].join("\n")
      )
    );
    const phone = (last4: string) => facts.find((fact) => fact.displayValue.includes(last4));
    expect(phone("9005")?.label).toBe("business line");
    expect(phone("9005")?.stale).toBeUndefined();
    expect(phone("2372")?.label).toBe("personal line");
    expect(phone("2373")?.label).toBe("brett's number");
    expect(phone("2374")?.label).toBe("personal line");
    expect(phone("2375")?.label).toBe("business line");
    expect(phone("8192")?.stale).toBe(true); // pragma: allowlist secret
    expect(phone("8193")?.stale).toBe(true); // pragma: allowlist secret
    expect(phone("0607")?.label).toBe("business line");
    expect(phone("0607")?.stale).toBeUndefined();
    expect(phone("8194")?.stale).toBe(true); // pragma: allowlist secret
    expect(phone("8195")?.stale).toBe(true); // pragma: allowlist secret
    expect(phone("0608")?.label).toBe("business line");
    expect(phone("8196")?.stale).toBe(true); // pragma: allowlist secret
    expect(phone("0609")?.label).toBe("business line");
    expect(phone("0609")?.stale).toBeUndefined();
    expect(phone("0199")?.stale).toBe(true); // pragma: allowlist secret
    expect(phone("0610")?.label).toBe("business line");
    expect(phone("3333")?.label).toBeUndefined();
    expect(phone("3333")?.stale).toBeUndefined();
    expect(phone("5555")?.stale).toBeUndefined();
    expect(phone("4444")?.stale).toBeUndefined();
    expect(phone("4444")?.label).toBeUndefined();
  });

  it("reads a Hong Kong +852 number and leaves dates, prices, and ids alone", () => {
    const kyp = extractFacts(
      input("James's contact number is +852 9123 0607 (replacing +1 (480) 555-8192).")
    ).filter((fact) => fact.kind === "phone");
    expect(kyp).toHaveLength(2);
    const hk = kyp.find((fact) => String(fact.normalized).startsWith("852"));
    const old = kyp.find((fact) => String(fact.normalized).endsWith("8192"));
    expect(hk?.normalized).toBe("85291230607");
    expect(hk?.displayValue).toBe("+852 9123 0607");
    expect(hk?.label).toBe("james's number");
    expect(hk?.stale).toBeUndefined();
    expect(old?.normalized).toBe("4805558192");
    expect(old?.stale).toBe(true); // pragma: allowlist secret
    expect(old?.label).toBeUndefined();

    const uk = extractFacts(input("Ring +44 20 7946 0958 for the desk."));
    expect(uk.filter((fact) => fact.kind === "phone").map((fact) => fact.normalized)).toEqual([
      "442079460958"
    ]);
    const au = extractFacts(input("The Sydney line is +61 2 1234 5678."));
    expect(au.filter((fact) => fact.kind === "phone").map((fact) => fact.normalized)).toEqual([
      "61212345678"
    ]);
    const paren = extractFacts(input("Also +852 (1234) 5678 and +852-1234-5678."));
    expect(paren.filter((fact) => fact.kind === "phone").map((fact) => fact.normalized)).toEqual([
      "85212345678"
    ]);
    const dotted = extractFacts(input("Dotted +44.20.7946.0958."));
    expect(dotted.filter((fact) => fact.kind === "phone").map((fact) => fact.normalized)).toEqual([
      "442079460958"
    ]);

    // +7 495 123 4567 contains a 3-3-4 fragment. That fragment is the same number.
    const moscow = extractFacts(input("Moscow +7 495 123 4567 and the desk (480) 555-0100."));
    expect(moscow.filter((fact) => fact.kind === "phone").map((fact) => fact.normalized).sort()).toEqual([
      "4805550100",
      "74951234567"
    ]);

    const junk = extractFacts(
      input(
        [
          "Order +923456789012 shipped.",
          "Closed +2024-12-09 and +12/09/2024.",
          "Quoted +9234567.89 and +923456789012345.99.",
          "Short +12345.",
          "Long +1234567890123456.",
          "Grouped +9234 5678 9012 3456 and +9234-5678-9012-3456.",
          "Inner +9234 567 890 1234 56.",
          "Split +9234 5678 9012 345 6.",
          "Trailing +852-9123-0607-",
          "Listed +61 412 345 678, next.",
          "Call us at (480) 555-0100."
        ].join(" ")
      )
    ).filter((fact) => fact.kind === "phone");
    expect(junk.map((fact) => fact.normalized).sort()).toEqual([
      "4805550100",
      "61412345678",
      "85291230607"
    ]);

    const extension = extractFacts(input("Dial +1 (480) 555-8192-123 today."));
    expect(extension.filter((fact) => fact.kind === "phone").map((fact) => fact.normalized)).toEqual([
      "4805558192"
    ]);
    const dottedExtension = extractFacts(input("Dial +1 480.555.8192.123 today."));
    expect(
      dottedExtension.filter((fact) => fact.kind === "phone").map((fact) => fact.normalized)
    ).toEqual(["4805558192"]);
    const full = extractFacts(input("Full +852 1234 5678 9012."));
    expect(full.filter((fact) => fact.kind === "phone").map((fact) => fact.normalized)).toEqual([
      "852123456789012"
    ]);
  });
});

describe("dayQualifiedExcerptSpans", () => {
  it("returns the raw spans for the disputed day, even with extra spaces", () => {
    // Round 36 (Job A): the day-qualified redaction splices to the span
    // end, not the collapsed excerpt length, so the double space inside
    // the raw hours is redacted whole.
    expect(
      dayQualifiedExcerptSpans("Hours: Mon-Fri 9  AM to 5 PM.", "9 AM to 5 PM", "weekday")
    ).toEqual([{ start: 15, end: 28 }]);
    expect(
      dayQualifiedExcerptSpans("Hours: Mon-Fri 9  AM to 5 PM.", "9 AM to 5 PM", "saturday")
    ).toEqual([]);
  });

  it("keys hours by location and keeps the day qualifier without the place", () => {
    const downtown = extractFacts(input("Downtown location open 9am-5pm."));
    expect(downtown.find((fact) => fact.kind === "hours")?.factKey).toBe("hours@downtown");
    const saturday = extractFacts(input("Saturday hours at the north studio are 9am-1pm."));
    expect(saturday.find((fact) => fact.kind === "hours")?.factKey).toBe("hours:saturday@north");
    expect(dayQualifierForConflict("hours:saturday@north")).toBe("saturday");
    expect(dayQualifierForConflict("hours:weekday")).toBe("weekday");
    expect(dayQualifierForConflict("hours:")).toBeNull();
    expect(dayQualifierForConflict("hours:@downtown")).toBeNull();
    expect(dayQualifierForConflict("hours@downtown")).toBeNull();
    const monday = extractFacts(input("Open at the monday studio 9am-5pm."));
    expect(monday.find((fact) => fact.kind === "hours")?.factKey ?? "").not.toContain("@");
    const coach = extractFacts(input("Coach Brett business line: (612) 888-9005."));
    expect(coach.find((fact) => fact.kind === "phone")?.label).toBe("staff line");
    expect(
      extractFacts(input("Current business line: (480) 555-0100.")).find((fact) => fact.kind === "phone")?.label
    ).toBe("business line");
    expect(
      extractFacts(input("Acme Plumbing business line: (480) 555-0101.")).find((fact) => fact.kind === "phone")
        ?.label
    ).toBe("business line");
    expect(
      extractFacts(input("Coach Main business line: (480) 555-0102.")).find((fact) => fact.kind === "phone")?.label
    ).toBe("business line");
    expect(
      extractFacts(input("Dr. Smith business line: (480) 555-0103.")).find((fact) => fact.kind === "phone")?.label
    ).toBe("staff line");
    expect(
      extractFacts(input("Head Coach Brett business line: (612) 888-9005.")).find((fact) => fact.kind === "phone")
        ?.label
    ).toBe("staff line");
    expect(
      extractFacts(input("New Coach Brett business line: (612) 888-9005.")).find((fact) => fact.kind === "phone")
        ?.label
    ).toBe("staff line");
    const team = extractFacts(input("### Team & handoffs\nKingsley Moyo 7808003760"));
    expect(team.find((fact) => fact.kind === "phone")?.label).toBe("kingsley moyo's number");
    const bareName = extractFacts(input("BA Fitness 6128889005"));
    expect(bareName.find((fact) => fact.kind === "phone")?.label).toBeUndefined();
    const teamVerb = extractFacts(input("### Team & handoffs\nReach (480) 555-0100"));
    expect(teamVerb.find((fact) => fact.kind === "phone")?.label).toBeUndefined();
    const teamBlocked = extractFacts(input("### Staff\nMain Desk (480) 555-1114"));
    expect(teamBlocked.find((fact) => fact.kind === "phone")?.label).toBeUndefined();
    const sameLine = extractFacts(
      input("Coach Brett business line: (612) 888-9005. Business phone: (218) 770-2372.")
    ).filter((fact) => fact.kind === "phone");
    expect(sameLine.find((fact) => fact.displayValue.includes("9005"))?.label).toBe("staff line");
    expect(sameLine.find((fact) => fact.displayValue.includes("2372"))?.label).toBe("business line");
    const places = extractFacts(
      input("Downtown location open 9am-5pm, uptown location open 10am-6pm.")
    ).filter((fact) => fact.kind === "hours");
    expect(places.map((fact) => fact.factKey).sort()).toEqual(["hours@downtown", "hours@uptown"]);
    const joined = extractFacts(
      input("Downtown location open 9am-5pm and uptown location open 10am-6pm.")
    ).filter((fact) => fact.kind === "hours");
    expect(joined.map((fact) => fact.factKey).sort()).toEqual(["hours@downtown", "hours@uptown"]);
    expect(
      extractFacts(input("Open 9am-5pm, at the north studio.")).find((fact) => fact.kind === "hours")?.factKey
    ).toBe("hours@north");
    const afterComma = extractFacts(input("Open 9am-5pm, at the north studio, 10am-6pm.")).filter(
      (fact) => fact.kind === "hours"
    );
    expect(afterComma.map((fact) => `${fact.factKey}:${fact.displayValue}`).sort()).toEqual([
      "hours:10am-6pm",
      "hours@north:9am-5pm"
    ]);
    expect(
      extractFacts(input("Downtown location, open 9am-5pm, the north studio is nearby.")).find(
        (fact) => fact.kind === "hours"
      )?.factKey
    ).toBe("hours@downtown");
    const shared = extractFacts(
      input("At the north studio, Monday 9am-5pm and Saturday 10am-2pm.")
    ).filter((fact) => fact.kind === "hours");
    expect(shared.map((fact) => fact.factKey).sort()).toEqual([
      "hours:monday@north",
      "hours:saturday@north"
    ]);
    const carried = extractFacts(
      input("Downtown location open Monday 9am-5pm and Saturday 10am-2pm.")
    ).filter((fact) => fact.kind === "hours");
    expect(carried.map((fact) => fact.factKey).sort()).toEqual([
      "hours:monday@downtown",
      "hours:saturday@downtown"
    ]);
    expect(
      extractFacts(input("The north studio is nearby, open 9am-5pm, at the downtown location.")).find(
        (fact) => fact.kind === "hours"
      )?.factKey
    ).toBe("hours@downtown");
    expect(
      extractFacts(input("Downtown location, open 9am-5pm, parking is at the north studio.")).find(
        (fact) => fact.kind === "hours"
      )?.factKey
    ).toBe("hours@downtown");
    expect(
      extractFacts(input("Open 9am-5pm, at the north studio (main).")).find((fact) => fact.kind === "hours")
        ?.factKey
    ).toBe("hours@north");
    expect(
      extractFacts(input("Open 9am-5pm, at the north studio only.")).find((fact) => fact.kind === "hours")?.factKey
    ).toBe("hours@north");
    expect(
      extractFacts(input("Open 9am-5pm, and at the north studio.")).find((fact) => fact.kind === "hours")?.factKey
    ).toBe("hours@north");
    expect(
      extractFacts(input("Downtown location, open 9am-5pm, at the north studio and the downtown office.")).find(
        (fact) => fact.kind === "hours"
      )?.factKey
    ).toBe("hours@downtown");
    expect(
      extractFacts(input("Open 9am-5pm, at the north studio then call the desk.")).find(
        (fact) => fact.kind === "hours"
      )?.factKey
    ).toBe("hours@north");
    expect(
      extractFacts(input("Downtown location, open 9am-5pm, at the north studio by appointment.")).find(
        (fact) => fact.kind === "hours"
      )?.factKey
    ).toBe("hours@north");
    expect(
      extractFacts(input("Open 9am-5pm, at the north studio daily.")).find((fact) => fact.kind === "hours")?.factKey
    ).toBe("hours@north");
    const leaked = extractFacts(
      input("Open 9am-5pm, at the north studio, 10am-6pm, Saturday 11am-3pm.")
    ).filter((fact) => fact.kind === "hours");
    expect(leaked.map((fact) => `${fact.factKey}:${fact.displayValue}`).sort()).toEqual([
      "hours:10am-6pm",
      "hours:saturday:11am-3pm",
      "hours@north:9am-5pm"
    ]);
    expect(
      extractFacts(input("Downtown location, open 9am-5pm.")).find((fact) => fact.kind === "hours")?.factKey
    ).toBe("hours@downtown");
    expect(
      extractFacts(input("Open 9am-5pm at the north studio.")).find((fact) => fact.kind === "hours")?.factKey
    ).toBe("hours@north");
    expect(
      extractFacts(input("Downtown location and uptown location, open 9am-5pm.")).find(
        (fact) => fact.kind === "hours"
      )?.factKey
    ).toBe("hours");
    expect(
      extractFacts(input("Open 9am-5pm at the downtown location and the uptown location.")).find(
        (fact) => fact.kind === "hours"
      )?.factKey
    ).toBe("hours");
    expect(
      extractFacts(input("Downtown location, open 9am-5pm at the north studio.")).find(
        (fact) => fact.kind === "hours"
      )?.factKey
    ).toBe("hours@north");
    const trailing = extractFacts(input("Open 9am-5pm at the north studio, 10am-6pm.")).filter(
      (fact) => fact.kind === "hours"
    );
    expect(trailing.map((fact) => `${fact.factKey}:${fact.displayValue}`).sort()).toEqual([
      "hours:10am-6pm",
      "hours@north:9am-5pm"
    ]);
    expect(
      extractFacts(input("Open 9am-5pm at the east downtown location.")).find((fact) => fact.kind === "hours")
        ?.factKey
    ).toBe("hours@east-downtown");
    const cell = extractFacts(input("Owner cell: (218) 770-2372."));
    expect(cell.find((fact) => fact.kind === "phone")?.label).toBe("personal line");
    const branch = extractFacts(input("Second location phone: (520) 555-0166."));
    expect(branch.find((fact) => fact.kind === "phone")?.label).toBe("location phone");
    expect(extractFacts(input("Staff phone: (480) 555-1111.")).find((fact) => fact.kind === "phone")?.label).toBe(
      "staff line"
    );
    expect(extractFacts(input("Team line: (480) 555-1112.")).find((fact) => fact.kind === "phone")?.label).toBe(
      "staff line"
    );
    expect(extractFacts(input("Caller phone: (480) 555-1113.")).find((fact) => fact.kind === "phone")?.label).toBe(
      "lead phone"
    );
    expect(
      extractFacts(input("Main Desk (480) 555-1114.")).find((fact) => fact.kind === "phone")?.label
    ).toBeUndefined();
  });
});
