import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  decideForEach,
  encodeForEachProgress,
  forEachOutcomeVars,
  forEachProgressVar,
  forEachResultVars,
  isUnsafeBrowseHost,
  normalizeBrowseUrl,
  parseActionResponse,
  parseForEachProgress,
  parseRenderResponse,
  renderErrorFields,
  renderErrorKind,
  type ForEachSummary
} from "../supabase/functions/_shared/ai_flows/browse";

describe("isUnsafeBrowseHost", () => {
  it.each([
    ["localhost", true],
    ["api.localhost", true],
    ["metadata", true],
    ["metadata.google.internal", true],
    ["db.internal", true],
    ["::1", true],
    ["fd00::1", true],
    ["0.0.0.0", true],
    ["10.1.2.3", true],
    ["127.0.0.1", true],
    ["169.254.169.254", true],
    ["172.16.0.1", true],
    ["172.31.255.255", true],
    ["192.168.1.1", true],
    ["100.64.0.1", true],
    ["224.0.0.1", true],
    ["255.255.255.255", true],
    ["256.1.1.1", true],
    // not a 4-octet literal → treated as a (non-resolving) hostname, not unsafe
    ["1.2.3", false],
    // public / safe
    ["rfrl.to", false],
    ["www.referralexchange.com", false],
    ["8.8.8.8", false],
    ["172.15.0.1", false],
    ["172.32.0.1", false],
    ["100.63.0.1", false],
    ["100.128.0.1", false],
    ["192.167.0.1", false],
    ["169.253.0.1", false]
  ])("classifies %s unsafe=%s", (host, expected) => {
    expect(isUnsafeBrowseHost(host)).toBe(expected);
  });
});

describe("normalizeBrowseUrl", () => {
  it("returns a canonical https URL", () => {
    expect(normalizeBrowseUrl("https://rfrl.to/abc")).toBe("https://rfrl.to/abc");
  });
  it("allows http too", () => {
    expect(normalizeBrowseUrl("http://example.com/x")).toBe("http://example.com/x");
  });
  it("rejects unparseable input", () => {
    expect(normalizeBrowseUrl("not a url")).toBeNull();
  });
  it("rejects non-http(s) schemes", () => {
    expect(normalizeBrowseUrl("ftp://example.com")).toBeNull();
    expect(normalizeBrowseUrl("file:///etc/passwd")).toBeNull();
  });
  it("rejects unsafe hosts", () => {
    expect(normalizeBrowseUrl("http://169.254.169.254/latest/meta-data")).toBeNull();
    expect(normalizeBrowseUrl("http://localhost:3000")).toBeNull();
  });
});

describe("parseRenderResponse", () => {
  it("accepts a full contract body", () => {
    expect(
      parseRenderResponse(
        { finalUrl: "https://x.com/final", text: "hello", html: "<p>hello</p>" },
        "https://x.com/req"
      )
    ).toEqual({ finalUrl: "https://x.com/final", text: "hello", html: "<p>hello</p>" });
  });
  it("falls back to requestedUrl when finalUrl missing", () => {
    expect(parseRenderResponse({ text: "hi" }, "https://x.com/req")).toEqual({
      finalUrl: "https://x.com/req",
      text: "hi",
      html: ""
    });
  });
  it("accepts html-only bodies", () => {
    expect(parseRenderResponse({ html: "<p>x</p>" }, "https://x.com/req")).toEqual({
      finalUrl: "https://x.com/req",
      text: "",
      html: "<p>x</p>"
    });
  });
  it("carries a screenshotBase64 through when present", () => {
    expect(
      parseRenderResponse({ text: "hi", screenshotBase64: "aGVsbG8=" }, "https://x.com/req")
    ).toEqual({
      finalUrl: "https://x.com/req",
      text: "hi",
      html: "",
      screenshotBase64: "aGVsbG8="
    });
  });
  it("drops an empty or non-string screenshotBase64", () => {
    expect(parseRenderResponse({ text: "hi", screenshotBase64: "" }, "u")).toEqual({
      finalUrl: "u",
      text: "hi",
      html: ""
    });
    expect(parseRenderResponse({ text: "hi", screenshotBase64: 42 }, "u")).toEqual({
      finalUrl: "u",
      text: "hi",
      html: ""
    });
  });
  it("rejects non-object or empty bodies", () => {
    expect(parseRenderResponse(null, "u")).toBeNull();
    expect(parseRenderResponse("nope", "u")).toBeNull();
    expect(parseRenderResponse({}, "u")).toBeNull();
    expect(parseRenderResponse({ finalUrl: "x" }, "u")).toBeNull();
  });
});

describe("renderErrorKind", () => {
  it.each([
    ["login_failed", "login"],
    ["auth_config_error", "login"],
    ["action_failed", "action"],
    ["render_failed", "transient"],
    ["", "transient"],
    ["something_unknown", "transient"]
  ])("maps %s -> %s", (code, expected) => {
    expect(renderErrorKind(code)).toBe(expected);
  });
});

