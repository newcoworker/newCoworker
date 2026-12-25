import { readFileSync } from "node:fs";
import { describe, it, expect, vi } from "vitest";
import {
  captureWithin,
  capturePageJpeg,
  debugPageHtml,
  boundDebugCapture,
  DEBUG_CAPTURE_TIMEOUT_MS,
  performForEach,
  checkActions,
  failedActionResult,
  performActions,
  referralDetailUrl,
  referralIdFromRequest,
  runAction,
  waitForWhilePresentCue,
  samePortalApiHost,
  clipFailedApiBody,
  withFailedApiBody,
  flushDiagnosticBodies,
  API_FAILURE_BODY_MAX,
  condenseError,
  parseActions,
  isCssSelectorTarget,
  clickAttemptTargets,
  dismissBlockingOverlays,
  CLOSE_NAME_RE,
  AGREE_NAME_RE,
  CLOSE_ATTR_RE,
  CLOSE_ICON_RE,
  MAX_FOREACH_ITEMS,
  capForEachList,
  assignForEachIdentities,
  hashForEachIdentity,
  normalizeForEachHref,
  normalizeForEachRowText,
  waitForForEachLinks,
  FOREACH_LINK_APPEAR_MS,
  waitForForEachListSettled,
  formatForEachWaitNote,
  FOREACH_LINK_STEADY_MS,
  FOREACH_LINK_STEADY_POLL_MS,
  FOREACH_LIST_WAIT_SLACK_MS,
  FOREACH_LIST_WAIT_REDEPLOY_NOTE,
  optionalTargetPresent,
  CLICK_TEXT_APPEAR_MS,
  isHomeLightContactBrowse,
  teamAlreadyClaimedOnPage,
  pageShowsSellerContact,
  contactFactsFromPage,
  parseVCard,
  vcardFromDataHref,
  isVCardResource,
  contactCardBlock,
  CONTACT_CARD_DOWNLOAD_MS
} from "../vps/aiflow-render/actions.mjs";
import { SWEEP_CAPACITY } from "../scripts/oneshot/amy-clever-weekly-update-sweep-definition";

const actionsSource = readFileSync(
  new URL("../vps/aiflow-render/actions.mjs", import.meta.url),
  "utf8"
);

/**
 * ACTION-mode engine tests for the per-tenant render sidecar.
 *
 * The engine used to live inside `vps/aiflow-render/server.mjs`, which calls
 * `app.listen` at import time and exports nothing, so none of it could be
 * tested. It now lives in `actions.mjs` and takes a Playwright `page` as a
 * parameter, which is all these tests need: a stub page whose locators return
 * scripted answers for `count` / `waitFor` / `isEnabled` / `click`.
 *
 * What is being pinned here is one production incident. On 2026-08-04 Amy
 * Laidlaw's "Clever Lead - Accept" flow walked the portal's accept wizard to
 * completion, the referral WAS accepted, and then the run was dead-lettered
 * anyway: the finished wizard left its primary button visible but disabled, the
 * loop's presence probe asked only "visible?", and the click it guarded demands
 * full actionability, so `locator.click` burned its 10s timeout and threw. The
 * step was permanent-failed and 19 downstream steps (the QT email, the offer to
 * the teammate, the bad-phone retry ladder) never ran.
 */

type LocatorScript = {
  /** How many elements the locator resolves to. */
  count?: number;
  /**
   * Counts answered one per `.count()` call, last value repeating. Models a
   * control that is not in the DOM yet and mounts a moment later.
   */
  counts?: number[];
  /** Reject `waitFor({state:"visible"})`, i.e. hidden or detached. */
  invisible?: boolean;
  /** `isEnabled()` answers. Consumed one per probe; the last value repeats. */
  enabled?: boolean[];
  /** `click()` rejections. Consumed one per click; undefined means it resolves. */
  clickErrors?: (Error | undefined)[];
};

function timeoutError(): Error {
  // Shaped like the real thing, tail included, so condenseError is exercised on
  // a realistic string rather than a synthetic one.
  return new Error(
    "locator.click: Timeout 10000ms exceeded.\nCall log:\n" +
      "  - waiting for getByRole('button', { name: 'Next', exact: true })\n" +
      '    - locator resolved to <button type="button" data-testid="Button-primary">Next</button>\n' +
      "  - element is not enabled\n  - retrying click action"
  );
}

/** Records what the engine actually did, so assertions can check clicks. */
type StubRun = { clicks: number; probes: number; waits: number };

function makeStubPage(script: LocatorScript): { page: unknown; run: StubRun } {
  const run: StubRun = { clicks: 0, probes: 0, waits: 0 };
  const enabled = [...(script.enabled ?? [true])];
  const clickErrors = [...(script.clickErrors ?? [])];
  const counts = [...(script.counts ?? [])];

  const locator = {
    first: () => locator,
    or: () => locator,
    and: () => locator,
    count: async () => {
      if (counts.length > 0) return counts.length > 1 ? counts.shift()! : counts[0]!;
      return script.count ?? 1;
    },
    waitFor: async () => {
      run.probes++;
      if (script.invisible) throw new Error("waiting for locator to be visible");
    },
    isEnabled: async () => (enabled.length > 1 ? enabled.shift()! : (enabled[0] ?? true)),
    click: async () => {
      const err = clickErrors.length > 0 ? clickErrors.shift() : undefined;
      if (err) throw err;
      run.clicks++;
    },
    fill: async () => {}
  };

  const page = {
    getByRole: () => locator,
    getByText: () => locator,
    getByPlaceholder: () => locator,
    locator: () => locator,
    waitForLoadState: async () => {},
    waitForTimeout: async () => {
      run.waits++;
    },
    evaluate: async () => "",
    url: () => "https://portal.example.com/lead/1"
  };
  return { page, run };
}

const NEXT = { kind: "click_text_while_present", target: "Next", value: "" };

describe("click_text_while_present", () => {
  it("succeeds when a finished wizard leaves its button visible but disabled", async () => {
    // The Aug 4 2026 Clever incident: three pages of the wizard advance, then
    // the accept posts and the primary button goes inert while it unmounts.
    const { page, run } = makeStubPage({ enabled: [true, true, true, false] });

    await expect(runAction(page, NEXT)).resolves.toBeUndefined();
    expect(run.clicks).toBe(3);
  });

  it("still fails loudly when the button is disabled and nothing ever advanced", async () => {
    // Nothing moved, so the page is genuinely stuck rather than finished. This
    // must stay an error or the following browse_extract reads a half-done page.
    const { page, run } = makeStubPage({ enabled: [false] });

    await expect(runAction(page, NEXT)).rejects.toThrow(
      '"Next" is on the page but never became clickable'
    );
    expect(run.clicks).toBe(0);
  });

  it("does not spend a click timeout to discover the button is inert", async () => {
    // The old code reached this state by calling click() and waiting out
    // ACTION_TIMEOUT_MS. The probe now answers it without clicking at all.
    const { page, run } = makeStubPage({ enabled: [false] });

    await expect(runAction(page, NEXT)).rejects.toThrow();
    expect(run.clicks).toBe(0);
  });

  it("treats zero matches as success", async () => {
    // Load-bearing: scripts/oneshot/patch-clever-accept-followup.ts uses a
    // target that matches nothing as a deliberate no-op "just open the page".
    const { page, run } = makeStubPage({ count: 0 });

    await expect(runAction(page, NEXT)).resolves.toBeUndefined();
    expect(run.clicks).toBe(0);
  });

  it("treats a control that never becomes visible as gone", async () => {
    const { page, run } = makeStubPage({ invisible: true });

    await expect(runAction(page, NEXT)).resolves.toBeUndefined();
    expect(run.clicks).toBe(0);
  });

  it("fails when the target is still clickable after the click cap", async () => {
    const { page, run } = makeStubPage({ enabled: [true] });

    await expect(runAction(page, NEXT)).rejects.toThrow("still present after 10 clicks");
    expect(run.clicks).toBe(10);
  });

  it("ends the loop when the click itself rejects after progress", async () => {
    // The control can also go inert between the probe and the click. With a
    // click already landed that is the same "wizard finished" signal.
    const { page, run } = makeStubPage({
      enabled: [true],
      clickErrors: [undefined, undefined, timeoutError()]
    });

    await expect(runAction(page, NEXT)).resolves.toBeUndefined();
    expect(run.clicks).toBe(2);
  });

  it("rethrows when the very first click rejects", async () => {
    const { page, run } = makeStubPage({ enabled: [true], clickErrors: [timeoutError()] });

    await expect(runAction(page, NEXT)).rejects.toThrow("Timeout 10000ms exceeded");
    expect(run.clicks).toBe(0);
  });
});

describe("failed portal API bodies", () => {
  it("keeps a Clever API host and drops Mapbox and a bad URL", () => {
    const page = "https://agents.listwithclever.com/c2c/invitation/1";
    expect(
      samePortalApiHost(page, "https://api.listwithclever.com/deals/invitation/1/accept/")
    ).toBe(page.startsWith("https"));
    expect(samePortalApiHost(page, "https://agents.listwithclever.com/assets/app.js")).toBe(
      page.startsWith("https")
    );
    expect(samePortalApiHost(page, "https://api.mapbox.com/styles/v1/light")).toBe(
      "mapbox".includes("listwithclever")
    );
    expect(samePortalApiHost(page, "javascript:alert(1)")).toBe("javascript".startsWith("https"));
    expect(samePortalApiHost("not a url", "https://api.listwithclever.com/x")).toBe(
      "not".includes("://")
    );
  });

  it("collapses whitespace and cuts the body", () => {
    expect(clipFailedApiBody("  {\"code\": 3}\n")).toBe('{"code": 3}');
    expect(clipFailedApiBody("x".repeat(API_FAILURE_BODY_MAX + 40))).toHaveLength(
      API_FAILURE_BODY_MAX
    );
    expect(clipFailedApiBody(null)).toBe("");
  });

  it("keeps the body when the status line already filled the cap", () => {
    const combined = withFailedApiBody(`HTTP 400 GET ${"a".repeat(400)}`, '{"code":3}', 300);
    expect(combined).toContain("body:");
    expect(combined).toContain('{"code":3}');
    expect(combined.length).toBeLessThanOrEqual(300);
    expect(withFailedApiBody("HTTP 400 GET /accept/", "")).toBe("HTTP 400 GET /accept/");
  });

  it("waits for a body read that is still in flight", async () => {
    let settled = 0;
    const diag = {
      pendingBodies: [
        Promise.resolve().then(() => {
          settled += 1;
        })
      ]
    };
    await flushDiagnosticBodies(diag);
    expect(settled).toBe(1);
    expect(diag.pendingBodies).toEqual([]);
    await flushDiagnosticBodies(null);
    await flushDiagnosticBodies({});
    await flushDiagnosticBodies({ pendingBodies: [] });
  });

  it("abandons a body that never arrives and still records one that starts during the wait", async () => {
    let second = 0;
    const chained = {
      pendingBodies: [
        Promise.resolve().then(() => {
          chained.pendingBodies.push(
            Promise.resolve().then(() => {
              second += 1;
            })
          );
        })
      ]
    };
    await flushDiagnosticBodies(chained, 200);
    expect(second).toBe(1);
    expect(chained.pendingBodies).toEqual([]);

    const hung = { pendingBodies: [new Promise<void>(() => {})] };
    const started = Date.now();
    await flushDiagnosticBodies(hung, 30);
    expect(Date.now() - started).toBeLessThan(400);
    expect(hung.pendingBodies).toEqual([]);
  });
});

