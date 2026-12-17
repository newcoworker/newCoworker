import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { planStep, type StepScope } from "../supabase/functions/_shared/ai_flows/steps";
import type { FlowStep } from "../supabase/functions/_shared/ai_flows/types";
import {
  CLEVER_ACCEPT_MARKER,
  CLEVER_ACCEPT_EXPECT_MS,
  CLEVER_ACCEPT_SETTLE_MS,
  CLEVER_ACCEPT_UNTIL_TEXT,
  CLEVER_BRIEFING_CONTINUE,
  CLEVER_BRIEFING_INTRO,
  CLEVER_TAKEN_MARKERS,
  cleverAcceptExpectTimeoutMs,
  withCleverAcceptBriefing,
  withCleverTakenMarkers
} from "../supabase/functions/_shared/ai_flows/clever_accept_briefing";

/**
 * Clever's accept click now stops on "Lead is now reserved" (step 1 of 3,
 * button "Continue"). The contact card, and the heading "You just accepted",
 * appear only after "I agree, introduce me". These tests pin the clicks the
 * planner adds, and the cases it must leave alone.
 */

const SCOPE: StepScope = { vars: { lead_url: "https://agents.example.com/c2c/invitation/1" } };

const CLAIM_CLICK = {
  kind: "click_text" as const,
  target: "Accept",
  alternateTargets: ["Claim this referral"]
};
const NEXT = { kind: "click_text_while_present" as const, target: "Next" };
const CONTINUE = {
  kind: "click_text_while_present" as const,
  target: CLEVER_BRIEFING_CONTINUE,
  appearWithinMs: CLEVER_ACCEPT_SETTLE_MS,
  untilText: CLEVER_ACCEPT_UNTIL_TEXT
};

function acceptStep(extra: Record<string, unknown> = {}): FlowStep {
  return {
    id: "accept",
    type: "browse_action",
    urlVar: "lead_url",
    expectText: "You just accepted",
    actions: [CLAIM_CLICK, NEXT],
    ...extra
  } as FlowStep;
}