describe("renderErrorFields", () => {
  it("pulls string error + detail", () => {
    expect(renderErrorFields({ error: "action_failed", detail: "click timeout" })).toEqual({
      error: "action_failed",
      detail: "click timeout"
    });
  });
  it("treats a success body (no error) as empty", () => {
    expect(renderErrorFields({ finalUrl: "x", actionsCompleted: 3 })).toEqual({
      error: "",
      detail: ""
    });
  });
  it("ignores non-string error/detail", () => {
    expect(renderErrorFields({ error: 42, detail: { x: 1 } })).toEqual({ error: "", detail: "" });
  });
  it("returns empty for non-object bodies", () => {
    expect(renderErrorFields(null)).toEqual({ error: "", detail: "" });
    expect(renderErrorFields("nope")).toEqual({ error: "", detail: "" });
    expect(renderErrorFields(undefined)).toEqual({ error: "", detail: "" });
  });
});

describe("parseActionResponse", () => {
  it("accepts a full action-mode body", () => {
    expect(
      parseActionResponse(
        {
          finalUrl: "https://x.com/final",
          actionsCompleted: 3,
          text: "Lead accepted",
          html: "<p>Lead accepted</p>",
          screenshotBase64: "aGVsbG8="
        },
        "https://x.com/req"
      )
    ).toEqual({
      finalUrl: "https://x.com/final",
      actionsCompleted: 3,
      text: "Lead accepted",
      html: "<p>Lead accepted</p>",
      screenshotBase64: "aGVsbG8="
    });
  });
  it("falls back to requestedUrl and floors a fractional count", () => {
    expect(parseActionResponse({ actionsCompleted: 2.7 }, "https://x.com/req")).toEqual({
      finalUrl: "https://x.com/req",
      actionsCompleted: 2,
      text: "",
      html: ""
    });
  });
  it("defaults text/html to empty strings when the service omits them", () => {
    // An older render service (pre same-pass-extraction) returns no text/html;
    // a browse_action WITHOUT fields must still parse cleanly.
    expect(parseActionResponse({ actionsCompleted: 1 }, "u")).toEqual({
      finalUrl: "u",
      actionsCompleted: 1,
      text: "",
      html: ""
    });
  });
  it("keeps the click time the renderer reports and drops a blank one", () => {
    expect(
      parseActionResponse(
        { actionsCompleted: 1, actionStartedAt: " 2026-10-24T16:05:00.000Z " },
        "u"
      )
    ).toMatchObject({ actionStartedAt: "2026-10-24T16:05:00.000Z" });
    expect(parseActionResponse({ actionsCompleted: 1, actionStartedAt: "  " }, "u")).toEqual({
      finalUrl: "u",
      actionsCompleted: 1,
      text: "",
      html: ""
    });
    expect(parseActionResponse({ actionsCompleted: 1, actionStartedAt: 5 }, "u")).toEqual({
      finalUrl: "u",
      actionsCompleted: 1,
      text: "",
      html: ""
    });
  });
  it("drops empty/non-string screenshots", () => {
    expect(parseActionResponse({ actionsCompleted: 1, screenshotBase64: "" }, "u")).toEqual({
      finalUrl: "u",
      actionsCompleted: 1,
      text: "",
      html: ""
    });
    expect(parseActionResponse({ actionsCompleted: 1, screenshotBase64: 42 }, "u")).toEqual({
      finalUrl: "u",
      actionsCompleted: 1,
      text: "",
      html: ""
    });
  });
  it("rejects bodies without a valid actionsCompleted", () => {
    expect(parseActionResponse(null, "u")).toBeNull();
    expect(parseActionResponse("nope", "u")).toBeNull();
    expect(parseActionResponse({}, "u")).toBeNull();
    expect(parseActionResponse({ actionsCompleted: "3" }, "u")).toBeNull();
    expect(parseActionResponse({ actionsCompleted: -1 }, "u")).toBeNull();
    expect(parseActionResponse({ actionsCompleted: Number.NaN }, "u")).toBeNull();
  });

  it("parses a forEach loop summary", () => {
    expect(
      parseActionResponse(
        {
          finalUrl: "https://portal/leads",
          actionsCompleted: 12,
          forEach: { items: 3, succeeded: 2, failed: 1, errors: ["lead-3: select_option \"No\": timeout"] }
        },
        "u"
      )
    ).toEqual({
      finalUrl: "https://portal/leads",
      actionsCompleted: 12,
      text: "",
      html: "",
      forEach: { items: 3, succeeded: 2, failed: 1, remaining: 0, errors: ['lead-3: select_option "No": timeout'] }
    });
  });

  it("carries the list-page debug capture on a forEach response, and omits it when absent", () => {
    // The render service captures the list page BEFORE performForEach
    // navigates away, and returns it only when the loop found nothing or
    // any item failed, so the worker can persist the exact list it saw.
    expect(
      parseActionResponse(
        {
          finalUrl: "https://portal/leads",
          actionsCompleted: 0,
          html: "<html>list</html>",
          screenshotBeforeBase64: "list-shot",
          pageSourceBefore: "<html>list</html>",
          forEach: { items: 0, succeeded: 0, failed: 0, errors: ["bad selector"] }
        },
        "u"
      )
    ).toEqual({
      finalUrl: "https://portal/leads",
      actionsCompleted: 0,
      text: "",
      html: "<html>list</html>",
      screenshotBeforeBase64: "list-shot",
      pageSourceBefore: "<html>list</html>",
      forEach: { items: 0, succeeded: 0, failed: 0, remaining: 0, errors: ["bad selector"] }
    });
    expect(
      parseActionResponse(
        {
          finalUrl: "https://portal/leads",
          actionsCompleted: 4,
          screenshotBeforeBase64: "",
          pageSourceBefore: 42,
          forEach: { items: 2, succeeded: 2, failed: 0 }
        },
        "u"
      )
    ).toEqual({
      finalUrl: "https://portal/leads",
      actionsCompleted: 4,
      text: "",
      html: "",
      forEach: { items: 2, succeeded: 2, failed: 0, remaining: 0, errors: [] }
    });
  });

  it("ignores a malformed forEach summary", () => {
    expect(
      parseActionResponse({ actionsCompleted: 1, forEach: { items: "x" } }, "u")
    ).toEqual({ finalUrl: "u", actionsCompleted: 1, text: "", html: "" });
  });

  it("defaults forEach errors to [] when absent or non-array", () => {
    expect(
      parseActionResponse({ actionsCompleted: 4, forEach: { items: 2, succeeded: 2, failed: 0 } }, "u")
    ).toEqual({
      finalUrl: "u",
      actionsCompleted: 4,
      text: "",
      html: "",
      forEach: { items: 2, succeeded: 2, failed: 0, remaining: 0, errors: [] }
    });
    expect(
      parseActionResponse(
        { actionsCompleted: 4, forEach: { items: 2, succeeded: 2, failed: 0, errors: "nope" } },
        "u"
      )
    ).toEqual({
      finalUrl: "u",
      actionsCompleted: 4,
      text: "",
      html: "",
      forEach: { items: 2, succeeded: 2, failed: 0, remaining: 0, errors: [] }
    });
  });

  it("passes skipped and processed identity hashes through, dropping malformed ones", () => {
    expect(
      parseActionResponse(
        {
          actionsCompleted: 4,
          forEach: {
            items: 2,
            succeeded: 2,
            failed: 0,
            errors: [],
            skipped: 6,
            processedIdentities: ["A".repeat(32), "not-a-hash", 42, "b".repeat(32)]
          }
        },
        "u"
      )?.forEach
    ).toEqual({
      items: 2,
      succeeded: 2,
      failed: 0,
      remaining: 0,
      errors: [],
      skipped: 6,
      processedIdentities: ["a".repeat(32), "b".repeat(32)]
    });
  });

  it("filters non-string entries out of forEach errors", () => {
    expect(
      parseActionResponse(
        {
          actionsCompleted: 4,
          forEach: { items: 2, succeeded: 1, failed: 1, errors: ["real error", 42, null, "second"] }
        },
        "u"
      )
    ).toEqual({
      finalUrl: "u",
      actionsCompleted: 4,
      text: "",
      html: "",
      forEach: { items: 2, succeeded: 1, failed: 1, remaining: 0, errors: ["real error", "second"] }
    });
  });

  it("passes list-wait notes and the structured outcome through", () => {
    expect(
      parseActionResponse(
        {
          actionsCompleted: 4,
          forEach: {
            items: 0,
            succeeded: 0,
            failed: 0,
            errors: [],
            notes: ['forEachLink "a.card": no rows appeared within 15000ms, list confirmed empty'],
            listWait: { appeared: false, rows: 0, stable: true, timedOut: false, waitedMs: 15000, empty: true }
          }
        },
        "u"
      )?.forEach
    ).toEqual({
      items: 0,
      succeeded: 0,
      failed: 0,
      remaining: 0,
      errors: [],
      notes: ['forEachLink "a.card": no rows appeared within 15000ms, list confirmed empty'],
      listWait: { appeared: false, rows: 0, stable: true, timedOut: false, waitedMs: 15000, empty: true }
    });
  });

  it("parses a listWait without the empty flag and leaves it absent", () => {
    expect(
      parseActionResponse(
        {
          actionsCompleted: 4,
          forEach: {
            items: 25,
            succeeded: 25,
            failed: 0,
            errors: [],
            listWait: { appeared: true, rows: 25, stable: true, timedOut: false, waitedMs: 2340 }
          }
        },
        "u"
      )?.forEach
    ).toEqual({
      items: 25,
      succeeded: 25,
      failed: 0,
      remaining: 0,
      errors: [],
      listWait: { appeared: true, rows: 25, stable: true, timedOut: false, waitedMs: 2340 }
    });
  });

  it("drops a malformed listWait instead of passing it through", () => {
    expect(
      parseActionResponse(
        {
          actionsCompleted: 4,
          forEach: { items: 2, succeeded: 2, failed: 0, errors: [], listWait: { appeared: "yes", rows: 2 } }
        },
        "u"
      )?.forEach
    ).toEqual({ items: 2, succeeded: 2, failed: 0, remaining: 0, errors: [] });
  });
});