describe("waitForWhilePresentCue", () => {
  function cuePage(text: string, count = 0) {
    const locator = {
      first: () => locator,
      or: () => locator,
      and: () => locator,
      count: async () => count,
      waitFor: async () => {
        if (count === 0) throw new Error("absent");
      },
      isEnabled: async () => 1,
      click: async () => {}
    };
    return {
      evaluate: async (_fn: unknown, q: string) => text.toLowerCase().includes(String(q)),
      waitForTimeout: async () => {},
      getByRole: () => locator,
      getByText: () => locator,
      locator: () => locator
    };
  }

  it("skips the click when the contact card is already showing", async () => {
    await expect(
      waitForWhilePresentCue(cuePage("You just accepted a referral"), {
        target: "Continue",
        appearWithinMs: 5000,
        untilText: "You just accepted"
      })
    ).resolves.toBe("satisfied");
  });

  it("runs the loop once the briefing button can be clicked", async () => {
    await expect(
      waitForWhilePresentCue(cuePage("Lead is now reserved", 1), {
        target: "Continue",
        appearWithinMs: 5000,
        untilText: "You just accepted"
      })
    ).resolves.toBe("click");
  });

  it("fails when the claim button is still working after the budget", async () => {
    await expect(
      waitForWhilePresentCue(cuePage("Claiming…"), {
        target: "Continue",
        appearWithinMs: 30,
        untilText: "You just accepted"
      })
    ).rejects.toThrow("claim still in progress");
  });

  it("does not spend a second settle budget when an overlay could be closed", async () => {
    let overlays = 0;
    const locator = {
      first: () => locator,
      or: () => locator,
      and: () => locator,
      count: async () => 0,
      waitFor: async () => {
        throw new Error("absent");
      },
      isEnabled: async () => 0,
      click: async () => {}
    };
    const page = {
      evaluate: async (_fn: unknown, arg: unknown) => {
        if (arg && typeof arg === "object") {
          overlays += 1;
          return "Close";
        }
        return "claiming the lead".includes(String(arg));
      },
      waitForTimeout: async (ms: number) => {
        await new Promise((resolve) => setTimeout(resolve, ms));
      },
      waitForLoadState: async () => {},
      getByRole: () => locator,
      getByText: () => locator,
      locator: () => locator
    };

    const acted = await performActions(page, [
      {
        kind: "click_text_while_present",
        target: "Continue",
        value: "",
        appearWithinMs: 30,
        untilText: "You just accepted"
      }
    ]);

    expect(acted.error).toContain("claim still in progress");
    expect(overlays).toBe(0);
  });

  it("does not wait, and survives a page text read error, when there is no budget", async () => {
    await expect(waitForWhilePresentCue({ evaluate: async () => "" }, { target: "Next" })).resolves.toBe(
      "click"
    );
    await expect(
      waitForWhilePresentCue(cuePage(""), {
        target: "Continue",
        appearWithinMs: 20,
        untilText: "You just accepted"
      })
    ).resolves.toBe("click");
  });

  it("keeps the settle fields on a while-present action and caps the wait", () => {
    const parsed = parseActions([
      {
        kind: "click_text_while_present",
        target: "Continue",
        appearWithinMs: 90000,
        untilText: "  You just accepted  "
      },
      { kind: "click_text", target: "Accept", appearWithinMs: 1000, untilText: "nope" }
    ]);
    expect(parsed?.[0]).toMatchObject({
      appearWithinMs: 60000,
      untilText: "You just accepted"
    });
    expect(parsed?.[1]).not.toHaveProperty("appearWithinMs");
    expect(parsed?.[1]).not.toHaveProperty("untilText");
  });
});

describe("click_text", () => {
  it("fails when nothing on the page matches", async () => {
    const { page } = makeStubPage({ count: 0 });

    // appearTimeoutMs 0 skips the hydration wait a single click_text now does.
    // This assertion is about the outcome when a control genuinely never
    // exists, and paying the real wait to prove it would put five seconds into
    // the unit suite for nothing. The wait itself is covered separately.
    await expect(
      runAction(page, { kind: "click_text", target: "Accept", value: "" }, { appearTimeoutMs: 0 })
    ).rejects.toThrow("no matching control on the page");
  });

  it("clicks a resolved control", async () => {
    const { page, run } = makeStubPage({});

    await runAction(page, { kind: "click_text", target: "Accept", value: "" });
    expect(run.clicks).toBe(1);
  });

  it("records the click only after it lands", async () => {
    const { page } = makeStubPage({});
    const marks: string[] = [];
    await runAction(
      page,
      { kind: "click_text", target: "Accept", value: "" },
      { appearTimeoutMs: 0, onDispatch: () => marks.push("landed") }
    );
    expect(marks).toEqual(["landed"]);

    const missing = makeStubPage({ count: 0 });
    let called = false;
    await expect(
      runAction(
        missing.page,
        { kind: "click_text", target: "Accept", value: "" },
        {
          appearTimeoutMs: 0,
          onDispatch: () => {
            called = true;
          }
        }
      )
    ).rejects.toThrow("no matching control on the page");
    expect(called).toBe(false);

    const acted = await performActions(page, [{ kind: "click_text", target: "Accept", value: "" }]);
    expect(acted.completed).toBe(1);
    expect(acted.captures).toBeUndefined();
    expect(typeof acted.actionStartedAt).toBe("string");
    expect(Number.isNaN(Date.parse(acted.actionStartedAt ?? ""))).toBe(false);
  });

  it("captures a before and after frame for every action without the typed value", async () => {
    const { page } = makeStubPage({});
    const shots: string[] = [];
    const acted = await performActions(
      page,
      [
        { kind: "fill_selector", target: "input[name=email]", value: "secret-token-value" },
        { kind: "click_text", target: "Save", value: "" }
      ],
      {
        capture: async () => {
          shots.push("frame");
          return { screenshotBase64: "abc", pageSource: "<p>page</p>" };
        }
      }
    );
    expect(acted.completed).toBe(2);
    expect(shots).toHaveLength(4);
    expect(acted.captures).toHaveLength(2);
    const dumped = JSON.stringify(acted.captures);
    expect(dumped).not.toContain("secret-token-value");
    expect(dumped).toContain("input[name=email]");
    expect(dumped).toContain("Save");
    expect(acted.captures?.[0]?.before?.screenshotBase64).toBe("abc");
    expect(acted.captures?.[1]?.result).toBe("ok");

    const { page: broken } = makeStubPage({ clickErrors: [timeoutError()] });
    const failed = await performActions(
      broken,
      [{ kind: "click_text", target: "Missing", value: "" }],
      { capture: async () => ({ pageSource: "<p>stuck</p>" }) }
    );
    expect(failed.error).toBeTruthy();
    expect(failed.captures).toHaveLength(1);
    expect(failed.captures?.[0]?.result).toBe("error");
    expect(failed.captures?.[0]?.after?.pageSource).toBe("<p>stuck</p>");

    const { page: shaky } = makeStubPage({});
    const survived = await performActions(
      shaky,
      [{ kind: "click_text", target: "Save", value: "" }],
      {
        capture: async () => {
          throw new Error("shot failed");
        }
      }
    );
    expect(survived.completed).toBe(1);
    expect(survived.error).toBeUndefined();
    expect(survived.captures?.[0]?.before).toBeUndefined();

    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const hung = captureWithin((_page, next) => {
      signal = next;
      return new Promise(() => {});
    }, {});
    await vi.advanceTimersByTimeAsync(DEBUG_CAPTURE_TIMEOUT_MS);
    await expect(hung).resolves.toBeNull();
    expect(signal?.aborted).toBe(true); // pragma: allowlist secret
    vi.useRealTimers();
  });

  it("does not run page JavaScript to measure a timed debug shot", async () => {
    let evaluated = 0;
    const shots: Array<{ timeout?: number; signal?: AbortSignal; clip?: { height: number } }> = [];
    const ac = new AbortController();
    const page = {
      viewportSize: () => ({ width: 800, height: 600 }),
      evaluate: async () => {
        evaluated += 1;
        return { width: 1, height: 1 };
      },
      locator: () => ({
        evaluate: async () => {
          evaluated += 1;
          return { width: 1, height: 1 };
        }
      }),
      screenshot: async (opts: { timeout?: number; signal?: AbortSignal; clip?: { height: number } }) => {
        shots.push(opts);
        return Buffer.from("jpeg-bytes");
      }
    };
    await capturePageJpeg(page, {
      quality: 40,
      maxHeight: 4000,
      timeoutMs: DEBUG_CAPTURE_TIMEOUT_MS,
      signal: ac.signal
    });
    expect(evaluated).toBe(0);
    expect(shots[0]?.clip?.height).toBe(600);
    expect(shots[0]?.timeout).toBe(DEBUG_CAPTURE_TIMEOUT_MS);
    expect(shots[0]?.signal).toBe(ac.signal);
  });

  it("stops a debug HTML snapshot after the node cap instead of walking the whole document", () => {
    const kids = Array.from({ length: 50 }, (_, i) => ({
      nodeType: 1,
      tagName: "P",
      attributes: [
        { name: "id", value: "p" + i },
        { name: "value", value: "x".repeat(200) }
      ],
      childNodes: [{ nodeType: 3, textContent: "word ".repeat(100) }]
    }));
    const root = { nodeType: 1, tagName: "HTML", attributes: [], childNodes: kids };
    const html = debugPageHtml(root, 500);
    expect(html.length).toBeLessThanOrEqual(500);
    expect(html).not.toContain("x".repeat(200));
    expect(html.slice(0, 6)).toBe("<html>");
    expect(html).toContain("</p>");
  });

  it("closes a head script so the page body survives redaction", () => {
    const root = {
      nodeType: 1,
      tagName: "HTML",
      attributes: [],
      childNodes: [
        {
          nodeType: 1,
          tagName: "HEAD",
          attributes: [],
          childNodes: [
            {
              nodeType: 1,
              tagName: "SCRIPT",
              attributes: [],
              childNodes: [{ nodeType: 3, textContent: "var x = 1;" }]
            }
          ]
        },
        {
          nodeType: 1,
          tagName: "BODY",
          attributes: [],
          childNodes: [{ nodeType: 3, textContent: "Hello lead" }]
        }
      ]
    };
    const html = debugPageHtml(root, 5000);
    expect(html).toContain("</script>");
    expect(html.indexOf("</script>")).toBeLessThan(html.indexOf("Hello lead"));
    expect(html).toContain("</body>");
  });

  it("stops capture after a frame that does not fit, and does not charge an aborted shot", async () => {
    let calls = 0;
    const oversized = boundDebugCapture(async () => {
      calls += 1;
      return { screenshotBase64: "x".repeat(80), pageSource: "y".repeat(80) };
    }, 40);
    expect(await oversized({})).toBeNull();
    expect(await oversized({})).toBeNull();
    expect(calls).toBe(1);

    const ac = new AbortController();
    let late = 0;
    const dropped = boundDebugCapture(async () => {
      late += 1;
      ac.abort();
      return { pageSource: "<p>kept</p>" };
    }, 10_000);
    expect(await dropped({}, ac.signal)).toBeNull();
    const kept = await dropped({});
    expect(kept?.pageSource).toBe("<p>kept</p>");
    expect(late).toBe(2);
  });

  it("records debug frames for setup actions when setup fails before the loop", async () => {
    const { page } = makeStubPage({ clickErrors: [timeoutError()] });
    const shots: string[] = [];
    const out = await performForEach(
      page,
      "a.row",
      [{ kind: "click_text", target: "Save", value: "" }],
      null,
      null,
      {
        setupActions: [{ kind: "click_text", target: "Open tab", value: "" }],
        capture: async () => {
          shots.push("frame");
          return { pageSource: "<p>setup</p>" };
        }
      }
    );
    expect(out.errors[0]).toContain("forEach setup actions failed");
    expect(shots).toHaveLength(2);
    expect(out.captures).toHaveLength(1);
    expect(out.captures?.[0]?.target).toBe("Open tab");
    expect(out.captures?.[0]?.result).toBe("error");
  });

  it("masks a debug shot without changing the page, so the next normal shot is clear", async () => {
    const shots: Array<{ mask?: unknown }> = [];
    const page = {
      evaluate: async (fn: () => unknown) => {
        expect(fn.toString()).not.toContain("webkit-text-security");
        expect(fn.toString()).not.toContain("blur");
        return { width: 800, height: 600 };
      },
      locator: (selector: string) => ({ selector }),
      screenshot: async (opts: { mask?: unknown }) => {
        shots.push(opts);
        return Buffer.from("jpeg-bytes");
      }
    };
    const masked = await capturePageJpeg(page, { quality: 40, maxHeight: 4000, mask: true });
    const plain = await capturePageJpeg(page, { quality: 40, maxHeight: 4000 });
    expect(masked).toBe(Buffer.from("jpeg-bytes").toString("base64"));
    expect(plain).toBe(masked);
    const mask = shots[0]?.mask as Array<{ selector: string }> | undefined;
    expect(mask?.[0]?.selector).toContain("input");
    expect(mask?.[0]?.selector).toContain("textarea");
    expect(mask?.[0]?.selector).toContain("select");
    expect(mask?.[0]?.selector).toContain("[contenteditable]");
    expect(shots[1]?.mask).toBeUndefined();
  });

  it("keeps the last click that landed", async () => {
    const iso = vi
      .spyOn(Date.prototype, "toISOString")
      .mockReturnValueOnce("2026-10-24T16:00:01.000Z")
      .mockReturnValueOnce("2026-10-24T16:00:09.000Z");
    try {
      const { page } = makeStubPage({});
      const acted = await performActions(page, [
        { kind: "click_text", target: "Continue", value: "" },
        { kind: "click_selector", target: "[data-test='submit-claim-referral']", value: "" }
      ]);
      expect(acted.completed).toBe(2);
      expect(acted.actionStartedAt).toBe("2026-10-24T16:00:09.000Z");
    } finally {
      iso.mockRestore();
    }

    const { page } = makeStubPage({});
    const loc = (page as { getByRole: () => { click: () => Promise<void> } }).getByRole();
    let n = 0;
    loc.click = async () => {
      n += 1;
      if (n === 2) throw new Error("second click missed");
    };
    const partial = await performActions(page, [
      { kind: "click_text", target: "Continue", value: "" },
      { kind: "click_selector", target: "[data-test='submit-claim-referral']", value: "" }
    ]);
    expect(partial.completed).toBe(1);
    expect(partial.error).toMatch(/second click missed/);
    expect(typeof partial.actionStartedAt).toBe("string");

    const missed = makeStubPage({});
    const missedLoc = (missed.page as { getByRole: () => { click: () => Promise<void> } }).getByRole();
    missedLoc.click = async () => {
      throw new Error("click never landed");
    };
    const missedAct = await performActions(missed.page, [
      { kind: "click_selector", target: "#claim", value: "" }
    ]);
    expect(missedAct.completed).toBe(0);
    expect(missedAct.actionStartedAt).toBeUndefined();
  });

  it("keeps the click time when a later check fails", () => {
    expect(
      failedActionResult(
        { completed: 1, actionStartedAt: "2026-10-24T16:00:09.000Z" },
        "expect_text missed"
      )
    ).toEqual({
      completed: 1,
      actionStartedAt: "2026-10-24T16:00:09.000Z",
      error: "expect_text missed"
    });
    expect(failedActionResult({ completed: 0 }, "expect_text missed")).toEqual({
      completed: 0,
      error: "expect_text missed"
    });
  });

  it("clicks a CSS alternate when the visible label is gone", async () => {
    const { page, run } = makeStubPage({ count: 0 });
    const clicks = { n: 0 };
    (page as { locator: (sel: string) => unknown }).locator = (sel: string) => {
      if (sel.includes("submit-claim-referral")) {
        return {
          first: () => ({
            count: async () => 1,
            click: async () => {
              clicks.n += 1;
            }
          })
        };
      }
      return {
        first: () => ({
          count: async () => 0,
          click: async () => {
            throw new Error("wrong control");
          }
        })
      };
    };

    await runAction(
      page,
      {
        kind: "click_text",
        target: "Call me to claim referral",
        value: "",
        alternateTargets: ['[data-test="submit-claim-referral"]', "Claim referral"]
      },
      { appearTimeoutMs: 0 }
    );
    expect(clicks.n).toBe(1);
    expect(run.clicks).toBe(0);
  });

  it("still fails when every alternate is missing", async () => {
    const { page } = makeStubPage({ count: 0 });
    const original = (page as { locator: (sel: string) => unknown }).locator.bind(page);
    (page as { locator: (sel: string) => unknown }).locator = (sel: string) => {
      const text = String(sel);
      if (text.startsWith("[") || text.startsWith("#") || text.startsWith(".")) {
        throw new Error("bad selector");
      }
      return original(text);
    };
    await expect(
      runAction(
        page,
        {
          kind: "click_text",
          target: "Call me to claim referral",
          value: "",
          alternateTargets: ["[data-test=missing]", "#gone"]
        },
        { appearTimeoutMs: 0 }
      )
    ).rejects.toThrow("no matching control on the page");
  });

  it("ignores a selector alternate that is not on the page", async () => {
    const { page } = makeStubPage({ count: 0 });
    (page as { locator: () => unknown }).locator = () => ({
      first: () => ({ count: async () => 0 })
    });
    await expect(
      runAction(
        page,
        {
          kind: "click_text",
          target: "Call me to claim referral",
          value: "",
          alternateTargets: ["[data-test=missing]"]
        },
        { appearTimeoutMs: 0 }
      )
    ).rejects.toThrow("no matching control on the page");
  });
});