describe("withCleverAcceptBriefing", () => {
  it("inserts Continue and the intro click after Next", () => {
    const actions = [CLAIM_CLICK, NEXT, { kind: "click_text", target: "Later" }];
    expect(
      withCleverAcceptBriefing({ type: "browse_action", expectText: "You just accepted" }, actions)
    ).toEqual([
      CLAIM_CLICK,
      NEXT,
      CONTINUE,
      { kind: "click_text_while_present", target: CLEVER_BRIEFING_INTRO },
      { kind: "click_text", target: "Later" }
    ]);
  });

  it("appends the briefing clicks when the page has no Next loop", () => {
    expect(
      withCleverAcceptBriefing(
        { type: "browse_action", continueWhenText: "You just accepted your referral" },
        [CLAIM_CLICK]
      )
    ).toEqual([
      CLAIM_CLICK,
      CONTINUE,
      { kind: "click_text_while_present", target: CLEVER_BRIEFING_INTRO }
    ]);
  });

  it("reads the marker from a continueWhenText list and ignores non-strings", () => {
    const actions = [NEXT];
    expect(
      withCleverAcceptBriefing(
        {
          type: "browse_action",
          continueWhenText: ["still reserved", 12, "You just accepted"] as unknown as string[]
        },
        actions
      ).map((action) => action.target)
    ).toEqual(["Next", CLEVER_BRIEFING_CONTINUE, CLEVER_BRIEFING_INTRO]);
  });

  it("inserts only the intro click after an existing Continue", () => {
    const actions = [
      NEXT,
      { kind: "click_text_while_present", target: "  continue " },
      { kind: "click_text", target: "Later" }
    ];
    expect(
      withCleverAcceptBriefing({ type: "browse_action", expectText: " YOU JUST ACCEPTED " }, actions)
    ).toEqual([
      NEXT,
      {
        kind: "click_text_while_present",
        target: "  continue ",
        appearWithinMs: CLEVER_ACCEPT_SETTLE_MS,
        untilText: CLEVER_ACCEPT_UNTIL_TEXT
      },
      { kind: "click_text_while_present", target: CLEVER_BRIEFING_INTRO },
      { kind: "click_text", target: "Later" }
    ]);
  });

  it("inserts only Continue when the intro click is already there", () => {
    const actions = [
      { kind: "click_text_while_present", target: "I AGREE, INTRODUCE ME" },
      NEXT
    ];
    expect(
      withCleverAcceptBriefing({ type: "browse_action", expectText: "You just accepted" }, actions)
    ).toEqual([
      { kind: "click_text_while_present", target: "I AGREE, INTRODUCE ME" },
      NEXT,
      CONTINUE
    ]);
  });

  it("stamps the wait onto a Continue that is already next to the intro click", () => {
    const actions = [
      NEXT,
      { kind: "click_text_while_present", target: CLEVER_BRIEFING_CONTINUE },
      { kind: "click_text_while_present", target: CLEVER_BRIEFING_INTRO }
    ];
    expect(
      withCleverAcceptBriefing({ type: "browse_action", expectText: "You just accepted" }, actions)
    ).toEqual([
      NEXT,
      CONTINUE,
      { kind: "click_text_while_present", target: CLEVER_BRIEFING_INTRO }
    ]);
  });

  it("returns the same action list when both briefing clicks are already present", () => {
    const actions = [
      NEXT,
      CONTINUE,
      { kind: "click_text_while_present", target: CLEVER_BRIEFING_INTRO }
    ];
    expect(
      withCleverAcceptBriefing({ type: "browse_action", expectText: "You just accepted" }, actions)
    ).toBe(actions);
  });

  it("leaves an empty action list able to grow the briefing clicks", () => {
    expect(
      withCleverAcceptBriefing({ type: "browse_action", expectText: "You just accepted" }, [])
    ).toEqual([
      CONTINUE,
      { kind: "click_text_while_present", target: CLEVER_BRIEFING_INTRO }
    ]);
  });

  it("does not touch a browse step whose success text is not the accept heading", () => {
    const actions = [NEXT];
    expect(
      withCleverAcceptBriefing({ type: "browse_action", expectText: "Update saved" }, actions)
    ).toBe(actions);
    expect(withCleverAcceptBriefing({ type: "browse_action" }, actions)).toBe(actions);
  });

  it("does not touch a list loop, or a step that is not a browse", () => {
    const actions = [NEXT];
    expect(
      withCleverAcceptBriefing(
        { type: "browse_action", expectText: "You just accepted", forEachLink: ".row a" },
        actions
      )
    ).toBe(actions);
    expect(
      withCleverAcceptBriefing({ type: "browse_extract", expectText: "You just accepted" }, actions)
    ).toBe(actions);
  });
});

describe("planStep Clever accept briefing", () => {
  it("plans the briefing clicks and still proves success with the contact-card heading", () => {
    const planned = planStep(acceptStep(), SCOPE);
    if (!planned.ok || planned.action.kind !== "browse_action") throw new Error("expected browse");
    expect(planned.action.actions).toEqual([
      { ...CLAIM_CLICK, value: "" },
      { ...NEXT, value: "" },
      { ...CONTINUE, value: "" },
      { kind: "click_text_while_present", target: CLEVER_BRIEFING_INTRO, value: "" }
    ]);
    expect(planned.action.expectText).toBe("You just accepted");
    expect(planned.action.expectText?.toLowerCase()).toContain(CLEVER_ACCEPT_MARKER);
    expect(planned.action.expectTimeoutMs).toBe(CLEVER_ACCEPT_EXPECT_MS);
    expect(CLEVER_ACCEPT_SETTLE_MS + CLEVER_ACCEPT_EXPECT_MS).toBeLessThan(50_000);
    expect(cleverAcceptExpectTimeoutMs({ type: "browse_extract" })).toBe(0);
  });

  it("does not duplicate briefing clicks the definition already stored", () => {
    const planned = planStep(
      acceptStep({
        actions: [
          CLAIM_CLICK,
          NEXT,
          CONTINUE,
          { kind: "click_text_while_present", target: CLEVER_BRIEFING_INTRO }
        ]
      }),
      SCOPE
    );
    if (!planned.ok || planned.action.kind !== "browse_action") throw new Error("expected browse");
    expect(planned.action.actions).toHaveLength(4);
  });

  it("does not add the briefing to a Next loop with a different proof", () => {
    const planned = planStep(
      {
        id: "update",
        type: "browse_action",
        urlVar: "lead_url",
        expectText: "Update saved",
        actions: [NEXT]
      } as FlowStep,
      SCOPE
    );
    if (!planned.ok || planned.action.kind !== "browse_action") throw new Error("expected browse");
    expect(planned.action.actions).toEqual([{ ...NEXT, value: "" }]);
  });
});