/**
 * The chained-sweep contract: one capped render pass at a time, the worker
 * deferring between passes until the portal's "Needs Action" list is drained.
 *
 * The scenario these pin is Amy Laidlaw's weekly Clever sweep, 2026-08-19: 41
 * active deals stated, 30 rendered in the list, a 6-item cap, and an owner
 * alert claiming "about 35 still need you" derived from arithmetic instead of
 * from what the sweep did (2 updated, 4 card failures). Chaining replaces the
 * arithmetic: passes repeat until nothing is owed, and the flow reads the
 * measured `<id>_updated`/`<id>_left` vars.
 */
describe("parseForEach remaining", () => {
  it("parses the remaining count the capped pass reports", () => {
    expect(
      parseActionResponse(
        {
          actionsCompleted: 12,
          forEach: { items: 30, succeeded: 2, failed: 28, remaining: 24, errors: [] }
        },
        "u"
      )?.forEach
    ).toEqual({ items: 30, succeeded: 2, failed: 28, remaining: 24, errors: [] });
  });

  it("defaults remaining to 0 on an older render service that omits it", () => {
    expect(
      parseActionResponse(
        { actionsCompleted: 4, forEach: { items: 2, succeeded: 2, failed: 0 } },
        "u"
      )?.forEach?.remaining
    ).toBe(0);
  });

  it("clamps remaining to failed, since the service counts the capped tail inside failed", () => {
    expect(
      parseActionResponse(
        {
          actionsCompleted: 4,
          forEach: { items: 5, succeeded: 4, failed: 1, remaining: 9, errors: [] }
        },
        "u"
      )?.forEach?.remaining
    ).toBe(1);
  });

  it("parses unstamped and clamps it to failed, since unstamped rows count inside failed", () => {
    expect(
      parseActionResponse(
        {
          actionsCompleted: 4,
          forEach: { items: 5, succeeded: 3, failed: 2, remaining: 0, unstamped: 2, errors: [] }
        },
        "u"
      )?.forEach?.unstamped
    ).toBe(2);
    expect(
      parseActionResponse(
        {
          actionsCompleted: 4,
          forEach: { items: 5, succeeded: 4, failed: 1, remaining: 0, unstamped: 9, errors: [] }
        },
        "u"
      )?.forEach?.unstamped
    ).toBe(1);
    // Absent on an older render service: no unstamped retry chaining.
    expect(
      parseActionResponse(
        { actionsCompleted: 4, forEach: { items: 2, succeeded: 2, failed: 0 } },
        "u"
      )?.forEach?.unstamped
    ).toBeUndefined();
  });

  it("treats a negative or non-numeric remaining as absent", () => {
    for (const bad of [-3, "24", null]) {
      expect(
        parseActionResponse(
          {
            actionsCompleted: 4,
            forEach: { items: 5, succeeded: 4, failed: 1, remaining: bad, errors: [] }
          },
          "u"
        )?.forEach?.remaining
      ).toBe(0);
    }
  });
});