describe("claim button alternates", () => {
  it("tells a selector from visible text", () => {
    expect(isCssSelectorTarget("")).toBe(false);
    expect(isCssSelectorTarget("[data-test=submit-claim-referral]")).toBe(true);
    expect(isCssSelectorTarget(".claim")).toBe(true);
    expect(isCssSelectorTarget("#claim")).toBe(true);
    expect(isCssSelectorTarget("button[data-test=submit-claim-referral]")).toBe(true);
    expect(isCssSelectorTarget("Call me to claim referral")).toBe(false);
  });

  it("keeps the primary first and drops blanks and duplicates", () => {
    expect(
      clickAttemptTargets({
        target: "Call me to claim referral",
        alternateTargets: [
          "  ",
          "Call me to claim referral",
          "Claim referral",
          "Claim referral",
          "[data-test=a]",
          "[data-test=b]",
          "[data-test=c]",
          "[data-test=d]"
        ]
      })
    ).toEqual([
      "Call me to claim referral",
      "Claim referral",
      "[data-test=a]",
      "[data-test=b]",
      "[data-test=c]"
    ]);
    expect(clickAttemptTargets({ target: "  ", alternateTargets: ["Claim referral"] })).toEqual([
      "Claim referral"
    ]);
    expect(clickAttemptTargets({})).toEqual([]);
  });

  it("parseActions keeps alternates and ignores them when absent", () => {
    expect(
      parseActions([
        {
          kind: "click_text",
          target: "Call me to claim referral",
          alternateTargets: ["", "Call me to claim referral", "[data-test=submit]", "[data-test=submit]"]
        }
      ])
    ).toEqual([
      {
        kind: "click_text",
        target: "Call me to claim referral",
        value: "",
        optional: false,
        alternateTargets: ["[data-test=submit]"]
      }
    ]);
  });
});

describe("condenseError", () => {
  it("keeps a short message untouched", () => {
    expect(condenseError("click failed")).toBe("click failed");
  });

  it("keeps the reason at the END of a long Playwright call log", () => {
    // The old flat .slice(0, 300) cut exactly here, so a stored failure read
    // "locator resolved to <button ... data-sentry" and stopped, hiding WHY.
    const long = `${"x".repeat(2000)}\n  - element is not enabled`;
    const out = condenseError(long);

    expect(out).toContain("element is not enabled");
    expect(out.startsWith("xxxx")).toBe(true);
    expect(out.length).toBeLessThanOrEqual(600);
  });

  it("stays inside the worker's last_error budget", () => {
    expect(condenseError("y".repeat(50_000)).length).toBeLessThanOrEqual(600);
  });
});

describe("parseActions", () => {
  it("rejects an unknown kind", () => {
    expect(parseActions([{ kind: "click_everything", target: "Next" }])).toBeNull();
  });

  it("rejects an action with no target", () => {
    expect(parseActions([{ kind: "click_text", target: "" }])).toBeNull();
  });

  it("rejects click_role without an accessible name", () => {
    expect(parseActions([{ kind: "click_role", target: "option" }])).toBeNull();
  });

  it("rejects more than the action cap", () => {
    const many = Array.from({ length: 16 }, () => ({ kind: "click_text", target: "Next" }));
    expect(parseActions(many)).toBeNull();
  });

  it("normalizes a valid sequence", () => {
    expect(
      parseActions([
        { kind: "click_text", target: "Accept" },
        { kind: "click_text_while_present", target: "Next" }
      ])
    ).toEqual([
      { kind: "click_text", target: "Accept", value: "", optional: false },
      { kind: "click_text_while_present", target: "Next", value: "", optional: false }
    ]);
  });
});

/**
 * Overlay dismissal safelists.
 *
 * These are the whole security surface of `dismissBlockingOverlays`: they decide
 * which control inside a full-viewport modal the render service is allowed to
 * click on a live tenant portal. The strings below are taken verbatim from the
 * page HomeLight served on 2026-08-05, captured by the failed run and stored in
 * the aiflow-screenshots bucket.
 *
 * The bug they pin: HomeLight's "This client prefers texting" modal closes via
 *   <div role="button" data-test="modal__close-button">
 *     <svg aria-hidden="true" data-icon="times">
 * whose accessible name (`aria-label || textContent`) is the EMPTY STRING. The
 * name-based list never matched, nothing was picked, and the dismisser reported
 * "no blocking modal" while a full-screen modal covered the claim button.
 */
describe("overlay dismissal safelists", () => {
  it("does not match an empty accessible name by name alone", () => {
    // The heart of the failure: an unnamed control is invisible to these.
    expect(CLOSE_NAME_RE.test("")).toBe(false);
    expect(AGREE_NAME_RE.test("")).toBe(false);
  });

  it("still matches the named close controls it always did", () => {
    for (const n of ["Close", "close", "Dismiss", "Got it", "Not now", "Skip", "x", "×"]) {
      expect(CLOSE_NAME_RE.test(n)).toBe(true);
    }
  });

  it("still matches the agreement controls", () => {
    for (const n of ["Agree and close", "Agree & continue", "I understand", "Scroll to continue"]) {
      expect(AGREE_NAME_RE.test(n)).toBe(true);
    }
  });

  it("recognises HomeLight's close control by its data-test token", () => {
    expect(CLOSE_ATTR_RE.test("modal__close-button")).toBe(true);
  });

  it("recognises an X glyph by its data-icon", () => {
    // HomeLight's svg carries data-icon="times".
    for (const i of ["times", "xmark", "close", "x", "times-circle"]) {
      expect(CLOSE_ICON_RE.test(i)).toBe(true);
    }
  });

  it("does not fire on HomeLight's hashed styled-components classes", () => {
    // The same element's class attribute, verbatim. Nothing close-like in it,
    // so the data-test token is what has to carry the match.
    expect(CLOSE_ATTR_RE.test("sc-76434326-0 lnNLtN")).toBe(false);
  });

  it("does not treat words that merely CONTAIN close as a close button", () => {
    // "closest" and "disclosure" would make the dismisser click arbitrary
    // controls inside a modal, which is exactly what the safelist exists to
    // prevent.
    expect(CLOSE_ATTR_RE.test("closest-match")).toBe(false);
    expect(CLOSE_ATTR_RE.test("disclosure-panel")).toBe(false);
    expect(CLOSE_ATTR_RE.test("enclosure")).toBe(false);
  });

  it("does not treat a consequential icon as a close icon", () => {
    for (const i of ["check", "arrow-right", "paper-plane", "trash"]) {
      expect(CLOSE_ICON_RE.test(i)).toBe(false);
    }
  });

  it("leaves Continue OFF the safelists", () => {
    // Deliberate: HomeLight's modal also has a "Continue" button, but a bare
    // Continue elsewhere can advance a consequential wizard rather than dismiss
    // a layer. The X is the safe affordance.
    expect(CLOSE_NAME_RE.test("Continue")).toBe(false);
    expect(AGREE_NAME_RE.test("Continue")).toBe(false);
  });
});

describe("dismissBlockingOverlays", () => {
  it("hands the page the SAME patterns this file asserts on", async () => {
    // page.evaluate cannot call an outer function, so the browser gets the
    // pattern sources. If someone edits the in-page copy instead of the module
    // constants, this goes red rather than the two silently diverging.
    let received: { protect: string; cfg: Record<string, string> } | null = null;
    const page = {
      evaluate: async (_fn: unknown, arg: { protect: string; cfg: Record<string, string> }) => {
        received = arg;
        return "";
      },
      waitForTimeout: async () => {},
      waitForLoadState: async () => {}
    };

    await dismissBlockingOverlays(page, "Send message");

    expect(received).not.toBeNull();
    expect(received!.protect).toBe("Send message");
    expect(received!.cfg.closeName).toBe(CLOSE_NAME_RE.source);
    expect(received!.cfg.agreeName).toBe(AGREE_NAME_RE.source);
    expect(received!.cfg.closeAttr).toBe(CLOSE_ATTR_RE.source);
    expect(received!.cfg.closeIcon).toBe(CLOSE_ICON_RE.source);
  });

  it("reports nothing dismissed when the page finds no safelisted control", async () => {
    const page = {
      evaluate: async () => "",
      waitForTimeout: async () => {},
      waitForLoadState: async () => {}
    };
    expect(await dismissBlockingOverlays(page, "x")).toBe(0);
  });

  it("stops immediately when the overlay hosts the control we are after", async () => {
    let calls = 0;
    const page = {
      evaluate: async () => {
        calls++;
        return "__protected__";
      },
      waitForTimeout: async () => {},
      waitForLoadState: async () => {}
    };
    expect(await dismissBlockingOverlays(page, "Submit Update")).toBe(0);
    expect(calls).toBe(1);
  });
});


/**
 * The 2026-08-06 Clever incident. Amy Laidlaw's accept step dead-lettered at
 * step 1 with `click_text "Accept": no matching control on the page`, and the
 * page artifact the engine saved alongside that error shows the Accept button
 * plainly present, next to Reject, on a normal invitation page.
 *
 * Every match strategy asks `.count()`, which reads the DOM as it stands right
 * now. On a client-rendered portal the shell can paint and the network go quiet
 * before hydration mounts the control, so the action concluded "no such
 * control" against a page that was about to have one.
 */
describe("click_text waits for a control that has not hydrated yet", () => {
  const ACCEPT = { kind: "click_text", target: "Accept", value: "" };

  it("clicks a control that mounts after the first look", async () => {
    // Five strategies each ask once per pass, so a whole pass sees 0 before the
    // control appears on the next.
    const { page, run } = makeStubPage({ counts: [0, 0, 0, 0, 0, 1] });

    await expect(runAction(page, ACCEPT, { appearTimeoutMs: 2_000 })).resolves.toBeUndefined();
    expect(run.clicks).toBe(1);
    // It genuinely waited rather than getting lucky on a retry-free path.
    expect(run.waits).toBeGreaterThan(0);
  });

  it("waits long enough for a header that hydrates after body text", () => {
    // 5s lost Amy's HomeLight portal-note click (run 39f53cb7) while the
    // failure artifact still showed the Referrals link. Do not silently
    // drop back to that window.
    expect(CLICK_TEXT_APPEAR_MS).toBeGreaterThanOrEqual(15_000);
  });

  it("still fails when the control never appears", async () => {
    const { page } = makeStubPage({ count: 0 });
    // appearTimeoutMs 0 keeps this assertion about the OUTCOME rather than
    // spending the real wait proving it.
    await expect(
      runAction(page, ACCEPT, { appearTimeoutMs: 0 })
    ).rejects.toThrow(/no matching control/);
  });

  // The whole point of scoping the wait to a single click: for the loop, zero
  // matches is how it knows the wizard is finished. Waiting there would add the
  // timeout to the end of every successful run.
  it("does not make the while-present loop wait for absence", async () => {
    const { page, run } = makeStubPage({ count: 0 });
    await expect(
      runAction(page, { kind: "click_text_while_present", target: "Next", value: "" })
    ).resolves.toBeUndefined();
    expect(run.waits).toBe(0);
  });
});

