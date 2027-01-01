/**
 * Reversed named offer replies: "Carlos, 1" as well as "1, Carlos".
 *
 * Amy Laidlaw teammates texted "Carlos, 1" / "Orbie, 1" / "Glenn, 1" to claim
 * leads. Digit-first parsing missed the shape, the reply fell through to the
 * team-member gate, was stored silent, and the lead was re-offered.
 *
 * Levels tested here, honestly: the pure parser and the pure resolve helper
 * (name matched against the sender's live candidates) are unit tested, which
 * is where the claim/pass/no-op decision is made. The telnyx-sms-inbound
 * webhook itself is Deno and outside vitest coverage, so its wiring is
 * source-pinned at the bottom, the same pattern as
 * sms-inbound-offer-reply-normalize.test.ts. Once the helper feeds
 * { digit, timeframe: name } plus the matched candidate ids into the
 * existing comma branch, claiming, passing, and the "Which one?" ask-back
 * are the digit-first code paths, already covered by the offer-identity
 * and timeframe suites. The ids matter: the branch must act on the
 * whole-word match, never rematch the typed name with the flattening
 * digit-first matcher, which can pick a different lead.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  parseClaimWithTimeframe,
  parseNameThenDigitOfferReply,
  resolveNameFirstOfferReply,
  resolvedNameFirstMatch
} from "../supabase/functions/_shared/ai_flows/claim_timeframe";
import {
  ambiguousClaimText,
  matchOfferByLeadName,
  type OfferCandidate
} from "../supabase/functions/_shared/ai_flows/offer_identity";

describe("parseNameThenDigitOfferReply accepts the reversed forms", () => {
  it("parses '<name>, <digit>', '<name>,<digit>', and '<name> <digit>'", () => {
    expect(parseNameThenDigitOfferReply("Carlos, 1")).toEqual({ digit: "1", name: "Carlos" });
    expect(parseNameThenDigitOfferReply("Carlos,1")).toEqual({ digit: "1", name: "Carlos" });
    expect(parseNameThenDigitOfferReply("Carlos 1")).toEqual({ digit: "1", name: "Carlos" });
    expect(parseNameThenDigitOfferReply("Orbie, 1")).toEqual({ digit: "1", name: "Orbie" });
    expect(parseNameThenDigitOfferReply("Glenn, 1")).toEqual({ digit: "1", name: "Glenn" });
  });

  it("parses the pass digit in every separator form", () => {
    expect(parseNameThenDigitOfferReply("Carlos, 2")).toEqual({ digit: "2", name: "Carlos" });
    expect(parseNameThenDigitOfferReply("Carlos,2")).toEqual({ digit: "2", name: "Carlos" });
    expect(parseNameThenDigitOfferReply("Carlos 2")).toEqual({ digit: "2", name: "Carlos" });
  });

  it("is case-insensitive and tolerates space before the comma", () => {
    expect(parseNameThenDigitOfferReply("CARLOS , 1")).toEqual({ digit: "1", name: "CARLOS" });
    expect(parseNameThenDigitOfferReply("carlos, 1")).toEqual({ digit: "1", name: "carlos" });
    expect(parseNameThenDigitOfferReply("  Carlos ,  1  ")).toEqual({
      digit: "1",
      name: "Carlos"
    });
  });

  it("strips copy wrapping, so starred and quoted replies parse", () => {
    expect(parseNameThenDigitOfferReply("*Carlos, 1*")).toEqual({ digit: "1", name: "Carlos" });
    expect(parseNameThenDigitOfferReply('"Carlos, 1"')).toEqual({ digit: "1", name: "Carlos" });
  });

  it("tolerates a trailing period or exclamation mark", () => {
    expect(parseNameThenDigitOfferReply("Carlos, 1.")).toEqual({ digit: "1", name: "Carlos" });
    expect(parseNameThenDigitOfferReply("Carlos, 1!")).toEqual({ digit: "1", name: "Carlos" });
    expect(parseNameThenDigitOfferReply("Carlos 2!")).toEqual({ digit: "2", name: "Carlos" });
  });

  it("keeps multi-word, hyphenated, apostrophe, and accented names whole", () => {
    expect(parseNameThenDigitOfferReply("Carlos Othon, 1")).toEqual({
      digit: "1",
      name: "Carlos Othon"
    });
    expect(parseNameThenDigitOfferReply("Carlos Othon 1")).toEqual({
      digit: "1",
      name: "Carlos Othon"
    });
    expect(parseNameThenDigitOfferReply("Mary-Jane, 1")).toEqual({
      digit: "1",
      name: "Mary-Jane"
    });
    expect(parseNameThenDigitOfferReply("O'Brien, 2")).toEqual({ digit: "2", name: "O'Brien" });
    expect(parseNameThenDigitOfferReply("Mu\u00f1oz, 1")).toEqual({
      digit: "1",
      name: "Mu\u00f1oz"
    });
  });

  it("parses ordinary text that merely ends in 1 or 2 (the live match is the guard)", () => {
    // "Table 2" must parse here and be stopped later by having no matching
    // live candidate, never by guessing at the parser level.
    expect(parseNameThenDigitOfferReply("Table 2")).toEqual({ digit: "2", name: "Table" });
  });
});

describe("parseNameThenDigitOfferReply rejects everything else", () => {
  it("returns null for digit-first replies, bare digits, and 86", () => {
    for (const body of ["1, Carlos", "1,Carlos", "1 Carlos", "1", "2", "86", "86, note"]) {
      expect(parseNameThenDigitOfferReply(body), body).toBeNull();
    }
  });

  it("returns null for the digit-first ETA and pass-reason forms", () => {
    expect(parseNameThenDigitOfferReply("1, 20 min")).toBeNull();
    expect(parseNameThenDigitOfferReply("2, out of town")).toBeNull();
  });

  it("returns null when the trailing digit is not the claim or pass digit", () => {
    for (const body of ["Carlos, 86", "Carlos, 3", "Carlos, 12", "Carlos 12", "Carlos, 0"]) {
      expect(parseNameThenDigitOfferReply(body), body).toBeNull();
    }
  });

  it("returns null for a name with no digit, an empty body, or trailing words", () => {
    for (const body of ["Carlos", "", "   ", "Carlos,", "Carlos, 1 please", "Carlos,, 1"]) {
      expect(parseNameThenDigitOfferReply(body), body).toBeNull();
    }
  });

  it("returns null when the name carries digits or does not start with a letter", () => {
    for (const body of ["Carlos2, 1", ", 1", "-Carlos, 1", "Carlos - 1"]) {
      expect(parseNameThenDigitOfferReply(body), body).toBeNull();
    }
  });

  it("returns null for an overlong name instead of matching on a paragraph", () => {
    expect(parseNameThenDigitOfferReply(`${"a".repeat(121)}, 1`)).toBeNull();
  });
});

describe("parseClaimWithTimeframe is unchanged by the reversed form", () => {
  it("still parses digit-first and still misses name-first", () => {
    expect(parseClaimWithTimeframe("1, Carlos")).toEqual({ digit: "1", timeframe: "Carlos" });
    expect(parseClaimWithTimeframe("1,Carlos")).toEqual({ digit: "1", timeframe: "Carlos" });
    expect(parseClaimWithTimeframe("1, 20 min")).toEqual({ digit: "1", timeframe: "20 min" });
    expect(parseClaimWithTimeframe("2, out of town")).toEqual({
      digit: "2",
      timeframe: "out of town"
    });
    expect(parseClaimWithTimeframe("86, note")).toEqual({ digit: "86", timeframe: "note" });
    expect(parseClaimWithTimeframe("Carlos, 1")).toBeNull();
    expect(parseClaimWithTimeframe("1")).toBeNull();
    expect(parseClaimWithTimeframe("2")).toBeNull();
    expect(parseClaimWithTimeframe("86")).toBeNull();
  });
});

const carlosOffer: OfferCandidate = {
  runId: "run-carlos",
  leadLabel: "Carlos Othon",
  leadPhone: "+15551230001"
};
const glennOffer: OfferCandidate = {
  runId: "run-glenn",
  leadLabel: "Glenn Parker",
  leadPhone: "+15551230002"
};

function resolve(body: string, candidates: readonly OfferCandidate[]) {
  const parsed = parseNameThenDigitOfferReply(body);
  if (!parsed) return null;
  const resolved = resolveNameFirstOfferReply(parsed, candidates);
  if (!resolved) return null;
  // The comma-branch input shape; matchedRunIds are asserted directly in
  // the rematch regression suite below.
  return { digit: resolved.digit, timeframe: resolved.timeframe };
}

describe("resolveNameFirstOfferReply guards on the sender's live candidates", () => {
  it("feeds a matched claim into the comma branch exactly like '1, Carlos'", () => {
    expect(resolve("Carlos, 1", [carlosOffer, glennOffer])).toEqual({
      digit: "1",
      timeframe: "Carlos"
    });
    expect(resolve("CARLOS , 1", [carlosOffer])).toEqual({ digit: "1", timeframe: "CARLOS" });
    expect(resolve("*Carlos, 1*", [carlosOffer])).toEqual({ digit: "1", timeframe: "Carlos" });
    // The digit-first regression: same candidates, same comma-branch input.
    expect(parseClaimWithTimeframe("1, Carlos")).toEqual({ digit: "1", timeframe: "Carlos" });
  });

  it("feeds a matched pass exactly like '2, Carlos'", () => {
    expect(resolve("Carlos, 2", [carlosOffer, glennOffer])).toEqual({
      digit: "2",
      timeframe: "Carlos"
    });
    expect(parseClaimWithTimeframe("2, Carlos")).toEqual({ digit: "2", timeframe: "Carlos" });
  });

  it("matches alert and booking candidates, not only offer runs", () => {
    const alert: OfferCandidate = {
      runId: "alert:alert-1",
      leadLabel: "Carlos Othon",
      leadPhone: "+15551230001"
    };
    const booking: OfferCandidate = {
      runId: "booking:offer-1",
      leadLabel: "Carlos Othon",
      leadPhone: ""
    };
    expect(resolve("Carlos, 1", [alert])).toEqual({ digit: "1", timeframe: "Carlos" });
    expect(resolve("Carlos, 1", [booking])).toEqual({ digit: "1", timeframe: "Carlos" });
  });

  it("claims nothing and asks nothing back when the name matches no live candidate", () => {
    // Null here means claimTf stays null in the webhook: today's path, no
    // claim, and no new ask-back text.
    expect(resolve("Zelda, 1", [carlosOffer, glennOffer])).toBeNull();
    expect(resolve("Zelda, 2", [carlosOffer, glennOffer])).toBeNull();
  });

  it("changes nothing for a sender with no live offers, customer text included", () => {
    expect(resolve("Carlos, 1", [])).toBeNull();
    expect(resolve("Table 2", [])).toBeNull();
    expect(resolve("Table 2", [carlosOffer])).toBeNull();
  });

  it("feeds an ambiguous name through so the comma branch asks 'Which one?'", () => {
    const otherCarlos: OfferCandidate = {
      runId: "run-carlos-2",
      leadLabel: "Carlos Reyes",
      leadPhone: "+15551230003"
    };
    const candidates = [carlosOffer, otherCarlos];
    expect(resolve("Carlos, 1", candidates)).toEqual({ digit: "1", timeframe: "Carlos" });
    const resolved = resolveNameFirstOfferReply({ digit: "1", name: "Carlos" }, candidates);
    expect(resolved?.matchedRunIds).toEqual(["run-carlos", "run-carlos-2"]);
    const match = resolvedNameFirstMatch(candidates, resolved?.matchedRunIds ?? []);
    expect(match.kind).toBe("ambiguous");
    if (match.kind === "ambiguous") {
      expect(ambiguousClaimText(match.labels)).toContain("Which one?");
      expect(ambiguousClaimText(match.labels)).toContain("Carlos Othon");
      expect(ambiguousClaimText(match.labels)).toContain("Carlos Reyes");
    }
  });

  it("matches case- and accent-insensitively, like the digit-first path", () => {
    const sofia: OfferCandidate = {
      runId: "run-sofia",
      leadLabel: "Sof\u00eda Mu\u00f1oz",
      leadPhone: "+15551230004"
    };
    expect(resolve("Sofia, 1", [sofia])).toEqual({ digit: "1", timeframe: "Sofia" });
    expect(resolve("Munoz, 1", [sofia])).toEqual({ digit: "1", timeframe: "Munoz" });
  });

  it("does not let a same-phone alert twin make the match ambiguous or unmatched", () => {
    const alertTwin: OfferCandidate = {
      runId: "alert:alert-1",
      leadLabel: "Carlos Othon",
      leadPhone: "+15551230001"
    };
    expect(resolve("Carlos, 1", [carlosOffer, alertTwin])).toEqual({
      digit: "1",
      timeframe: "Carlos"
    });
  });
});

describe("resolveNameFirstOfferReply requires a whole-word name match", () => {
  const jamie: OfferCandidate = {
    runId: "run-jamie",
    leadLabel: "Jamie Lee",
    leadPhone: "+15551230005"
  };
  const anderson: OfferCandidate = {
    runId: "run-anderson",
    leadLabel: "Bob Anderson",
    leadPhone: "+15551230006"
  };
  const ortiz: OfferCandidate = {
    runId: "run-ortiz",
    leadLabel: "Ana Ortiz",
    leadPhone: "+15551230007"
  };
  const iris: OfferCandidate = {
    runId: "run-iris",
    leadLabel: "Iris Lee",
    leadPhone: "+15551230008"
  };

  it("never claims or passes on a substring or prefix fragment", () => {
    // The bare-space separator makes these read as ordinary text; none of
    // them may enter the comma branch, so no claim, no pass, no ask-back.
    expect(resolve("am 1", [jamie])).toBeNull();
    expect(resolve("on 1", [anderson])).toBeNull();
    expect(resolve("so 1", [anderson])).toBeNull();
    expect(resolve("or 1", [ortiz])).toBeNull();
    expect(resolve("Park 2", [glennOffer])).toBeNull();
    expect(resolve("C,1", [carlosOffer])).toBeNull();
    expect(resolve("Car 1", [carlosOffer])).toBeNull();
  });

  it("never asks back on a one-letter or prefix fragment either", () => {
    expect(resolve("a 1", [anderson])).toBeNull();
    expect(resolve("an 1", [anderson])).toBeNull();
    expect(resolve("I 1", [iris])).toBeNull();
    expect(resolve("And 2", [anderson])).toBeNull();
  });

  it("still resolves full labels and whole first, middle, and surname tokens", () => {
    expect(resolve("Carlos,1", [carlosOffer])).toEqual({ digit: "1", timeframe: "Carlos" });
    expect(resolve("Carlos 1", [carlosOffer])).toEqual({ digit: "1", timeframe: "Carlos" });
    expect(resolve("Carlos Othon,1", [carlosOffer])).toEqual({
      digit: "1",
      timeframe: "Carlos Othon"
    });
    expect(resolve("Othon,1", [carlosOffer])).toEqual({ digit: "1", timeframe: "Othon" });
    expect(resolve("Glenn,1", [glennOffer])).toEqual({ digit: "1", timeframe: "Glenn" });
    // Round 3: a pass resolves only on the full first name or full name,
    // so a surname alone no longer passes a lead.
    expect(resolve("Lee,2", [jamie])).toBeNull();
    expect(resolve("Jamie,2", [jamie])).toEqual({ digit: "2", timeframe: "Jamie" });
    expect(resolve("*Carlos, 1*", [carlosOffer])).toEqual({ digit: "1", timeframe: "Carlos" });
  });

  it("ignores candidates with no captured name and unmatchable typed names", () => {
    const unnamed: OfferCandidate = { runId: "run-unnamed", leadLabel: "", leadPhone: "" };
    expect(resolve("Carlos, 1", [unnamed, carlosOffer])).toEqual({
      digit: "1",
      timeframe: "Carlos"
    });
    expect(resolve("Carlos, 1", [unnamed])).toBeNull();
    expect(resolveNameFirstOfferReply({ digit: "1", name: "---" }, [carlosOffer])).toBeNull();
  });

  it("leaves digit-first partial matching unchanged", () => {
    // "1, Carl" keeps the digit-first matcher's substring/prefix behavior;
    // only the reversed form got stricter.
    expect(parseClaimWithTimeframe("1, Carl")).toEqual({ digit: "1", timeframe: "Carl" });
    expect(parseNameThenDigitOfferReply("1, Carl")).toBeNull();
    expect(matchOfferByLeadName([carlosOffer], "Carl").kind).toBe("one");
  });
});

describe("punctuated names match as whole whitespace words", () => {
  const maryJane: OfferCandidate = {
    runId: "run-mary-jane",
    leadLabel: "Mary-Jane Smith",
    leadPhone: "+15551230010"
  };
  const obrien: OfferCandidate = {
    runId: "run-obrien",
    leadLabel: "Liam O'Brien",
    leadPhone: "+15551230011"
  };
  const jSmith: OfferCandidate = {
    runId: "run-j-smith",
    leadLabel: "J. Smith",
    leadPhone: "+15551230012"
  };
  const bobs: OfferCandidate = {
    runId: "run-bobs",
    leadLabel: "Bob's Diner",
    leadPhone: "+15551230013"
  };

  it("resolves a hyphenated or apostrophe name inside a longer label", () => {
    // Splitting on whitespace before punctuation handling keeps the
    // internal hyphen/apostrophe part of its word.
    expect(resolve("Mary-Jane, 1", [maryJane])).toEqual({ digit: "1", timeframe: "Mary-Jane" });
    expect(resolve("Mary-Jane 2", [maryJane])).toEqual({ digit: "2", timeframe: "Mary-Jane" });
    expect(resolve("O'Brien, 1", [obrien])).toEqual({ digit: "1", timeframe: "O'Brien" });
    expect(resolve("O\u2019Brien, 1", [obrien])).toEqual({
      digit: "1",
      timeframe: "O\u2019Brien"
    });
    expect(resolve("Smith, 1", [maryJane])).toEqual({ digit: "1", timeframe: "Smith" });
    expect(resolve("Mary-Jane Smith, 1", [maryJane])).toEqual({
      digit: "1",
      timeframe: "Mary-Jane Smith"
    });
    expect(resolve("J. Smith, 1", [jSmith])).toEqual({ digit: "1", timeframe: "J. Smith" });
  });

  it("never resolves a single-letter punctuation fragment", () => {
    // Flattening punctuation to spaces used to invent these tokens; none
    // may claim, pass, or ask back.
    expect(resolve("O, 1", [obrien])).toBeNull();
    expect(resolve("J, 1", [jSmith])).toBeNull();
    expect(resolve("S, 1", [bobs])).toBeNull();
    expect(resolve("S 2", [bobs])).toBeNull();
    expect(resolve("Brien, 1", [obrien])).toBeNull();
    expect(resolve("Jane, 1", [maryJane])).toBeNull();
    expect(resolve("Mary, 1", [maryJane])).toBeNull();
  });

  it("trims edge punctuation on label words without splitting them", () => {
    const wrapped: OfferCandidate = {
      runId: "run-wrapped",
      leadLabel: "(Carlos) --- Othon",
      leadPhone: "+15551230014"
    };
    expect(resolve("Carlos, 1", [wrapped])).toEqual({ digit: "1", timeframe: "Carlos" });
    expect(resolve("Othon, 1", [wrapped])).toEqual({ digit: "1", timeframe: "Othon" });
  });

  it("requires a multi-word typed name to equal the full label", () => {
    expect(resolve("Carlos Reyes, 1", [carlosOffer])).toBeNull();
    expect(resolve("Carlos Othon Reyes, 1", [carlosOffer])).toBeNull();
  });
});

describe("NFD accented names parse and resolve", () => {
  const sofia: OfferCandidate = {
    runId: "run-sofia-nfd",
    leadLabel: "Sof\u00eda Mu\u00f1oz",
    leadPhone: "+15551230009"
  };

  it("parses combining-mark (NFD) names", () => {
    expect(parseNameThenDigitOfferReply("Mun\u0303oz, 1")).toEqual({
      digit: "1",
      name: "Mun\u0303oz"
    });
    expect(parseNameThenDigitOfferReply("Sofi\u0301a, 1")).toEqual({
      digit: "1",
      name: "Sofi\u0301a"
    });
  });

  it("resolves NFD typed names against accented lead labels", () => {
    expect(resolve("Mun\u0303oz, 1", [sofia])).toEqual({
      digit: "1",
      timeframe: "Mun\u0303oz"
    });
    expect(resolve("Sofi\u0301a, 1", [sofia])).toEqual({
      digit: "1",
      timeframe: "Sofi\u0301a"
    });
    expect(resolve("Sofi\u0301a Mun\u0303oz, 1", [sofia])).toEqual({
      digit: "1",
      timeframe: "Sofi\u0301a Mun\u0303oz"
    });
  });

  it("still rejects a name that does not start with a letter", () => {
    expect(parseNameThenDigitOfferReply("\u0303oz, 1")).toBeNull();
    expect(parseNameThenDigitOfferReply("1Munoz, 1")).toBeNull();
  });
});

describe("the comma branch acts on the matched ids, never a name rematch", () => {
  const maryJaneSmith: OfferCandidate = {
    runId: "run-mary-jane-smith",
    leadLabel: "Mary-Jane Smith",
    leadPhone: "+15551230020"
  };
  // A different live lead whose label is exactly the punctuation-flattened
  // form of the typed name.
  const maryJane: OfferCandidate = {
    runId: "run-mary-jane",
    leadLabel: "Mary Jane",
    leadPhone: "+15551230021"
  };

  it("claims the whole-word match, not the flattened exact-label rematch", () => {
    const candidates = [maryJaneSmith, maryJane];
    const resolved = resolveNameFirstOfferReply({ digit: "1", name: "Mary-Jane" }, candidates);
    expect(resolved).toEqual({
      digit: "1",
      timeframe: "Mary-Jane",
      matchedRunIds: ["run-mary-jane-smith"]
    });
    // The bug this guards: rematching the typed name in the comma branch
    // flattens the hyphen and exact-hits the other lead.
    expect(matchOfferByLeadName(candidates, "Mary-Jane")).toEqual({
      kind: "one",
      runId: "run-mary-jane",
      label: "Mary Jane"
    });
    expect(resolvedNameFirstMatch(candidates, resolved?.matchedRunIds ?? [])).toEqual({
      kind: "one",
      runId: "run-mary-jane-smith",
      label: "Mary-Jane Smith"
    });
  });

  it("keeps a whole-word ambiguity instead of collapsing onto the flattened label", () => {
    const maryJaneJones: OfferCandidate = {
      runId: "run-mary-jane-jones",
      leadLabel: "Mary-Jane Jones",
      leadPhone: "+15551230022"
    };
    const candidates = [maryJaneSmith, maryJaneJones, maryJane];
    const resolved = resolveNameFirstOfferReply({ digit: "1", name: "Mary-Jane" }, candidates);
    expect(resolved?.matchedRunIds).toEqual(["run-mary-jane-smith", "run-mary-jane-jones"]);
    const match = resolvedNameFirstMatch(candidates, resolved?.matchedRunIds ?? []);
    expect(match).toEqual({
      kind: "ambiguous",
      labels: ["Mary-Jane Smith", "Mary-Jane Jones"]
    });
    if (match.kind === "ambiguous") {
      expect(ambiguousClaimText(match.labels)).toContain("Which one?");
      expect(ambiguousClaimText(match.labels)).not.toContain("Mary Jane.");
    }
  });

  it("drops vanished ids and reports none instead of guessing another lead", () => {
    expect(resolvedNameFirstMatch([maryJane], ["run-mary-jane-smith"])).toEqual({
      kind: "none"
    });
    expect(resolvedNameFirstMatch([], ["run-mary-jane-smith"])).toEqual({ kind: "none" });
    // One of two ambiguous ids vanished: the survivor is the match.
    expect(
      resolvedNameFirstMatch([maryJaneSmith, maryJane], [
        "run-mary-jane-smith",
        "run-mary-jane-jones"
      ])
    ).toEqual({ kind: "one", runId: "run-mary-jane-smith", label: "Mary-Jane Smith" });
  });

  it("suffixes identical ambiguous labels with last four digits", () => {
    const twin: OfferCandidate = {
      runId: "run-carlos-twin",
      leadLabel: "Carlos Othon",
      leadPhone: "+15551230099"
    };
    expect(
      resolvedNameFirstMatch([carlosOffer, twin], ["run-carlos", "run-carlos-twin"])
    ).toEqual({
      kind: "ambiguous",
      labels: ["Carlos Othon (...0001)", "Carlos Othon (...0099)"]
    });
  });
});

describe("telnyx-sms-inbound wiring (source pins)", () => {
  const webhook = readFileSync("supabase/functions/telnyx-sms-inbound/index.ts", "utf8");

  it("imports the reversed parser and resolver from claim_timeframe", () => {
    expect(webhook).toContain("parseNameThenDigitOfferReply");
    expect(webhook).toContain("resolveNameFirstOfferReply");
    expect(webhook).toContain("resolvedNameFirstMatch");
  });

  it("only resolves the reversed form when digit-first parsing missed", () => {
    expect(webhook).toContain("let claimTf = parseClaimWithTimeframe(replyBody)");
    expect(webhook).toContain("const nameFirst = parseNameThenDigitOfferReply(replyBody)");
    const reversedAt = webhook.indexOf("const nameFirst = parseNameThenDigitOfferReply(replyBody)");
    const commaBranchAt = webhook.indexOf('if (claimTf && claimTf.digit !== "86")');
    expect(reversedAt).toBeGreaterThan(-1);
    expect(commaBranchAt).toBeGreaterThan(reversedAt);
  });

  it("resolves against offers, unowned alerts, and booking claims for this sender", () => {
    const reversedAt = webhook.indexOf("const nameFirst = parseNameThenDigitOfferReply(replyBody)");
    const commaBranchAt = webhook.indexOf('if (claimTf && claimTf.digit !== "86")');
    const block = webhook.slice(reversedAt, commaBranchAt);
    expect(block).toContain("findLiveOfferRunsFor(supabase, businessId, from)");
    expect(block).toContain("findLiveUnownedAlertsFor(");
    expect(block).toContain("findLiveBookingClaimsFor(");
    expect(block).toContain("collapseOfferCandidates([");
    expect(block).toContain("ALERT_CANDIDATE_PREFIX");
    expect(block).toContain("BOOKING_CANDIDATE_PREFIX");
    expect(block).toContain("const resolved = resolveNameFirstOfferReply(nameFirst, combined)");
    expect(block).toContain("nameFirstMatchedRunIds = resolved.matchedRunIds");
  });

  it("resolves the comma branch from the matched ids, never rematching the name", () => {
    // The flattening digit-first matcher is only for digit-first replies;
    // a reversed reply's match comes from its whole-word matched ids.
    expect(webhook).toContain("? resolvedNameFirstMatch(combined, nameFirstMatchedRunIds)");
    expect(webhook).toContain(": matchNamedOfferReply(combined, claimTf.timeframe, \"1\")");
    expect(webhook).toContain("nameFirstMatchedRunIds !== null");
  });

  it("constrains late and expired claims to the matched ids", () => {
    // A matched candidate that vanished between reads must not let the
    // late/expired matchers rematch the flattened typed name onto a
    // different lead.
    expect(webhook).toContain("matchedRunIds: nameFirstMatchedRunIds");
    expect(webhook).toContain("matchedRunIds: args.matchedRunIds");
    expect(webhook.split("matchedRunIds: nameFirstMatchedRunIds")).toHaveLength(4);
    // The pass path filters to the matched ids too, and LiveClaimArgs
    // declares the field the call site passes (Deno TS2353 otherwise).
    expect(webhook).toContain("matchedRunIds?: string[] | null;");
    expect(webhook).toContain("args.matchedRunIds?.includes(o.run.id)");
  });

  it("never feeds the comma branch without the live-candidate match", () => {
    // The only assignment from the reversed form goes through the resolver;
    // there is no direct { digit, timeframe: name } shortcut in the webhook.
    expect(webhook).not.toContain("timeframe: nameFirst.name");
    expect(webhook).not.toContain("claimTf = { digit: nameFirst.digit");
  });

  it("leaves the bare-digit gates reading the normalized body, unchanged", () => {
    expect(webhook).toContain('const bareClaim = offerReplyBody === "1"');
    expect(webhook).toContain('const barePass = offerReplyBody === "2"');
    expect(webhook).toContain('if (offerReplyBody === "86"');
  });
});