describe("decideForEach", () => {
  const fe = (over: Partial<ForEachSummary>): ForEachSummary => ({
    items: 0,
    succeeded: 0,
    failed: 0,
    remaining: 0,
    errors: [],
    ...over
  });

  it("fails loudly when link collection itself broke", () => {
    expect(decideForEach(fe({ errors: ["bad selector"] }), null, 20)).toEqual({
      kind: "fail_collect",
      error: "bad selector"
    });
  });

  it("collection failure on a continuation pass still reports fail (the wrapper converts it)", () => {
    expect(
      decideForEach(fe({ errors: ["session expired"] }), { passes: 2, updated: 9, lastLeft: 18 }, 20)
    ).toEqual({ kind: "fail_collect", error: "session expired" });
  });

  it("an empty list is a clean finish, not an error", () => {
    expect(decideForEach(fe({}), null, 20)).toEqual({
      kind: "done",
      passes: 1,
      updated: 0,
      left: 0,
      terminal: "list_drained"
    });
  });

  it("an empty list after a pass that owed nothing more is a clean finish", () => {
    expect(decideForEach(fe({}), { passes: 6, updated: 36, lastLeft: 0 }, 20)).toEqual({
      kind: "done",
      passes: 7,
      updated: 36,
      left: 0,
      terminal: "list_drained"
    });
  });

  it("an empty list CONTRADICTING work still owed is a lost list, not a finish", () => {
    // Observed live 2026-08-19 on Amy's Clever portal: the magic link is
    // single-use, and navigating it again renders "Magic link has expired",
    // a page with no rows and no error. On the numbers alone that is
    // identical to "all done", so without this the sweep would close a
    // half-finished backlog as clean and the owner alert would stay silent.
    expect(decideForEach(fe({}), { passes: 1, updated: 6, lastLeft: 24 }, 20)).toEqual({
      kind: "done",
      passes: 2,
      updated: 6,
      left: 24,
      terminal: "lost_list"
    });
  });

  it("an empty list with only a wait note in notes is a clean finish (Bugbot discussion_r4649856064)", () => {
    // Round-2 rework: the list-wait diagnostic moved out of `errors` into
    // `notes`, so a genuinely empty sweep no longer fails as fail_collect.
    expect(
      decideForEach(
        fe({
          notes: ['forEachLink "a.card": no rows appeared within 15000ms, list confirmed empty'],
          listWait: { appeared: false, rows: 0, stable: true, timedOut: false, waitedMs: 15000, empty: true }
        }),
        null,
        20
      )
    ).toEqual({
      kind: "done",
      passes: 1,
      updated: 0,
      left: 0,
      terminal: "list_drained"
    });
  });

  it("a stable list whose name filter matches 0 rows is a clean finish", () => {
    // The list hydrated fine (25 rows, count stable) but the name filter
    // matched none of them: items 0, no errors, only the wait note. That is
    // a drained list, not a collection failure.
    expect(
      decideForEach(
        fe({
          listWait: { appeared: true, rows: 25, stable: true, timedOut: false, waitedMs: 2340 },
          notes: ['forEachLink "a.card": waited 2340ms, 25 row(s), count stable']
        }),
        null,
        20
      )
    ).toEqual({
      kind: "done",
      passes: 1,
      updated: 0,
      left: 0,
      terminal: "list_drained"
    });
  });

  it("a partial-count timeout sweeps the rows it saw and finishes drained, with no error deciding it", () => {
    // The list was still growing at the deadline, so the snapshot is
    // partial (12 seen of more), but the 12 it saw all updated. The timeout
    // note rides in `notes` and the structured outcome in `listWait`;
    // neither turns this into fail_collect.
    expect(
      decideForEach(
        fe({
          items: 12,
          succeeded: 12,
          failed: 0,
          remaining: 0,
          listWait: { appeared: true, rows: 12, stable: false, timedOut: true, waitedMs: 15000 },
          notes: ["forEachLink \"a.card\": list wait timed out after 15000ms with 12 row(s) seen"]
        }),
        null,
        20
      )
    ).toEqual({
      kind: "done",
      passes: 1,
      updated: 12,
      left: 0,
      terminal: "list_drained"
    });
  });

  it("a first pass where every attempted item failed stays a loud, run-failing error", () => {
    expect(
      decideForEach(
        fe({ items: 30, failed: 28, remaining: 24, errors: ["Provide Update: no matching control"] }),
        null,
        20
      )
    ).toEqual({
      kind: "fail_first_pass",
      attempted: 6,
      error: "Provide Update: no matching control"
    });
  });

  it("an all-failed first pass with no error detail still fails, with an empty reason", () => {
    expect(decideForEach(fe({ items: 4, failed: 4 }), null, 20)).toEqual({
      kind: "fail_first_pass",
      attempted: 4,
      error: ""
    });
  });

  it("does not fail the first pass when every failure is retryable unstamped", () => {
    // Bugbot on #2577: fail_first_pass fired before retryUnstamped was
    // evaluated, so a first pass whose attempted labels were all
    // ambiguous aborted the sweep and never attempted rows beyond the
    // cap. Unstamped rows get their one bounded re-stamp retry instead;
    // the flag in progress is what bounds it.
    expect(
      decideForEach(
        fe({
          items: 10,
          succeeded: 0,
          failed: 6,
          remaining: 4,
          unstamped: 6,
          errors: ["ambiguous label"]
        }),
        null,
        20
      )
    ).toEqual({
      kind: "continue",
      progress: { passes: 1, updated: 0, lastLeft: 10, unstampedRetry: true }
    });
  });

  it("fails loudly when the bounded unstamped retry also applies nothing", () => {
    // Deferring the first-pass failure for one re-stamp pass must not
    // soften it into a quiet drained/no_progress finish: with zero
    // updated across the whole sweep the run is still retry-safe, so
    // the loud failure is preserved on the retry pass, whether rows
    // remain beyond the cap or all of them fit under it, and whether
    // the retry failures are unstamped again or plain failures.
    const prior = { passes: 1, updated: 0, lastLeft: 10, unstampedRetry: true };
    expect(
      decideForEach(
        fe({
          items: 10,
          succeeded: 0,
          failed: 6,
          remaining: 4,
          unstamped: 6,
          errors: ["ambiguous label"]
        }),
        prior,
        20
      )
    ).toEqual({ kind: "fail_first_pass", attempted: 6, error: "ambiguous label" });
    expect(
      decideForEach(
        fe({ items: 4, succeeded: 0, failed: 4, remaining: 0, unstamped: 4, errors: ["ambiguous"] }),
        { passes: 1, updated: 0, lastLeft: 4, unstampedRetry: true },
        20
      )
    ).toEqual({ kind: "fail_first_pass", attempted: 4, error: "ambiguous" });
    expect(
      decideForEach(
        fe({ items: 4, succeeded: 0, failed: 4, errors: ["Provide Update: no matching control"] }),
        { passes: 1, updated: 0, lastLeft: 4, unstampedRetry: true },
        20
      )
    ).toEqual({
      kind: "fail_first_pass",
      attempted: 4,
      error: "Provide Update: no matching control"
    });
  });

  it("continues when the cap truncated the list and the pass made progress", () => {
    expect(decideForEach(fe({ items: 30, succeeded: 6, failed: 24, remaining: 24 }), null, 20)).toEqual({
      kind: "continue",
      progress: { passes: 1, updated: 6, lastLeft: 24 }
    });
  });

  it("carries the pass's real failures inside lastLeft, not just the capped tail", () => {
    // Bugbot caught the first cut of this storing fe.remaining: a mid-sweep
    // permanent failure then published a left count that dropped the cards
    // that failed on the last completed pass, the exact undercount the
    // measured alert exists to stop. 30 listed, 4 updated, 2 real failures,
    // 24 beyond the cap: still listed is 26, not 24.
    expect(
      decideForEach(fe({ items: 30, succeeded: 4, failed: 26, remaining: 24 }), null, 20)
    ).toEqual({
      kind: "continue",
      progress: { passes: 1, updated: 4, lastLeft: 26 }
    });
  });

  it("accumulates the updated total across passes", () => {
    expect(
      decideForEach(
        fe({ items: 24, succeeded: 6, failed: 18, remaining: 18 }),
        { passes: 1, updated: 6, lastLeft: 24 },
        20
      )
    ).toEqual({
      kind: "continue",
      progress: { passes: 2, updated: 12, lastLeft: 18 }
    });
  });

  it("finishes when the final slice fits, counting real failures as left", () => {
    expect(
      decideForEach(
        fe({ items: 5, succeeded: 4, failed: 1, errors: ["Submit Update: timeout"] }),
        { passes: 6, updated: 36, lastLeft: 5 },
        20
      )
    ).toEqual({
      kind: "done",
      passes: 7,
      updated: 40,
      left: 1,
      terminal: "list_drained"
    });
  });

  it("retries unstamped rows on a fresh pass instead of draining with remaining 0", () => {
    // Bugbot on #2577: saving row 1 re-rendered the list and dropped the
    // identity stamps, later owed rows failed unstamped, and because all
    // owed rows fit under the cap (remaining 0) the sweep closed as
    // list_drained and abandoned them. Unstamped rows are retryable: the
    // next pass re-snapshots and re-stamps.
    expect(
      decideForEach(
        fe({ items: 4, succeeded: 1, failed: 3, remaining: 0, unstamped: 3 }),
        { passes: 1, updated: 6, lastLeft: 4 },
        20
      )
    ).toEqual({
      kind: "continue",
      progress: { passes: 2, updated: 7, lastLeft: 3 }
    });
    // Same on the first pass, as long as it made progress.
    expect(
      decideForEach(fe({ items: 4, succeeded: 1, failed: 3, remaining: 0, unstamped: 3 }), null, 20)
    ).toEqual({
      kind: "continue",
      progress: { passes: 1, updated: 1, lastLeft: 3 }
    });
  });

  it("gives a zero-progress unstamped pass one retry, then stops", () => {
    // Every owed row unstamped on a continuation pass: one fresh pass to
    // re-stamp, flagged in progress so a portal that strips stamps on
    // every render cannot burn the whole pass cap.
    expect(
      decideForEach(
        fe({ items: 3, succeeded: 0, failed: 3, remaining: 0, unstamped: 3 }),
        { passes: 2, updated: 6, lastLeft: 3 },
        20
      )
    ).toEqual({
      kind: "continue",
      progress: { passes: 3, updated: 6, lastLeft: 3, unstampedRetry: true }
    });
    expect(
      decideForEach(
        fe({ items: 3, succeeded: 0, failed: 3, remaining: 0, unstamped: 3 }),
        { passes: 3, updated: 6, lastLeft: 3, unstampedRetry: true },
        20
      )
    ).toEqual({
      kind: "done",
      passes: 4,
      updated: 6,
      left: 3,
      terminal: "list_drained"
    });
    // Progress on the retry pass clears the flag: a later unstamped batch
    // earns its own retry.
    expect(
      decideForEach(
        fe({ items: 3, succeeded: 2, failed: 1, remaining: 0, unstamped: 1 }),
        { passes: 3, updated: 6, lastLeft: 3, unstampedRetry: true },
        20
      )
    ).toEqual({
      kind: "continue",
      progress: { passes: 4, updated: 8, lastLeft: 1 }
    });
  });

  it("stops when a full continuation pass made no progress (a stuck head would loop forever)", () => {
    expect(
      decideForEach(
        fe({ items: 10, succeeded: 0, failed: 10, remaining: 4 }),
        { passes: 3, updated: 12, lastLeft: 10 },
        20
      )
    ).toEqual({
      kind: "done",
      passes: 4,
      updated: 12,
      left: 10,
      terminal: "no_progress"
    });
  });

  it("stops at the pass cap even while progressing, and says so", () => {
    expect(
      decideForEach(
        fe({ items: 12, succeeded: 6, failed: 6, remaining: 6 }),
        { passes: 19, updated: 114, lastLeft: 12 },
        20
      )
    ).toEqual({
      kind: "done",
      passes: 20,
      updated: 120,
      left: 6,
      terminal: "pass_cap"
    });
  });

  it("carries processed identity hashes into the next pass's skip list", () => {
    // Dec 17, 2026: updated deals stayed on Clever's "This week" tab, so
    // each chained pass re-posted the same head. The hashes are the memory
    // that survives the defer; they accumulate and dedupe across passes.
    const h = (c: string) => c.repeat(32);
    expect(
      decideForEach(
        fe({
          items: 10,
          succeeded: 6,
          failed: 4,
          remaining: 4,
          processedIdentities: [h("a"), h("b")]
        }),
        { passes: 1, updated: 6, lastLeft: 10, processed: [h("a"), h("c")] },
        20
      )
    ).toEqual({
      kind: "continue",
      progress: { passes: 2, updated: 12, lastLeft: 4, processed: [h("a"), h("c"), h("b")] }
    });
  });

  it("a pass that only skipped already-processed rows is drained, not a lost list", () => {
    // Everything still listed was done earlier in this run: items is 0 owed
    // but the list was seen (skipped > 0), which must not read as the
    // expired-magic-link contradiction even though work was owed before.
    // The wait stabilized without timing out, so the snapshot is trusted to
    // have seen the whole list: the owed rows are genuinely gone.
    expect(
      decideForEach(
        fe({
          items: 0,
          succeeded: 0,
          skipped: 10,
          listWait: { appeared: true, rows: 10, stable: true, timedOut: false, waitedMs: 900 }
        }),
        { passes: 2, updated: 10, lastLeft: 4, processed: ["a".repeat(32)] },
        20
      )
    ).toEqual({
      kind: "done",
      passes: 3,
      updated: 10,
      left: 0,
      terminal: "list_drained"
    });
  });

  it("a skip-only pass on an unproven snapshot preserves owed work as partial_list", () => {
    // Bugbot on #2577: items 0 with skipped > 0 on a partial, virtualized,
    // paginated, or timed-out snapshot can mean owed rows sit outside the
    // DOM. Closing that as list_drained with left 0 silently drops them.
    const prior = { passes: 2, updated: 10, lastLeft: 4, processed: ["a".repeat(32)] };
    const partial = {
      kind: "done",
      passes: 3,
      updated: 10,
      left: 4,
      terminal: "partial_list"
    };
    // Wait timed out while the list was still growing.
    expect(
      decideForEach(
        fe({
          items: 0,
          succeeded: 0,
          skipped: 6,
          listWait: { appeared: true, rows: 6, stable: true, timedOut: true, waitedMs: 15000 }
        }),
        prior,
        20
      )
    ).toEqual(partial);
    // Wait never stabilized.
    expect(
      decideForEach(
        fe({
          items: 0,
          succeeded: 0,
          skipped: 6,
          listWait: { appeared: true, rows: 6, stable: false, timedOut: false, waitedMs: 15000 }
        }),
        prior,
        20
      )
    ).toEqual(partial);
    // Older render service: no wait outcome reported at all.
    expect(decideForEach(fe({ items: 0, succeeded: 0, skipped: 6 }), prior, 20)).toEqual(
      partial
    );
  });

  it("a skip-only pass with nothing owed before is drained even on an unproven snapshot", () => {
    expect(decideForEach(fe({ items: 0, succeeded: 0, skipped: 6 }), null, 20)).toEqual({
      kind: "done",
      passes: 1,
      updated: 0,
      left: 0,
      terminal: "list_drained"
    });
    expect(
      decideForEach(
        fe({ items: 0, succeeded: 0, skipped: 6 }),
        { passes: 2, updated: 10, lastLeft: 0, processed: ["a".repeat(32)] },
        20
      )
    ).toEqual({
      kind: "done",
      passes: 3,
      updated: 10,
      left: 0,
      terminal: "list_drained"
    });
  });

  it("does not chain against an older render service that never reports remaining", () => {
    // failed includes what the old service capped, but remaining is 0, so the
    // decision is a single-pass finish with the miss counted in left.
    expect(decideForEach(fe({ items: 30, succeeded: 2, failed: 28 }), null, 20)).toEqual({
      kind: "done",
      passes: 1,
      updated: 2,
      left: 28,
      terminal: "list_drained"
    });
  });
});