/**
 * The forEachLink cap is sized against an edge timeout, not against taste.
 *
 * The whole loop runs inside ONE HTTP response that crosses a Cloudflare Tunnel
 * with no `originRequest` overrides, so it gets Cloudflare's default ~100s 524.
 * The cap sat at 25 for months, which is ~330s of work at the fleet's measured
 * pace: undeliverable, and dangerous rather than merely wasteful, because the
 * worker retries a 524 and re-submits every row the timed-out pass already did.
 *
 * These numbers come from Amy Laidlaw's own completed Clever sweeps, timed from
 * the browse step's stored timestamps (items -> seconds):
 *   1 -> 20.0 | 2 -> 32.0 | 3 -> 45.4 | 4 -> 59.0 | 5 -> 60.0 | 0 -> 4.8
 * which fits ~5s fixed plus ~13s per item.
 *
 * If you are here because you want a bigger backlog covered: that already
 * works. The worker CHAINS capped passes (it reads `remaining` off each
 * response, defers, and re-enters the same step until the list drains), so
 * this cap is a per-pass chunk size. Raising it just moves the failure from
 * "honestly chunked" to "timed out halfway and then did it twice".
 */
describe("MAX_FOREACH_ITEMS fits inside the Cloudflare edge budget", () => {
  const EDGE_TIMEOUT_S = 100;
  const FIXED_COST_S = 5;
  const PER_ITEM_COST_S = 13;
  const worstCase = (items: number) => FIXED_COST_S + items * PER_ITEM_COST_S;

  it("completes a full pass well inside the ~100s edge timeout", () => {
    expect(worstCase(MAX_FOREACH_ITEMS)).toBeLessThan(EDGE_TIMEOUT_S);
  });

  it("keeps real headroom, not a one-second squeak past the line", () => {
    expect(EDGE_TIMEOUT_S - worstCase(MAX_FOREACH_ITEMS)).toBeGreaterThanOrEqual(10);
  });

  it("would have failed at the old cap of 25, which is why it moved", () => {
    expect(worstCase(25)).toBeGreaterThan(EDGE_TIMEOUT_S);
  });

  it("still processes enough items to be worth looping at all", () => {
    expect(MAX_FOREACH_ITEMS).toBeGreaterThanOrEqual(5);
  });

  it("matches the per-pass capacity the Clever sweep one-shots were sized against", () => {
    // Since chaining landed, the cap is a chunk size rather than the sweep's
    // coverage, and the live alert reads measured `<id>_updated`/`<id>_left`
    // vars instead of baking this number in. The pin stays so the applied
    // one-shot's recorded arithmetic remains true of the fleet default.
    expect(MAX_FOREACH_ITEMS).toBe(SWEEP_CAPACITY);
  });

  it("stays overridable per box for an emergency, without a code change", () => {
    expect(actionsSource).toContain("process.env.AIFLOW_MAX_FOREACH_ITEMS");
  });
});

/**
 * The truncation arithmetic the worker's pass chaining depends on. `remaining`
 * is the field that tells the worker another pass is owed; the note is the
 * error string the skipped tail shows up as for workers that predate chaining
 * (they count it inside `failed`).
 */
describe("capForEachList", () => {
  const href = (n: number) => `https://portal/card/${n}`;
  const list = (n: number) => Array.from({ length: n }, (_, i) => href(i));

  it("keeps everything and reports nothing remaining under the cap", () => {
    expect(capForEachList(list(MAX_FOREACH_ITEMS - 1))).toEqual({
      kept: list(MAX_FOREACH_ITEMS - 1),
      remaining: 0,
      capNote: null
    });
  });

  it("keeps exactly the cap with nothing remaining at the boundary", () => {
    expect(capForEachList(list(MAX_FOREACH_ITEMS))).toEqual({
      kept: list(MAX_FOREACH_ITEMS),
      remaining: 0,
      capNote: null
    });
  });

  it("slices to the cap and reports the tail, in both the count and the note", () => {
    const out = capForEachList(list(30));
    expect(out.kept).toEqual(list(MAX_FOREACH_ITEMS));
    expect(out.remaining).toBe(30 - MAX_FOREACH_ITEMS);
    expect(out.capNote).toBe(
      `forEachLink matched 30 items; capped at ${MAX_FOREACH_ITEMS}, ${30 - MAX_FOREACH_ITEMS} not processed`
    );
  });

  it("handles an empty list without inventing a note", () => {
    expect(capForEachList([])).toEqual({ kept: [], remaining: 0, capNote: null });
  });
});

/**
 * Row identity for the already-processed skip (2026-12-17 Clever incident:
 * updated deals stayed on the "This week" tab, so chained passes re-posted
 * the same head of the list, 36 updates against 10 deals). Identity must be
 * stable across a reload and across the update itself (due/badge text
 * changes when the update posts), must tell same-label rows apart, and must
 * not collapse distinct rows through a shared generic id or profile link.
 */
describe("forEachLink row identity", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    text: "Jane Doe",
    href: null,
    linkHref: null,
    idAttr: null,
    containerText: "Jane Doe 12 Oak St Awaiting update, due in 3 days",
    ...over
  });

  it("strips volatile due/badge fragments so posting an update keeps the identity", () => {
    const before = assignForEachIdentities([row()])[0];
    const after = assignForEachIdentities([
      row({ containerText: "Jane Doe 12 Oak St Due in 7 days" })
    ])[0];
    expect(after).toBe(before);
    expect(normalizeForEachRowText("Jane Doe Awaiting update Due in 3 days")).toBe(
      "jane doe"
    );
    expect(normalizeForEachRowText("Jane Doe Due in 7 days")).toBe("jane doe");
  });

  it("tells same-label rows apart by their container details", () => {
    const [a, b] = assignForEachIdentities([
      row(),
      row({ containerText: "Jane Doe 99 Pine Ave Awaiting update Due tomorrow" })
    ]);
    expect(a).not.toBe(b);
  });

  it("gives exact duplicates one identity, so a deal rendered twice acts once", () => {
    const [a, b] = assignForEachIdentities([row(), row()]);
    expect(a).toBe(b);
  });

  it("prefers a DOM-unique strong id attribute alone, and ignores a repeated generic one", () => {
    const [a, b] = assignForEachIdentities([
      row({ idAttr: "data-deal-id=9f2c1a4e-1111-4222-8333-444455556666" }),
      row({
        text: "John Smith",
        containerText: "John Smith 4 Elm St",
        idAttr: "data-deal-id=9f2c1a4e-7777-4888-8999-aaaabbbbcccc"
      })
    ]);
    // Each id is unique in the DOM snapshot, so it stands alone: no text
    // suffix for arbitrary wording changes to break (Bugbot on #2577).
    expect(a).toBe("id:data-deal-id=9f2c1a4e-1111-4222-8333-444455556666");
    expect(b).toBe("id:data-deal-id=9f2c1a4e-7777-4888-8999-aaaabbbbcccc");

    const [c, d] = assignForEachIdentities([
      row({ idAttr: "data-perf=today-row-1" }),
      row({
        text: "John Smith",
        containerText: "John Smith 4 Elm St",
        idAttr: "data-perf=today-row-1"
      })
    ]);
    expect(c).not.toContain("today-row");
    expect(c).not.toBe(d);

    // Short sequential ids look like list positions, not deal ids: ignoring
    // them keeps identity on the deal text if the list reorders.
    const [e, f] = assignForEachIdentities([
      row({ idAttr: "id=row-1" }),
      row({
        text: "John Smith",
        containerText: "John Smith 4 Elm St",
        idAttr: "id=row-2"
      })
    ]);
    expect(e).not.toContain("row-1");
    expect(e).not.toBe(f);
  });

  it("uses a DOM-unique nested deal link alone, and suffixes a shared profile link", () => {
    const [a] = assignForEachIdentities([
      row({ linkHref: "https://portal/deals/101?token=abc" })
    ]);
    expect(a).toBe("link:https://portal/deals/101");

    const [b, c] = assignForEachIdentities([
      row({ linkHref: "https://portal/agents/amy" }),
      row({
        text: "John Smith",
        containerText: "John Smith 4 Elm St",
        linkHref: "https://portal/agents/amy"
      })
    ]);
    expect(b).toContain("agents/amy");
    expect(b).not.toBe(c);
  });

  it("keeps identity stable when a sibling sharing the id or link leaves the filtered set", () => {
    // Bugbot on #2577: gating id/link identity on uniqueness in the current
    // filtered set flipped a processed row between id:/link: and text: when
    // a sibling row left (or joined) the filter, so the stored processed
    // hash stopped matching and the deal was updated again. Uniqueness is
    // judged against the full unfiltered DOM snapshot instead: the sibling
    // is still in the DOM when the filters drop it, so the shared value
    // stays suffixed and the identity is identical either way.
    const strongId = "data-deal-id=9f2c1a4e-1111-4222-8333-444455556666";
    const idDom = [
      row({ idAttr: strongId }),
      row({
        text: "John Smith",
        containerText: "John Smith 4 Elm St",
        idAttr: strongId
      })
    ];
    const [idBothFiltered] = assignForEachIdentities(idDom, idDom);
    const [idSiblingFilteredOut] = assignForEachIdentities([idDom[0]], idDom);
    expect(idSiblingFilteredOut).toBe(idBothFiltered);
    expect(idBothFiltered).toContain("|text:");

    const linkDom = [
      row({ linkHref: "https://portal/agents/amy" }),
      row({
        text: "John Smith",
        containerText: "John Smith 4 Elm St",
        linkHref: "https://portal/agents/amy"
      })
    ];
    const [linkBothFiltered] = assignForEachIdentities(linkDom, linkDom);
    const [linkSiblingFilteredOut] = assignForEachIdentities([linkDom[0]], linkDom);
    expect(linkSiblingFilteredOut).toBe(linkBothFiltered);
    expect(linkBothFiltered).toContain("|text:");
  });

  it("keeps a DOM-unique id/link identity stable across arbitrary wording changes", () => {
    // Bugbot on #2577: the always-on text suffix meant posting an update
    // that changed wording outside the volatile fragments (a status line,
    // a note preview) changed the identity, so the processed row was no
    // longer skipped. A DOM-unique strong id or deal link stands alone.
    const strongId = "data-deal-id=9f2c1a4e-1111-4222-8333-444455556666";
    const before = assignForEachIdentities([row({ idAttr: strongId })])[0];
    const after = assignForEachIdentities([
      row({
        idAttr: strongId,
        containerText: "Jane Doe 12 Oak St Update posted, seller motivated, call Friday"
      })
    ])[0];
    expect(after).toBe(before);

    const linkBefore = assignForEachIdentities([
      row({ linkHref: "https://portal/deals/101" })
    ])[0];
    const linkAfter = assignForEachIdentities([
      row({
        linkHref: "https://portal/deals/101",
        containerText: "Jane Doe 12 Oak St Update posted, seller motivated, call Friday"
      })
    ])[0];
    expect(linkAfter).toBe(linkBefore);
  });

  it("strips rotating href params on word boundaries only, keeping assigned/author/signal", () => {
    // Substring matching stripped stable params (assigned contains "sig",
    // author contains "auth", signal contains "sig"), collapsing distinct
    // rows into one identity (Bugbot on #2577).
    expect(
      normalizeForEachHref(
        "https://portal/card/9?assigned=amy&author=jo&signal=hot&authToken=x&session_id=y&x-amz-signature=z&expires_at=1&secretKey=k&sig=s&token=t"
      )
    ).toBe("https://portal/card/9?assigned=amy&author=jo&signal=hot");
    const [a, b] = assignForEachIdentities([
      row({ href: "https://portal/card/9?assigned=amy" }),
      row({ href: "https://portal/card/9?assigned=jo" })
    ]);
    expect(a).not.toBe(b);
  });

  it("strips known lowercase compound credential params exactly, keeping assigned/author/signal", () => {
    // Bugbot on #2577: whole-word matching has no boundary to split in
    // sessionid / jsessionid / authtoken, so those rotating values
    // survived normalization and resurrected processed rows. Exact-match
    // compounds go; stable lookalikes stay.
    expect(
      normalizeForEachHref(
        "https://portal/card/9?assigned=amy&author=jo&signal=hot&sessionid=a&jsessionid=b&phpsessid=c&aspsessionid=d&authtoken=e&accesstoken=f&idtoken=g&refreshtoken=h&csrftoken=i&xsrftoken=j&authkey=k&apikey=l&xamzsignature=m"
      )
    ).toBe("https://portal/card/9?assigned=amy&author=jo&signal=hot");
    const [a, b] = assignForEachIdentities([
      row({ href: "https://portal/card/9?sessionid=first&authtoken=one" }),
      row({ href: "https://portal/card/9?sessionid=second&authtoken=two" })
    ]);
    expect(a).toBe(b);
  });

  it("normalizes href identity across rotating token params and fragments", () => {
    expect(normalizeForEachHref("https://portal/card/9?session=x&b=2&a=1#top")).toBe(
      "https://portal/card/9?a=1&b=2"
    );
    const [a, b] = assignForEachIdentities([
      row({ href: "https://portal/card/9?token=first" }),
      row({ href: "https://portal/card/9?token=second" })
    ]);
    expect(a).toBe(b);
    expect(normalizeForEachHref("not a url")).toBe("not a url");
  });

  it("hashes identities to a stable bounded hex form for run context", () => {
    const hash = hashForEachIdentity("text:jane doe|jane doe 12 oak st");
    expect(hash).toMatch(/^[a-f0-9]{32}$/);
    expect(hashForEachIdentity("text:jane doe|jane doe 12 oak st")).toBe(hash);
    expect(hash).not.toContain("jane");
  });
});