describe("a taken or expired Clever lead ends the run", () => {
  it("appends the 400 phrases onto a step that already skips a claimed lead", () => {
    expect(withCleverTakenMarkers("already been claimed")).toEqual([
      "already been claimed",
      ...CLEVER_TAKEN_MARKERS
    ]);
    expect(withCleverTakenMarkers(["already been claimed", "   "])).toEqual([
      "already been claimed",
      ...CLEVER_TAKEN_MARKERS
    ]);
  });

  it("leaves a list that already has every phrase", () => {
    const marker = ["already been claimed", ...CLEVER_TAKEN_MARKERS];
    expect(withCleverTakenMarkers(marker)).toBe(marker);
  });

  it("does not touch a step that is not the claimed-lead guard", () => {
    expect(withCleverTakenMarkers(undefined)).toBeUndefined();
    expect(withCleverTakenMarkers("no longer available")).toBe("no longer available");
  });

  it("plans the phrases on the accept step and on the details re-read", () => {
    const accept = planStep(
      acceptStep({ skipWhenText: ["already been claimed", "no longer available"] }),
      SCOPE
    );
    if (!accept.ok || accept.action.kind !== "browse_action") throw new Error("expected browse");
    expect(accept.action.skipWhenText).toEqual([
      "already been claimed",
      "no longer available",
      ...CLEVER_TAKEN_MARKERS
    ]);

    const reread = planStep(
      {
        id: "read_details",
        type: "browse_extract",
        urlVar: "lead_url",
        skipWhenText: "already been claimed"
      } as FlowStep,
      SCOPE
    );
    if (!reread.ok || reread.action.kind !== "browse") throw new Error("expected extract");
    expect(reread.action.skipWhenText).toEqual(["already been claimed", ...CLEVER_TAKEN_MARKERS]);
  });
});

describe("the settle migration stamps the Continue wait", () => {
  const sql = readFileSync(
    new URL(
      "../supabase/migrations/20261216110515_clever_accept_wait_for_claim.sql",
      import.meta.url
    ),
    "utf8"
  );

  it("uses the same wait and the same heading the planner sends", () => {
    expect(sql).toContain(String(CLEVER_ACCEPT_SETTLE_MS));
    expect(sql).toContain(CLEVER_ACCEPT_UNTIL_TEXT);
    expect(sql).toContain("drop function public.patch_clever_accept_settle(jsonb)");
    expect(sql).toContain("-- grants: none (patch_clever_accept_settle):");
  });

  it("the taken-lead migration names the same phrases and drops the helper", () => {
    const taken = readFileSync(
      new URL(
        "../supabase/migrations/20261217110258_clever_accept_taken_markers.sql",
        import.meta.url
      ),
      "utf8"
    );
    for (const phrase of CLEVER_TAKEN_MARKERS) expect(taken).toContain(phrase);
    expect(taken).toContain("drop function public.patch_clever_accept_taken(jsonb)");
    expect(taken).toContain("-- grants: none (patch_clever_accept_taken):");
  });
});

describe("the migration writes the same briefing clicks", () => {
  const sql = readFileSync(
    new URL(
      "../supabase/migrations/20261215110504_clever_accept_briefing_clicks.sql",
      import.meta.url
    ),
    "utf8"
  );

  it("names both buttons, the accept heading, and drops the helper", () => {
    expect(sql).toContain(CLEVER_BRIEFING_CONTINUE);
    expect(sql).toContain(CLEVER_BRIEFING_INTRO);
    expect(sql.toLowerCase()).toContain(CLEVER_ACCEPT_MARKER);
    expect(sql).toContain("drop function public.patch_clever_accept_briefing(jsonb)");
    expect(sql).toContain("-- grants: none (patch_clever_accept_briefing):");
  });
});