describe("forEach progress var", () => {
  it("round-trips through the context var encoding", () => {
    const p = { passes: 3, updated: 17, lastLeft: 9 };
    expect(parseForEachProgress(encodeForEachProgress(p))).toEqual(p);
  });

  it("round-trips processed identity hashes and drops malformed entries", () => {
    const p = {
      passes: 2,
      updated: 12,
      lastLeft: 4,
      processed: ["a".repeat(32), "B".repeat(32)]
    };
    expect(parseForEachProgress(encodeForEachProgress(p))).toEqual({
      ...p,
      processed: ["a".repeat(32), "b".repeat(32)]
    });
    expect(
      parseForEachProgress(
        JSON.stringify({
          passes: 1,
          updated: 6,
          lastLeft: 4,
          processed: ["not-a-hash", 42, "c".repeat(32)]
        })
      )
    ).toEqual({ passes: 1, updated: 6, lastLeft: 4, processed: ["c".repeat(32)] });
    // Progress written before the field existed still decodes.
    expect(parseForEachProgress('{"passes":1,"updated":6,"lastLeft":4}')).toEqual({
      passes: 1,
      updated: 6,
      lastLeft: 4
    });
  });

  it("round-trips the unstamped-retry flag and drops non-boolean values", () => {
    const p = { passes: 3, updated: 6, lastLeft: 3, unstampedRetry: true };
    expect(parseForEachProgress(encodeForEachProgress(p))).toEqual(p);
    expect(
      parseForEachProgress(
        JSON.stringify({ passes: 3, updated: 6, lastLeft: 3, unstampedRetry: "yes" })
      )
    ).toEqual({ passes: 3, updated: 6, lastLeft: 3 });
  });

  it("names the var by step id, __-prefixed like other engine bookkeeping", () => {
    expect(forEachProgressVar("update_each")).toBe("__foreach_update_each");
  });

  it("rejects absent, malformed, or truncated state instead of throwing", () => {
    expect(parseForEachProgress(undefined)).toBeNull();
    expect(parseForEachProgress("")).toBeNull();
    expect(parseForEachProgress("not json")).toBeNull();
    expect(parseForEachProgress("null")).toBeNull();
    expect(parseForEachProgress('"str"')).toBeNull();
    expect(parseForEachProgress('{"passes":1,"updated":2}')).toBeNull();
    expect(parseForEachProgress('{"passes":-1,"updated":2,"lastLeft":0}')).toBeNull();
    expect(parseForEachProgress('{"passes":"1","updated":2,"lastLeft":0}')).toBeNull();
    expect(parseForEachProgress(7 as unknown as string)).toBeNull();
  });
});