/**
 * forEachLink appear wait (2026-11-18): Amy Laidlaw's "Clever Update Leads"
 * flow opened the portal through an interstitial magic link, landed on the
 * right list page, and still posted 0 of 25. settlePage passes once the
 * loading shell has text, and the sweep's snapshot is a single synchronous
 * querySelectorAll, so it ran before React hydrated the InfiniteList. The
 * same run a week earlier via the direct portal URL posted 25 of 25. The
 * sweep must wait for the first row to attach before it snapshots, the same
 * 15s appear budget a click already gets, best effort so a genuinely empty
 * list still reports 0 items instead of hanging.
 */
describe("waitForForEachLinks", () => {
  const SEL = 'section[data-sentry-component="InfiniteList"] a.clickable-card';

  function forEachStubPage(opts: { attached: boolean; timeoutMs?: number }) {
    const calls: { selector?: string; state?: string; timeout?: number }[] = [];
    const locator = {
      first: () => locator,
      waitFor: async (w: { state: string; timeout: number }) => {
        calls.push({ selector: undefined, state: w.state, timeout: w.timeout });
        if (!opts.attached) throw new Error("waiting for locator to be attached");
      }
    };
    const page = {
      locator: (selector: string) => {
        calls.push({ selector });
        return locator;
      }
    };
    return { page, calls };
  }

  it("waits for the first row to attach and reports it appeared", async () => {
    const { page, calls } = forEachStubPage({ attached: true });
    expect(await waitForForEachLinks(page as never, SEL, 5000)).toBe(true);
    expect(calls.map((c) => c.selector).filter(Boolean)).toEqual([SEL]);
    const waited = calls.find((c) => c.state);
    expect(waited?.state).toBe("attached");
    expect(waited?.timeout).toBe(5000);
  });

  it("reports false, never throws, when the row never attaches", async () => {
    const { page } = forEachStubPage({ attached: false });
    expect(await waitForForEachLinks(page as never, SEL, 10)).toBe(false);
  });

  it("defaults to the same 15s appear budget a click gets", () => {
    expect(FOREACH_LINK_APPEAR_MS).toBe(CLICK_TEXT_APPEAR_MS);
    expect(FOREACH_LINK_APPEAR_MS).toBeGreaterThanOrEqual(15_000);
  });

  it("the sweep waits before it snapshots the list", () => {
    // performForEach lives in actions.mjs (server.mjs calls app.listen at
    // import time and exports nothing, so the loop moved there to be
    // importable); the branch wiring is still pinned by server.mjs source,
    // like the dry-run structural test below.
    // Two waits, one budget: the forEachLink branch in respondWithActions
    // waits at the TOP of the branch (before its first snapshot/count), and
    // performForEach waits again as a fallback for any other entry, so the
    // querySelectorAll that collects the rows never runs on an un-waited
    // page. The branch threads its outcome into performForEach so the wait
    // runs once on the real path.
    const server = readFileSync(
      new URL("../vps/aiflow-render/server.mjs", import.meta.url),
      "utf8"
    );
    const actions = readFileSync(
      new URL("../vps/aiflow-render/actions.mjs", import.meta.url),
      "utf8"
    );
    const performStart = actions.indexOf("export async function performForEach(");
    expect(performStart).toBeGreaterThan(-1);
    const performBody = actions.slice(
      performStart,
      actions.indexOf("\nexport const ACTION_KINDS", performStart)
    );
    const performWaitAt = performBody.indexOf("waitForForEachListSettled(page, forEachLink)");
    const snapshotAt = performBody.indexOf("page.evaluate(");
    expect(performWaitAt).toBeGreaterThan(-1);
    expect(snapshotAt).toBeGreaterThan(-1);
    expect(performWaitAt).toBeLessThan(snapshotAt);

    const branchStart = server.indexOf("if (forEachLink) {");
    expect(branchStart).toBeGreaterThan(-1);
    const branchBody = server.slice(branchStart, server.indexOf("const fe = await performForEach", branchStart));
    const branchWaitAt = branchBody.indexOf("waitForForEachListSettled(page, forEachLink)");
    const dismissAt = branchBody.indexOf("dismissBlockingOverlays(page)");
    const shotAt = branchBody.indexOf("captureScreenshot(page)");
    expect(branchWaitAt).toBeGreaterThan(-1);
    expect(branchWaitAt).toBeLessThan(dismissAt);
    expect(branchWaitAt).toBeLessThan(shotAt);
    // The branch threads its wait outcome AND the pre-loop setup actions into
    // performForEach: with setup actions the branch passes null for the wait
    // (it must run after setup changed the list) and the setup runs inside
    // performForEach, before its own wait and snapshot.
    expect(server).toContain(
      "performForEach(page, forEachLink, actions, forEachMatch, listWait, {"
    );
    expect(server).toContain("setupActions: forEachSetupActions");
  });
});

/**
 * forEachLink steady-row wait (rework of the 2026-11-18 fix, NCPO review):
 * waiting for the FIRST row only proves the list STARTED hydrating. A React
 * InfiniteList appends rows in batches as chunks arrive, so snapshotting the
 * moment the first row attaches can still count a partially-hydrated list
 * (5 of 25). The sweep must also wait until the row count stops growing,
 * under ONE overall budget shared by both waits, and record the outcome so
 * a 0-card result is distinguishable from a wait timeout in later debugging.
 */