describe("forEach outcome vars", () => {
  it("derives both names from the step id, the same names the authoring layer registers", () => {
    expect(forEachOutcomeVars("update_each")).toEqual(["update_each_updated", "update_each_left"]);
  });

  it("publishes the measured totals under those names", () => {
    expect(forEachResultVars("update_each", { updated: 39, left: 2 })).toEqual({
      update_each_updated: "39",
      update_each_left: "2"
    });
  });
});

/**
 * The forEachLink continue branch is the one pass outcome that parks the run
 * instead of finishing it, so it is the one whose evidence matters most for
 * the next pass: the list page the loop just saw, and the URL the render
 * service ended on. The fail and done branches already return
 * `{ finalUrl, ...listDebug }`; the continue branch must carry the same
 * evidence in its defer result and in the ai_flow_foreach_pass log payload,
 * and executeRun must persist the defer result on the pending step row, or
 * the evidence exists only in the returned object and never reaches the
 * dashboard investigate view.
 */
describe("the forEachLink continue branch carries the list-page evidence", () => {
  const worker = readFileSync(
    new URL("../supabase/functions/ai-flow-worker/index.ts", import.meta.url),
    "utf8"
  );
  const fnStart = worker.indexOf("async function browseActionStepAttempt(");
  const fnBody = worker.slice(fnStart, worker.indexOf("\nasync function ", fnStart + 10));
  const contStart = fnBody.indexOf('case "continue":');
  const branch = fnBody.slice(contStart, fnBody.indexOf('case "done":', contStart));
  const retAt = branch.indexOf("return {");
  const logPart = branch.slice(0, retAt);
  const returnPart = branch.slice(retAt);

  it("logs finalUrl and the list-page debug paths on the continuation log", () => {
    expect(contStart).toBeGreaterThan(-1);
    expect(logPart).toContain('event: "ai_flow_foreach_pass"');
    expect(logPart).toContain("finalUrl: parsed.finalUrl");
    expect(logPart).toContain("...listDebug");
  });

  it("returns finalUrl and the list-page debug paths in the defer result", () => {
    expect(returnPart).toContain('kind: "defer"');
    expect(returnPart).toContain("result: { finalUrl: parsed.finalUrl, ...listDebug }");
  });

  it("persists the defer result on the pending step row", () => {
    const deferAt = worker.indexOf('if (outcome.kind === "defer") {');
    expect(deferAt).toBeGreaterThan(-1);
    const handler = worker.slice(
      deferAt,
      worker.indexOf("await telemetryRecord(supabase, deferEvent", deferAt)
    );
    expect(handler).toContain("...(outcome.result ?? {})");
  });
});

/**
 * Nov 30 2026 ReferralExchange regression: browse_extract saved the
 * assigned agent's name ("Amy Laidlaw") as the lead's name, because the
 * self-name guard only ran on extract_text. browse_extract must run the
 * same guard (with the page-anchored hint), and a retry that still returns
 * our own name must leave the name empty with an owner alert at upsert
 * time, never save it.
 */
describe("browse_extract runs the self-name guard (ReferralExchange)", () => {
  const worker = readFileSync(
    new URL("../supabase/functions/ai-flow-worker/index.ts", import.meta.url),
    "utf8"
  );
  const fnStart = worker.indexOf("async function browseStep(");
  const fnBody = worker.slice(fnStart, worker.indexOf("\nasync function ", fnStart + 10));

  it("re-checks suspect names over the page text after extraction", () => {
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnBody).toContain("retryBrowseSelfNameSuspects(");
    expect(fnBody).toContain("extractFieldsOrRecover(supabase, run, scope, action.fields, pageText)");
    // The retry runs AFTER the first extraction and BEFORE the raw map is
    // built from it, so a corrected name (not the agent's) is what lands.
    const extractAt = fnBody.indexOf("extractFieldsOrRecover(supabase, run, scope, action.fields, pageText)");
    const retryAt = fnBody.indexOf("retryBrowseSelfNameSuspects(");
    const rawAt = fnBody.indexOf("const raw: Record<string, string> = {};");
    expect(retryAt).toBeGreaterThan(extractAt);
    expect(rawAt).toBeGreaterThan(retryAt);
  });

  it("the block also clears a prior self-name value, so a fillOnlyEmpty merge cannot resurrect it", () => {
    // Dec 4 2026 Bugbot thread 65_C: the retry clears the blocked name and
    // records __self_name_blocked, but mergeExtractedValue then kept a
    // previous value (including the agent's own name) on a fillOnlyEmpty
    // browse, even though the run note said the field was left empty.
    const retryStart = worker.indexOf("async function retryBrowseSelfNameSuspects(");
    expect(retryStart).toBeGreaterThan(-1);
    const retryBody = worker.slice(retryStart, worker.indexOf("\n/**", retryStart + 10));
    expect(retryBody).toContain("clearBlockedPriorSelfNames(");
    // The clearing runs inside the retry, which runs before the raw map is
    // built, so the merge reads an empty previous value for the field.
    expect(fnBody).toContain("retryBrowseSelfNameSuspects(");
  });

  it("alerts the owner at upsert time when a name was blocked, not saved", () => {
    const dispatchAt = worker.indexOf('case "upsert_customer":');
    expect(dispatchAt).toBeGreaterThan(-1);
    const dispatch = worker.slice(dispatchAt, worker.indexOf('case "update_contact":', dispatchAt));
    expect(dispatch).toContain("selfNameBlockAlertState(supabase, run, scope, step.nameVar)");
    expect(dispatch).toContain("aiflow-selfname:");
    // The alert reflects the field's real final state: it fires when the
    // block left the name blank, and also when the name on file is still
    // our own name (a prior self name the merge kept, or a later step that
    // re-introduced it). A later step that backfilled a real name stays
    // silent.
    expect(dispatch).toContain("the name on file for them matched your own name");
    expect(dispatch).toContain("step.nameVar");
  });
});