describe("waitForForEachListSettled", () => {
  const SEL = 'section[data-sentry-component="InfiniteList"] a.clickable-card';
  // Test seam: tiny steady windows so cases do not pay the production 1s
  // stability window each. Production callers omit opts and get the defaults.
  const FAST = { steadyMs: 60, pollMs: 10 };

  function settledStubPage(opts: {
    attached: boolean;
    counts: number[];
    countThrowsAt?: number;
    failFast?: boolean;
    earlyReturnMs?: number;
  }) {
    let countCalls = 0;
    const locator = {
      first: () => locator,
      waitFor: async (w: { state: string; timeout: number }) => {
        if (!opts.attached) {
          if (opts.failFast) throw new Error("waiting for locator to be attached");
          // A real Playwright timeout consumes the whole budget before
          // throwing, so an empty list is only confirmed empty after the
          // budget passes; sleep it out instead of throwing at once.
          // earlyReturnMs simulates a wait that returns a few ms before its
          // timeout (timer granularity): the budget was still consumed.
          const sleepMs = Math.max(0, w.timeout - (opts.earlyReturnMs ?? 0));
          await new Promise((resolve) => setTimeout(resolve, sleepMs));
          throw new Error("waiting for locator to be attached");
        }
      },
      count: async () => {
        const i = countCalls++;
        if (opts.countThrowsAt === i) throw new Error("page closed");
        return opts.counts[Math.min(i, opts.counts.length - 1)] ?? 0;
      }
    };
    return { page: { locator: (_selector: string) => locator } };
  }

  it("waits for the count to stop growing and reports the full set", async () => {
    const { page } = settledStubPage({ attached: true, counts: [5, 15, 25, 25, 25] });
    const out = await waitForForEachListSettled(page as never, SEL, 5000, FAST);
    expect(out).toMatchObject({ appeared: true, rows: 25, stable: true, timedOut: false });
    expect(out.waitedMs).toBeGreaterThanOrEqual(0);
    expect(out.waitedMs).toBeLessThan(5000);
  });

  it("times out, never throws, when rows keep arriving past the budget", async () => {
    const growing = Array.from({ length: 200 }, (_, i) => i + 1);
    const { page } = settledStubPage({ attached: true, counts: growing });
    const startedAt = Date.now();
    const out = await waitForForEachListSettled(page as never, SEL, 150, FAST);
    expect(out.appeared).toBe(true);
    expect(out.stable).toBe(false);
    expect(out.timedOut).toBe(true);
    expect(out.rows).toBeGreaterThanOrEqual(1);
    expect(Date.now() - startedAt).toBeLessThan(150 + 1000);
  });

  it("reports a genuinely empty list as confirmed empty, not as a timeout", async () => {
    // Bugbot discussion_r4649856064: a full budget with 0 rows confirms an
    // empty list. timedOut is reserved for a list still growing at the
    // deadline, so the sweep finishes as list_drained, not fail_collect.
    // Budget is hundreds of ms, not tens: a 50ms budget flaked on main
    // (CI run 44860525692) because a wait returning 1ms early was read as
    // a timeout instead of a consumed budget.
    const { page } = settledStubPage({ attached: false, counts: [] });
    const out = await waitForForEachListSettled(page as never, SEL, 300, FAST);
    expect(out).toMatchObject({ appeared: false, rows: 0, stable: true, timedOut: false, empty: true });
  });

  it("a wait that returns a few ms before the deadline is still confirmed empty", async () => {
    // Post-merge main regression (CI run 44860525692): the old code compared
    // elapsed time against the remaining budget, two different clocks, so a
    // wait returning a few ms early labeled a truly empty list a timeout.
    // Classification is against the deadline with slack: the budget was
    // consumed, so the list is confirmed empty.
    const { page } = settledStubPage({ attached: false, counts: [], earlyReturnMs: 3 });
    const out = await waitForForEachListSettled(page as never, SEL, 300, FAST);
    expect(out).toMatchObject({ appeared: false, rows: 0, stable: true, timedOut: false, empty: true });
  });

  it("a wait that ends early (page error) stays a timeout, not a confirmed empty list", async () => {
    const { page } = settledStubPage({ attached: false, counts: [], failFast: true });
    const out = await waitForForEachListSettled(page as never, SEL, 5000, FAST);
    expect(out).toMatchObject({ appeared: false, rows: 0, stable: false, timedOut: true, empty: false });
  });

  it("never throws when the count read fails mid-wait", async () => {
    const { page } = settledStubPage({ attached: true, counts: [3], countThrowsAt: 1 });
    const out = await waitForForEachListSettled(page as never, SEL, 5000, FAST);
    expect(out).toMatchObject({ appeared: true, rows: 3, stable: false, timedOut: true });
  });

  it("a zero budget returns immediately instead of waiting forever", async () => {
    // Playwright treats timeout 0 as "no timeout": a zero remaining budget
    // must skip the wait, never pass 0 through.
    const { page } = settledStubPage({ attached: false, counts: [] });
    const startedAt = Date.now();
    const out = await waitForForEachListSettled(page as never, SEL, 0, FAST);
    expect(out).toMatchObject({ appeared: false, timedOut: true });
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  it("the steady window is far shorter than the overall budget", () => {
    expect(FOREACH_LINK_STEADY_MS).toBeGreaterThan(0);
    expect(FOREACH_LINK_STEADY_MS).toBeLessThan(FOREACH_LINK_APPEAR_MS);
    expect(FOREACH_LINK_STEADY_POLL_MS).toBeGreaterThan(0);
    expect(FOREACH_LINK_STEADY_POLL_MS).toBeLessThan(FOREACH_LINK_STEADY_MS);
    // The early-return slack covers timer granularity (a few ms), so it must
    // stay far below the overall budget: a wait ending clearly before the
    // deadline (fail-fast, page error) is still a timeout, not an empty list.
    expect(FOREACH_LIST_WAIT_SLACK_MS).toBeGreaterThan(0);
    expect(FOREACH_LIST_WAIT_SLACK_MS).toBeLessThan(FOREACH_LINK_APPEAR_MS);
  });
});

describe("formatForEachWaitNote", () => {
  const SEL = "a.clickable-card";

  it("a confirmed-empty list says so, with no timeout wording", () => {
    const note = formatForEachWaitNote(
      { appeared: false, rows: 0, stable: true, timedOut: false, empty: true, waitedMs: 15000 },
      SEL
    );
    expect(note).toContain("no rows appeared");
    expect(note).toContain("confirmed empty");
    expect(note).not.toContain("timed out");
  });

  it("a no-appear wait that ended early still says it timed out", () => {
    const note = formatForEachWaitNote(
      { appeared: false, rows: 0, stable: false, timedOut: true, waitedMs: 120 },
      SEL
    );
    expect(note).toContain("no rows appeared");
    expect(note).toContain("timed out");
    expect(note).not.toContain("confirmed empty");
  });

  it("a still-growing timeout says the snapshot may be partial", () => {
    const note = formatForEachWaitNote(
      { appeared: true, rows: 12, stable: false, timedOut: true, waitedMs: 15000 },
      SEL
    );
    expect(note).toContain("12 row(s)");
    expect(note).toContain("still growing");
    expect(note).toContain("may be partial");
  });

  it("a stable wait reports the count and the time waited", () => {
    const note = formatForEachWaitNote(
      { appeared: true, rows: 25, stable: true, timedOut: false, waitedMs: 2340 },
      SEL
    );
    expect(note).toContain("25 row(s)");
    expect(note).toContain("count stable");
  });
});

describe("forEachLink list-wait redeploy marker", () => {
  it("names the manual per-tenant redeploy, because merge alone does not ship the sidecar", () => {
    expect(FOREACH_LIST_WAIT_REDEPLOY_NOTE).toContain("REDEPLOY REQUIRED");
    expect(FOREACH_LIST_WAIT_REDEPLOY_NOTE).toContain(
      "tsx debug/redeploy-aiflow-render.ts --business-id <uuid>"
    );
    expect(FOREACH_LIST_WAIT_REDEPLOY_NOTE).toContain(
      "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3"
    );
    expect(actionsSource).toContain("REDEPLOY MARKER");
  });
});


/**
 * DRY RUN (checkActions). The dashboard's "Test with a contact" simulates
 * browse steps entirely, so before this a selector's first real test was a
 * live lead. What has to hold: the verdicts match what the real action would
 * meet, and NOTHING is performed.
 */
describe("checkActions (dry run)", () => {
  it("reports a resolvable, enabled control as ready and clicks nothing", async () => {
    const { page, run } = makeStubPage({ enabled: [true] });

    const checks = await checkActions(page, [
      { kind: "click_text", target: "Claim this lead", value: "" }
    ]);

    expect(checks).toEqual([
      { kind: "click_text", target: "Claim this lead", state: "ready" }
    ]);
    // The whole point: a dry run that clicked would accept a real referral.
    expect(run.clicks).toBe(0);
  });

  it("performs nothing across a whole sequence", async () => {
    const { page, run } = makeStubPage({ enabled: [true] });

    await checkActions(page, [
      { kind: "click_text", target: "Accept", value: "" },
      { kind: "fill_selector", target: 'textarea[name="message"]', value: "hello" },
      { kind: "click_selector", target: "[data-test=submit]", value: "" }
    ]);

    expect(run.clicks).toBe(0);
  });

  it("reports a control that is not on the page as absent", async () => {
    const { page } = makeStubPage({ count: 0 });

    // waitForTimeout is a no-op in this stub, so a production appear wait
    // busy-loops until wall-clock CLICK_TEXT_APPEAR_MS (15s) elapses and the
    // vitest 15s timeout races it. The verdict is about the outcome, not the
    // wait. Sibling tests pass a tiny totalAppearMs for the same reason.
    const checks = await checkActions(
      page,
      [{ kind: "click_text", target: "Claim this lead", value: "" }],
      { totalAppearMs: 0 }
    );

    expect(checks[0].state).toBe("absent");
  });

  it("reports a present-but-inert control as blocked, not absent", async () => {
    // The distinction matters to the owner: "blocked" is normal for a button
    // that wakes up once something above it is filled in, while "absent" means
    // the selector is wrong.
    const { page } = makeStubPage({ enabled: [false] });

    const checks = await checkActions(page, [
      { kind: "click_selector", target: "button.submit", value: "" }
    ]);

    expect(checks[0].state).toBe("blocked");
  });

  it("treats a control that never becomes visible as absent", async () => {
    const { page } = makeStubPage({ invisible: true });

    const checks = await checkActions(page, [
      { kind: "click_selector", target: "button.submit", value: "" }
    ]);

    expect(checks[0].state).toBe("absent");
  });

  it("reaches the same verdict the while-present loop acts on", async () => {
    // probeLocator is shared with probeClickable on purpose: a check that
    // judged actionability differently from the thing it predicts would be
    // worse than no check.
    const { page } = makeStubPage({ enabled: [false] });

    const [check] = await checkActions(page, [
      { kind: "click_text_while_present", target: "Next", value: "" }
    ]);
    // Same state the loop reads before refusing to call this a finished wizard.
    expect(check.state).toBe("blocked");
    await expect(runAction(page, { kind: "click_text_while_present", target: "Next", value: "" }))
      .rejects.toThrow("never became clickable");
  });

  it("checks every action rather than stopping at the first miss", async () => {
    // A run stops at the first failure; a check must not, or fixing one
    // selector only reveals the next one.
    const { page } = makeStubPage({ count: 0 });

    const checks = await checkActions(
      page,
      [
        { kind: "click_text", target: "A", value: "" },
        { kind: "click_text", target: "B", value: "" },
        { kind: "click_text", target: "C", value: "" }
      ],
      { totalAppearMs: 100 }
    );

    expect(checks.map((c) => c.target)).toEqual(["A", "B", "C"]);
  });

  it("shares ONE appear budget across the sequence instead of paying it per action", async () => {
    // Without this the worst case is 15 x CLICK_TEXT_APPEAR_MS, and the whole
    // dry run is a single response behind a Cloudflare Tunnel with a ~100s
    // ceiling. The owner would get an unexplained 524 from the button whose
    // job is to explain failures.
    const { page } = makeStubPage({ count: 0 });
    const started = Date.now();

    const checks = await checkActions(
      page,
      Array.from({ length: 8 }, (_, i) => ({
        kind: "click_text",
        target: `T${i}`,
        value: ""
      })),
      { totalAppearMs: 200 }
    );

    expect(checks).toHaveLength(8);
    expect(checks.every((c) => c.state === "absent")).toBe(true);
    // Eight actions, one budget: nowhere near 8 x the per-action timeout.
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("still resolves a control that IS present after the budget is spent", async () => {
    // Losing the grace period must not turn a working action into a miss: the
    // immediate resolution pass still runs for every action.
    const { page } = makeStubPage({ enabled: [true] });

    const checks = await checkActions(
      page,
      [
        { kind: "click_text", target: "A", value: "" },
        { kind: "click_text", target: "B", value: "" }
      ],
      { totalAppearMs: 0 }
    );

    expect(checks.map((c) => c.state)).toEqual(["ready", "ready"]);
  });

  it("reports a malformed selector with the reason instead of throwing", async () => {
    const page = {
      locator: () => {
        throw new Error("Unexpected token while parsing selector");
      }
    };

    const checks = await checkActions(page, [
      { kind: "click_selector", target: "button[", value: "" }
    ]);

    expect(checks[0].state).toBe("absent");
    expect(checks[0].detail).toContain("selector");
  });

  it("says when a dropdown exists but does not offer the chosen option", async () => {
    const optionLocator = {
      evaluateAll: async () => [
        { label: "New", value: "new" },
        { label: "Spoke with them", value: "spoke" }
      ]
    };
    const page = {
      locator: () => ({
        first: () => ({
          waitFor: async () => {},
          isEnabled: async () => true,
          locator: () => optionLocator
        })
      })
    };

    const checks = await checkActions(page, [
      { kind: "select_option", target: "select[name=stage]", value: "Under contract" }
    ]);

    expect(checks[0]).toMatchObject({
      state: "missing_option",
      options: ["New", "Spoke with them"]
    });
  });

  it("accepts an option matched by its value or by a partial label", async () => {
    const make = (wanted: string) => {
      const optionLocator = {
        evaluateAll: async () => [{ label: "Spoke with them", value: "spoke" }]
      };
      const page = {
        locator: () => ({
          first: () => ({
            waitFor: async () => {},
            isEnabled: async () => true,
            locator: () => optionLocator
          })
        })
      };
      return checkActions(page, [
        { kind: "select_option", target: "select[name=stage]", value: wanted }
      ]);
    };

    expect((await make("spoke"))[0].state).toBe("ready");
    expect((await make("Spoke"))[0].state).toBe("ready");
    expect((await make("SPOKE WITH THEM"))[0].state).toBe("ready");
  });

  it("does not claim a custom dropdown is missing an option it cannot enumerate", async () => {
    // A div-based combobox is a real pattern; reporting it as broken would
    // send an owner rewriting a step that works.
    const page = {
      locator: () => ({
        first: () => ({
          waitFor: async () => {},
          isEnabled: async () => true,
          locator: () => ({
            evaluateAll: async () => {
              throw new Error("not a select");
            }
          })
        })
      })
    };

    const checks = await checkActions(page, [
      { kind: "select_option", target: "div[role=combobox]", value: "Anything" }
    ]);

    expect(checks[0].state).toBe("ready");
  });
});

describe("the dry run cannot perform actions", () => {
  it("the check responder never reaches the action engine", () => {
    // Structural, not a flag: server.mjs routes checkOnly to its own responder.
    // If that body ever grows a performActions call, a dry run silently starts
    // clicking on a live portal, and no unit test with a stub page would see it.
    const serverSrc = readFileSync(
      new URL("../vps/aiflow-render/server.mjs", import.meta.url),
      "utf8"
    );
    const start = serverSrc.indexOf("async function respondWithActionChecks(");
    expect(start).toBeGreaterThan(-1);
    const body = serverSrc.slice(start, serverSrc.indexOf("\nasync function", start + 10));
    for (const forbidden of ["performActions", "performForEach", "waitForExpectedText"]) {
      expect(body, `respondWithActionChecks must not call ${forbidden}`).not.toContain(forbidden);
    }
  });

  it("gives the dry run its own path, so an un-redeployed box 404s instead of clicking", () => {
    // The deployment gap is real: the app ships on merge, this sidecar only on
    // a manual per-tenant redeploy. An old box ignores an unknown checkOnly
    // flag and falls through to performActions, so the path is what makes the
    // window safe.
    const serverSrc = readFileSync(
      new URL("../vps/aiflow-render/server.mjs", import.meta.url),
      "utf8"
    );
    expect(serverSrc).toContain('app.post("/check-actions"');
    // And it FORCES the mode rather than defaulting it, so a request that
    // arrives on that path cannot perform actions however it was shaped.
    const start = serverSrc.indexOf('app.post("/check-actions"');
    expect(serverSrc.slice(start, start + 300)).toContain("checkOnly: true");
  });

  it("refuses checkOnly without actions, and alongside forEachLink", () => {
    const serverSrc = readFileSync(
      new URL("../vps/aiflow-render/server.mjs", import.meta.url),
      "utf8"
    );
    expect(serverSrc).toContain("if (checkOnly && (!actions || forEachLink))");
  });
});

/**
 * Optional select_option (2026-08-19): Clever renders a REQUIRED
 * "How would you classify this customer?" select on a SUBSET of update
 * modals. A sweep that never answers it times out on Submit for those cards
 * (6 distinct cards in run 5f6b1075); one that always answers it would fail
 * every card without the control. `optional: true` answers it where it
 * exists and skips it where it does not.
 */
describe("optional select_option", () => {
  function selectStubPage(opts: { attached: boolean }) {
    const calls = { selected: [] as unknown[], waited: 0 };
    const locator = {
      first: () => locator,
      waitFor: async () => {
        calls.waited++;
        if (!opts.attached) throw new Error("waiting for locator to be attached");
      },
      selectOption: async (v: unknown) => {
        calls.selected.push(v);
      }
    };
    return { page: { locator: () => locator }, calls };
  }

  it("parseActions carries optional through on select_option only", () => {
    const parsed = parseActions([
      { kind: "select_option", target: "select#x", value: "A", optional: true },
      { kind: "click_text", target: "Submit Update", optional: true },
      { kind: "select_option", target: "select#y", value: "B" }
    ]);
    expect(parsed).toEqual([
      { kind: "select_option", target: "select#x", value: "A", optional: true },
      // Ignored on any other kind, so an older flow row or a hand-crafted
      // request cannot make a click skippable.
      { kind: "click_text", target: "Submit Update", value: "", optional: false },
      { kind: "select_option", target: "select#y", value: "B", optional: false }
    ]);
  });

  it("skips an optional select whose target is not on the page", async () => {
    const { page, calls } = selectStubPage({ attached: false });
    await runAction(page as never, {
      kind: "select_option",
      target: 'select[id="How would you classify this customer?"]',
      value: "Active/progressing",
      optional: true
    });
    expect(calls.selected).toEqual([]);
    expect(calls.waited).toBe(1);
  });

  it("answers the select when it is present", async () => {
    const { page, calls } = selectStubPage({ attached: true });
    await runAction(page as never, {
      kind: "select_option",
      target: 'select[id="How would you classify this customer?"]',
      value: "Active/progressing",
      optional: true
    });
    expect(calls.selected).toEqual([{ label: "Active/progressing" }]);
  });

  it("a NON-optional select on an absent target still fails loudly", async () => {
    const failing = {
      first: () => failing,
      waitFor: async () => {
        throw new Error("waiting for locator to be attached");
      },
      selectOption: async () => {
        throw new Error("selectOption: Timeout 10000ms exceeded.");
      }
    };
    await expect(
      runAction({ locator: () => failing } as never, {
        kind: "select_option",
        target: "select#gone",
        value: "A"
      })
    ).rejects.toThrow(/Timeout/);
  });

  it("optionalTargetPresent answers both ways", async () => {
    const { page: there } = selectStubPage({ attached: true });
    const { page: gone } = selectStubPage({ attached: false });
    expect(await optionalTargetPresent(there as never, "select#x", 10)).toBe(true);
    expect(await optionalTargetPresent(gone as never, "select#x", 10)).toBe(false);
  });
});

const REFERRAL_ROW = {
  kind: "click_selector",
  target:
    '[data-test="referralsList-row"]:has([data-test="referralsList-rowClientName"]:has-text("Ronald"))',
  value: ""
};

function rowTimeout(): Error {
  return new Error("locator.click: Timeout 10000ms exceeded.");
}

function makeReferralPage(opts: {
  clickErrors?: Array<Error | undefined>;
  alwaysError?: Error;
  diag?: { failedRequests?: string[] };
  noReload?: boolean;
}) {
  const reloads: Array<{ waitUntil?: string; timeout?: number }> = [];
  const gotos: Array<{ url: string; waitUntil?: string; timeout?: number }> = [];
  const loadStates: string[] = [];
  let clicks = 0;
  const errors = [...(opts.clickErrors ?? [])];
  const locator = {
    first: () => locator,
    click: async () => {
      clicks += 1;
      if (opts.alwaysError) throw opts.alwaysError;
      const err = errors.length > 0 ? errors.shift() : undefined;
      if (err) throw err;
    }
  };
  const page: {
    locator: () => typeof locator;
    evaluate: () => Promise<string>;
    waitForLoadState: (state: string) => Promise<void>;
    waitForTimeout: () => Promise<void>;
    reload?: (nav?: { waitUntil?: string; timeout?: number }) => Promise<void>;
    goto: (url: string, nav?: { waitUntil?: string; timeout?: number }) => Promise<void>;
    url: () => string;
    __diag?: { failedRequests?: string[] };
  } = {
    locator: () => locator,
    evaluate: async () => "",
    waitForLoadState: async (state: string) => {
      loadStates.push(state);
    },
    waitForTimeout: async () => {},
    reload: async (nav) => {
      reloads.push(nav ?? {});
    },
    goto: async (url: string, nav) => {
      gotos.push({ url, ...nav });
    },
    url: () => "https://agent.homelight.com/referrals/page/1",
    __diag: opts.diag
  };
  if (opts.noReload) delete page.reload;
  return { page, reloads, gotos, loadStates, clicks: () => clicks };
}

describe("HomeLight referrals row recovery", () => {
  it("reloads after a row click timeout and does not open the referral URL", async () => {
    const { page, reloads, gotos, loadStates } = makeReferralPage({ clickErrors: [rowTimeout()] });
    const acted = await performActions(page, [REFERRAL_ROW]);
    expect(acted.error).toBeUndefined();
    expect(acted.completed).toBe(1);
    expect(acted.recovery).toEqual({ via: "reload_after_timeout" });
    expect(reloads).toEqual([{ waitUntil: "domcontentloaded", timeout: 8000 }]);
    expect(gotos).toEqual([]);
    expect(loadStates).toEqual(["networkidle"]);
  });

  it("names a stale Next.js manifest when the row click times out on a 404", async () => {
    const { page, reloads, gotos, loadStates } = makeReferralPage({
      clickErrors: [rowTimeout()],
      diag: {
        failedRequests: [
          "HTTP 404 GET https://agent.homelight.com/_next/static/abc/_buildManifest.js"
        ]
      }
    });
    const acted = await performActions(page, [REFERRAL_ROW]);
    expect(acted.completed).toBe(1);
    expect(acted.recovery).toEqual({ via: "reload_after_build_manifest" });
    expect(reloads).toEqual([{ waitUntil: "domcontentloaded", timeout: 8000 }]);
    expect(gotos).toEqual([]);
    expect(loadStates).toEqual(["networkidle"]);
  });

  it("opens the referral URL when every row click fails", async () => {
    const { page, reloads, gotos, loadStates } = makeReferralPage({ alwaysError: rowTimeout() });
    const acted = await performActions(page, [REFERRAL_ROW], { referralId: "15525971" });
    expect(acted.error).toBeUndefined();
    expect(acted.completed).toBe(1);
    expect(acted.recovery).toEqual({ via: "direct_referral_url" });
    expect(reloads).toHaveLength(1);
    expect(gotos).toEqual([
      {
        url: "https://agent.homelight.com/referrals/page/1?referralId=15525971",
        waitUntil: "domcontentloaded",
        timeout: 8000
      }
    ]);
    expect(loadStates).toEqual(["networkidle"]);
    expect(referralDetailUrl("15525971")).toBe(
      "https://agent.homelight.com/referrals/page/1?referralId=15525971"
    );
  });

  it("does not reload when the row click succeeds, even if a manifest 404 was logged", async () => {
    const { page, reloads, gotos } = makeReferralPage({
      diag: {
        failedRequests: [
          "HTTP 404 GET https://agent.homelight.com/_next/static/abc/_buildManifest.js"
        ]
      }
    });
    const acted = await performActions(page, [REFERRAL_ROW]);
    expect(acted.completed).toBe(1);
    expect(acted.recovery).toBeUndefined();
    expect(reloads).toEqual([]);
    expect(gotos).toEqual([]);
  });

  it("hard-navigates the current page only when reload is unavailable", async () => {
    const { page, reloads, gotos } = makeReferralPage({
      noReload: true,
      clickErrors: [rowTimeout()]
    });
    const acted = await performActions(page, [REFERRAL_ROW]);
    expect(acted.error).toBeUndefined();
    expect(acted.recovery).toEqual({ via: "hard_navigation" });
    expect(reloads).toEqual([]);
    expect(gotos).toEqual([
      {
        url: "https://agent.homelight.com/referrals/page/1",
        waitUntil: "domcontentloaded",
        timeout: 8000
      }
    ]);
  });

  it("does not reload a timeout on a control that is not the referrals row", async () => {
    const { page, reloads, gotos } = makeReferralPage({ alwaysError: rowTimeout() });
    const acted = await performActions(page, [
      { kind: "click_selector", target: "[data-test='submit-claim-referral']", value: "" }
    ]);
    expect(acted.completed).toBe(0);
    expect(acted.error).toContain("Timeout 10000ms exceeded");
    expect(reloads).toEqual([]);
    expect(gotos).toEqual([]);
    expect(referralIdFromRequest(15525971)).toBe("15525971");
    expect(referralIdFromRequest("nope")).toBe("");
    expect(referralIdFromRequest(undefined)).toBe("");
  });
});

const NAV_SELECTOR =
  'nav[data-test="navbar"] a[href="/referrals"], nav[data-test="navbar"] a[href^="/referrals/page/"]';

const CONTACT_BROWSE = [
  { kind: "click_selector", target: NAV_SELECTOR, value: "" },
  REFERRAL_ROW,
  { kind: "click_text", target: "Contact Details", value: "" }
];

const RONALD_VCARD = [
  "BEGIN:VCARD",
  "VERSION:3.0",
  "N:Hatch;Ronald;;;",
  "FN:Ronald Hatch",
  "TEL;TYPE=WORK:(602) 555-0100",
  "TEL;TYPE=CELL:(480) 772-6817",
  "EMAIL:ronaldphatch@ex",
  " ample.com",
  "ADR;TYPE=HOME:;;22787 S 221ST PL;QUEEN CREEK;Arizona;85142;United States",
  "END:VCARD"
].join("\n");

const CLAIMED_ON_TEAM =
  "Ronald Hatch was already claimed by Amy Laidlaw on your team\n" +
  "Go back to my dashboard\n" +
  "$614,274\n" +
  "85142 AZ\n" +
  "Single Family Home";

const DATA_VCARD_HREF = `data:text/vcard,${encodeURIComponent(RONALD_VCARD)}`;

function contactCardStub(opts: {
  text: string;
  links?: Array<{ href?: string; type?: string; download?: string }>;
  linksAfterCard?: Array<{ href?: string; type?: string; download?: string }>;
  textAfterCard?: string;
  download?: string;
  present?: string[];
  failFirstDetails?: boolean;
  detailsThrows?: boolean;
  navThrows?: boolean;
  rowThrows?: boolean;
}) {
  const clicks: string[] = [];
  const appended: string[] = [];
  const gotos: string[] = [];
  const downloadWaits: number[] = [];
  let cardClicked = false;
  let detailsClicks = 0;
  const present = new Set(
    opts.present ?? ["Go back to my dashboard", "Contact Details", "Contact card", "Referrals"]
  );

  function named(label: string) {
    const loc = {
      first: () => loc,
      or: () => loc,
      and: () => loc,
      count: async () => (present.has(label) ? 1 : 0),
      click: async () => {
        if (label === "Contact Details" && (opts.detailsThrows || opts.failFirstDetails)) {
          detailsClicks += 1;
          if (opts.detailsThrows || detailsClicks === 1) {
            throw new Error("no matching control on the page");
          }
        }
        clicks.push(`text:${label}`);
        if (label === "Contact card") cardClicked = true;
      }
    };
    return loc;
  }

  const page = {
    getByRole: (_role: string, query?: { name?: string }) => named(String(query?.name ?? "")),
    getByText: (name: string) => named(String(name)),
    getByPlaceholder: (name: string) => named(String(name)),
    locator: (target: string) => {
      const loc = {
        first: () => loc,
        count: async () => 1,
        click: async () => {
          const isNav = target.includes("/referrals") && !target.includes("referralsList-row");
          const isRow = target.includes("referralsList-row");
          if (opts.navThrows && isNav) throw new Error("nav missing");
          if (opts.rowThrows && isRow) throw new Error("row missing");
          clicks.push(`selector:${target}`);
        }
      };
      return loc;
    },
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    waitForEvent: async (_event: string, eventOpts?: { timeout?: number }) => {
      if (typeof eventOpts?.timeout === "number") downloadWaits.push(eventOpts.timeout);
      if (!opts.download) return null;
      return {
        createReadStream: async () =>
          (async function* () {
            yield Buffer.from(opts.download ?? "");
          })()
      };
    },
    evaluate: async (_fn: unknown, arg?: unknown) => {
      if (arg === "homelight-contact-card-read") {
        const links = cardClicked ? (opts.linksAfterCard ?? opts.links ?? []) : (opts.links ?? []);
        const text = cardClicked ? (opts.textAfterCard ?? opts.text) : opts.text;
        return { text, links };
      }
      if (arg && typeof arg === "object" && (arg as { mode?: string }).mode === "append") {
        appended.push(String((arg as { block?: string }).block ?? ""));
        return true;
      }
      return "";
    },
    goto: async (url: string) => {
      gotos.push(url);
    },
    url: () => "https://agent.homelight.com/referrals/page/1"
  };
  return { page, clicks, appended, gotos, downloadWaits };
}

describe("HomeLight already-claimed contact card", () => {
  it("parses the contact card vCard, including a folded email and the cell number", () => {
    expect(isVCardResource(DATA_VCARD_HREF, "", "")).toBe(true);
    expect(isVCardResource("https://agent.homelight.com/card.vcf", "", "card.vcf")).toBe(true);
    expect(isVCardResource("https://agent.homelight.com/logo.png", "image/png", "")).toBe(false);
    const card = parseVCard(vcardFromDataHref(DATA_VCARD_HREF));
    expect(card).toMatchObject({
      name: "Ronald Hatch",
      phone: "(480) 772-6817",
      email: "ronaldphatch@example.com"
    });
    expect(card?.address).toContain("22787 S 221ST PL");
    expect(card?.address).toContain("QUEEN CREEK");
    expect(card?.address).toContain("85142");
    expect(contactCardBlock(card)).toBe(
      [
        "Contact Details",
        "Phone: (480) 772-6817",
        "Email: ronaldphatch@example.com",
        `Address: ${card?.address}`
      ].join("\n")
    );
    expect(parseVCard("not a card")).toBeNull();
    expect(vcardFromDataHref("https://agent.homelight.com/card.vcf")).toBe("");
    const b64 = Buffer.from(RONALD_VCARD, "utf8").toString("base64");
    expect(parseVCard(vcardFromDataHref(`data:text/x-vcard;charset=utf-8;base64,${b64}`))?.phone).toBe(
      "(480) 772-6817"
    );
  });

  it("recognizes the on-your-team dialog and a real seller contact", () => {
    expect(teamAlreadyClaimedOnPage(CLAIMED_ON_TEAM)).toBe(true);
    expect(teamAlreadyClaimedOnPage("Salma was already claimed by another agent")).toBe(false);
    expect(teamAlreadyClaimedOnPage("already claimed by Amy Laidlaw")).toBe(false);
    expect(pageShowsSellerContact(CLAIMED_ON_TEAM)).toBe(false);
    expect(
      pageShowsSellerContact(
        "Phone: (480) 772-6817\nEmail: ronaldphatch@example.com\nAddress: Queen Creek, AZ 85142"
      )
    ).toBe(false);
    expect(
      pageShowsSellerContact("Phone: (480) 772-6817\nEmail: ronaldphatch@example.com\n85142 AZ")
    ).toBe(false);
    expect(
      pageShowsSellerContact(
        "Phone: (480) 772-6817\nEmail: ronaldphatch@example.com\nAddress: 22787 S 221ST PL, QUEEN CREEK, AZ 85142"
      )
    ).toBe(true);
    expect(isHomeLightContactBrowse(CONTACT_BROWSE)).toBe(true);
    expect(
      isHomeLightContactBrowse([{ kind: "click_text", target: "Call me to claim referral", value: "" }])
    ).toBe(false);
    expect(
      isHomeLightContactBrowse([{ kind: "click_text", target: "Contact Details", value: "" }])
    ).toBe(true);
    expect(
      isHomeLightContactBrowse([
        { kind: "click_text", target: "Contact Details", value: "" },
        { kind: "click_text", target: "Add note", value: "" }
      ])
    ).toBe(false);
    expect(actionsSource).not.toMatch(/navigator\.clipboard|clipboard\.readText/);
  });

  it("walks dashboard, Referrals, the row, and Contact Details, then reads the vCard", async () => {
    const { page, clicks, appended, downloadWaits } = contactCardStub({
      text: CLAIMED_ON_TEAM,
      download: RONALD_VCARD
    });
    const acted = await performActions(page, CONTACT_BROWSE, { referralId: "15525971" });
    expect(acted.error).toBeUndefined();
    expect(acted.contactCard).toEqual({ via: "vcard_download" });
    expect(clicks).toEqual([
      `selector:${NAV_SELECTOR}`,
      `selector:${REFERRAL_ROW.target}`,
      "text:Contact Details",
      "text:Go back to my dashboard",
      `selector:${NAV_SELECTOR}`,
      `selector:${REFERRAL_ROW.target}`,
      "text:Contact Details",
      "text:Contact card"
    ]);
    expect(clicks.some((click) => click === "text:Email" || click === "text:Phone")).toBe(false);
    expect(appended[0]).toContain("Phone: (480) 772-6817");
    expect(appended[0]).toContain("Email: ronaldphatch@example.com");
    expect(appended[0]).toContain("22787 S 221ST PL");
    expect(downloadWaits).toEqual([CONTACT_CARD_DOWNLOAD_MS]);
    expect(CONTACT_CARD_DOWNLOAD_MS).toBeGreaterThanOrEqual(4_500);
  });

  it("still reads the card on a retry that only has Contact Details", async () => {
    const { page, clicks, gotos, appended } = contactCardStub({
      text: CLAIMED_ON_TEAM,
      download: RONALD_VCARD
    });
    const acted = await performActions(
      page,
      [{ kind: "click_text", target: "Contact Details", value: "" }],
      { referralId: "15525971" }
    );
    expect(acted.error).toBeUndefined();
    expect(acted.contactCard).toEqual({ via: "vcard_download" });
    expect(clicks).toEqual([
      "text:Contact Details",
      "text:Go back to my dashboard",
      "text:Referrals",
      "text:Contact Details",
      "text:Contact card"
    ]);
    expect(gotos).toEqual(["https://agent.homelight.com/referrals/page/1?referralId=15525971"]);
    expect(appended[0]).toContain("(480) 772-6817");
    expect(clicks.some((click) => click === "text:Email" || click === "text:Phone")).toBe(false);
  });

  it("reads an exposed vCard href and does not click Email, Phone, or Contact card", async () => {
    const { page, clicks, appended } = contactCardStub({
      text: "Copy Contact Info\nEmail\nPhone\nContact card",
      links: [{ href: DATA_VCARD_HREF, type: "text/vcard" }]
    });
    const acted = await performActions(page, CONTACT_BROWSE);
    expect(acted.error).toBeUndefined();
    expect(acted.contactCard).toEqual({ via: "vcard_href" });
    expect(clicks).toEqual([
      `selector:${NAV_SELECTOR}`,
      `selector:${REFERRAL_ROW.target}`,
      "text:Contact Details"
    ]);
    expect(appended[0]).toContain("ronaldphatch@example.com");
  });

  it("clicks Contact card when the sheet has no vCard until that control opens", async () => {
    const { page, clicks, appended } = contactCardStub({
      text: "Copy Contact Info\nEmail\nPhone\nContact card",
      textAfterCard: RONALD_VCARD
    });
    const acted = await performActions(page, CONTACT_BROWSE);
    expect(acted.contactCard).toEqual({ via: "vcard_text" });
    expect(clicks.at(-1)).toBe("text:Contact card");
    expect(clicks.some((click) => click === "text:Email" || click === "text:Phone")).toBe(false);
    expect(clicks.some((click) => click === "text:Go back to my dashboard")).toBe(false);
    expect(appended[0]).toContain("(480) 772-6817");
  });

  it("uses the Referrals label when the navbar selector is not on the page", async () => {
    const { page, clicks } = contactCardStub({
      text: CLAIMED_ON_TEAM,
      download: RONALD_VCARD,
      navThrows: true
    });
    const acted = await performActions(page, CONTACT_BROWSE);
    expect(acted.error).toBeUndefined();
    expect(clicks).toContain("text:Referrals");
    expect(clicks).toContain("text:Go back to my dashboard");
    expect(clicks).not.toContain("text:Email");
  });

  it("opens the referral URL when the row click misses during the dashboard walk", async () => {
    const { page, gotos, clicks } = contactCardStub({
      text: CLAIMED_ON_TEAM,
      download: RONALD_VCARD,
      rowThrows: true
    });
    const acted = await performActions(page, CONTACT_BROWSE, { referralId: "15525971" });
    expect(acted.error).toBeUndefined();
    expect(gotos).toEqual(["https://agent.homelight.com/referrals/page/1?referralId=15525971"]);
    expect(clicks).toContain("text:Contact card");
  });

  it("still reads the card when Contact Details was not on the claimed dialog", async () => {
    const { page, appended } = contactCardStub({
      text: CLAIMED_ON_TEAM,
      download: RONALD_VCARD,
      failFirstDetails: true
    });
    const acted = await performActions(page, CONTACT_BROWSE);
    expect(acted.error).toBeUndefined();
    expect(acted.completed).toBe(CONTACT_BROWSE.length);
    expect(appended[0]).toContain("22787 S 221ST PL");
  });

  it("reads labeled Phone, Email, and Property Address from the desktop referral modal", () => {
    const nextLine = [
      "Ronald P Hatch",
      "Role",
      "Seller",
      "Email",
      "ronaldphatch@example.com",
      "Copy",
      "Alt email",
      "Phone",
      "(480) 772-6817",
      "Alt phone",
      "(602) 555-0199",
      "Property Address",
      "22787 S 221ST PL, QUEEN CREEK, AZ 85142",
      "Price",
      "$614,274"
    ].join("\n");
    expect(contactFactsFromPage(nextLine)).toEqual({
      phone: "(480) 772-6817",
      email: "ronaldphatch@example.com",
      address: "22787 S 221ST PL, QUEEN CREEK, AZ 85142"
    });
    expect(
      contactFactsFromPage(
        [
          "Phone: (480) 772-6817",
          "Email: ronaldphatch@example.com",
          "Address: 22787 S 221ST PL, QUEEN CREEK, AZ 85142"
        ].join("\n")
      )
    ).toEqual({
      phone: "(480) 772-6817",
      email: "ronaldphatch@example.com",
      address: "22787 S 221ST PL, QUEEN CREEK, AZ 85142"
    });
    expect(
      contactFactsFromPage(
        [
          "Phone (480) 772-6817",
          "Email ronaldphatch@example.com Copy",
          "Property Address 22787 S 221ST PL, QUEEN CREEK, AZ 85142"
        ].join("\n")
      )?.email
    ).toBe("ronaldphatch@example.com");
    expect(
      contactFactsFromPage(
        "Phone: (480) 772-6817\nEmail: ronaldphatch@example.com\nAddress: Queen Creek, AZ 85142"
      )
    ).toBeNull();
    expect(
      contactFactsFromPage(
        "(480) 772-6817\nronaldphatch@example.com\n22787 S 221ST PL, QUEEN CREEK, AZ 85142"
      )
    ).toBeNull();
  });

  it("keeps the open referral modal when Contact Details is not on the page", async () => {
    const modal = [
      "Ronald P Hatch",
      "Email",
      "ronaldphatch@example.com",
      "Copy",
      "Phone",
      "(480) 772-6817",
      "Property Address",
      "22787 S 221ST PL, QUEEN CREEK, AZ 85142",
      "Price",
      "$614,274"
    ].join("\n");
    const { page, clicks, appended, gotos } = contactCardStub({
      text: modal,
      detailsThrows: true,
      download: RONALD_VCARD
    });
    const acted = await performActions(page, CONTACT_BROWSE, { referralId: "15525971" });
    expect(acted.error).toBeUndefined();
    expect(acted.contactCard).toEqual({ via: "page_text" });
    expect(acted.completed).toBe(CONTACT_BROWSE.length);
    expect(appended[0]).toContain("Phone: (480) 772-6817");
    expect(appended[0]).toContain("Email: ronaldphatch@example.com");
    expect(appended[0]).toContain("22787 S 221ST PL");
    expect(clicks).toEqual([`selector:${NAV_SELECTOR}`, `selector:${REFERRAL_ROW.target}`]);
    expect(gotos).toEqual([]);
    expect(
      clicks.some((click) =>
        ["text:Email", "text:Phone", "text:Copy", "text:Contact card", "text:Go back to my dashboard"].includes(
          click
        )
      )
    ).toBe(false);
  });

  it("keeps the modal on a retry that only clicks Contact Details", async () => {
    const { page, clicks, gotos, appended } = contactCardStub({
      text: [
        "Phone: (480) 772-6817",
        "Email: ronaldphatch@example.com",
        "Property Address: 22787 S 221ST PL, QUEEN CREEK, AZ 85142"
      ].join("\n"),
      detailsThrows: true
    });
    const acted = await performActions(
      page,
      [{ kind: "click_text", target: "Contact Details", value: "" }],
      { referralId: "15525971" }
    );
    expect(acted.error).toBeUndefined();
    expect(acted.contactCard).toEqual({ via: "page_text" });
    expect(gotos).toEqual([]);
    expect(clicks).toEqual([]);
    expect(appended[0]).toContain("22787 S 221ST PL");
    expect(clicks).not.toContain("text:Go back to my dashboard");
  });

  it("does not keep a visible contact when the row click failed", async () => {
    const { page, appended, clicks } = contactCardStub({
      text: [
        "Phone: (480) 772-6817",
        "Email: ronaldphatch@example.com",
        "Property Address: 22787 S 221ST PL, QUEEN CREEK, AZ 85142"
      ].join("\n"),
      rowThrows: true,
      download: RONALD_VCARD
    });
    const acted = await performActions(page, CONTACT_BROWSE, { referralId: "15525971" });
    expect(acted.error).toContain("row missing");
    expect(acted.contactCard).toBeUndefined();
    expect(appended).toEqual([]);
    expect(clicks).not.toContain("text:Contact card");
    expect(clicks).not.toContain("text:Go back to my dashboard");
  });

  it("leaves a page that already shows phone, email, and street alone", async () => {
    const { page, clicks, appended } = contactCardStub({
      text: "Phone: (480) 772-6817\nEmail: ronaldphatch@example.com\nAddress: 22787 S 221ST PL, QUEEN CREEK, AZ 85142"
    });
    const acted = await performActions(page, CONTACT_BROWSE);
    expect(acted.contactCard).toBeUndefined();
    expect(appended).toEqual([]);
    expect(clicks).toEqual([
      `selector:${NAV_SELECTOR}`,
      `selector:${REFERRAL_ROW.target}`,
      "text:Contact Details"
    ]);
  });

  it("does not walk the dashboard for a claim click or a rival already-claimed line", async () => {
    const claim = contactCardStub({ text: CLAIMED_ON_TEAM, download: RONALD_VCARD });
    const claimed = await performActions(claim.page, [
      { kind: "click_selector", target: "[data-test='submit-claim-referral']", value: "" }
    ]);
    expect(claimed.contactCard).toBeUndefined();
    expect(claim.clicks).toEqual(["selector:[data-test='submit-claim-referral']"]);
    expect(claim.appended).toEqual([]);

    const rival = contactCardStub({
      text: "Salma was already claimed by another agent",
      download: RONALD_VCARD
    });
    const acted = await performActions(rival.page, CONTACT_BROWSE);
    expect(rival.clicks).not.toContain("text:Go back to my dashboard");
    expect(rival.clicks).toContain("text:Contact card");
    expect(acted.contactCard).toEqual({ via: "vcard_download" });
  });

  it("keeps the contact step successful when no card is on the page", async () => {
    const { page, appended } = contactCardStub({
      text: "Referrals\nRonald Hatch",
      present: ["Contact Details", "Referrals"]
    });
    const acted = await performActions(page, CONTACT_BROWSE);
    expect(acted.error).toBeUndefined();
    expect(acted.contactCard).toBeUndefined();
    expect(appended).toEqual([]);
  });
});
