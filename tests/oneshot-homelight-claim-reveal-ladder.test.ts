import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAiFlowDefinition } from "@/lib/ai-flows/schema";
import { evaluateStepCondition } from "../supabase/functions/_shared/ai_flows/engine";
import { findStep, type Definition, type Step } from "../scripts/oneshot/homelight-text-claim-details-definition";
import {
  ALREADY_CLAIMED_DIALOG,
  CARD_STATUS_DESCRIPTION,
  CLAIM_BUTTON,
  CLAIM_WHEN,
  DO_NOT_REQUEUE_RUN_ID,
  EMAIL_STATUS_DESCRIPTION,
  GO_ARM_ID,
  INSERT_AFTER_ID,
  LADDER_ID,
  LOST_ARM_ID,
  MAIL_LOOKBACK_MINUTES,
  NEVER_MESSAGE,
  REPLACED_TRUNK_IDS,
  REVEAL_MESSAGE,
  RUNG_COUNT,
  RUNG_SLEEP_MINUTES,
  patchDefinition,
  statusVar,
  unsafeResumeIds
} from "../scripts/oneshot/homelight-claim-reveal-ladder-definition";

/**
 * homelight-claim-reveal-ladder.ts.
 *
 * Four sequential reveal rungs replace the email-only late, late2, and
 * late_unclaimed ladders so a seller phone pages the team once, with the
 * contact-card screenshot, and not three times.
 */

// The live fixture lives in newcoworker/newCoworker-private, mounted at
// .nc-private and reached through the tests/fixtures symlink. CI checks out
// the public repo without the private submodule, so the symlink dangles and
// the file is absent; skip there and run wherever it is populated.
const LIVE_FIXTURE = join(__dirname, "fixtures", "homelight-referral-live-2026-10-13.json");

function liveDefinition(): Definition {
  return JSON.parse(
    readFileSync(LIVE_FIXTURE, "utf8")
  ) as Definition;
}

function byId(def: Definition, id: string): Step {
  const step = findStep(def, id);
  if (!step) throw new Error(`missing ${id}`);
  return step;
}

function countSteps(steps: Step[] | undefined): number {
  let n = 0;
  for (const step of steps ?? []) {
    n += 1;
    for (const arm of step.branches ?? []) n += countSteps(arm.steps);
    n += countSteps(step.else);
  }
  return n;
}

function conditionsOn(def: Definition, varName: string): string[] {
  const hits: string[] = [];
  const walk = (steps: Step[] | undefined): void => {
    for (const step of steps ?? []) {
      const when = step.when;
      if (when?.var === varName) hits.push(`${String(step.id)} when ${JSON.stringify(when)}`);
      if (step.type === "branch") {
        for (const arm of step.branches ?? []) {
          if (arm.condition?.var === varName) {
            hits.push(`${String(arm.id)} arm ${JSON.stringify(arm.condition)}`);
          }
          walk(arm.steps);
        }
        walk(step.else);
      }
    }
  };
  walk(def.steps);
  return hits;
}

describe.skipIf(!existsSync(LIVE_FIXTURE))("homelight-claim-reveal-ladder", () => {
  it("replaces the three late ladders with one branch before the agent-report wait", () => {
    const before = liveDefinition();
    const beforeIds = (before.steps ?? []).map((s) => s.id);
    expect(beforeIds).toHaveLength(28);
    expect(beforeIds).toEqual(
      expect.arrayContaining([...REPLACED_TRUNK_IDS])
    );
    const removed = unsafeResumeIds(before);
    expect(removed).toEqual(
      expect.arrayContaining([
        "late",
        "late_lead_sms",
        "late2",
        "late2_portal",
        "late_unclaimed",
        "late_unclaimed_alert"
      ])
    );
    expect(removed).toHaveLength(34);

    const leadSms = JSON.stringify(byId(before, "lead_sms"));
    const leadEmail = JSON.stringify(byId(before, "lead_email"));
    const beforeTotal = countSteps(before.steps);
    const edits = patchDefinition(before);
    expect(edits.length).toBeGreaterThan(0);
    expect(() => parseAiFlowDefinition(before)).not.toThrow();

    const afterIds = (before.steps ?? []).map((s) => s.id);
    expect(afterIds).toHaveLength(26);
    expect(afterIds).not.toEqual(expect.arrayContaining([...REPLACED_TRUNK_IDS]));
    const anchor = afterIds.indexOf(INSERT_AFTER_ID);
    const ladderAt = afterIds.indexOf(LADDER_ID);
    const waitAt = afterIds.indexOf("bp_wait");
    expect(INSERT_AFTER_ID).toBe("unclaimed_notice");
    expect(afterIds[anchor + 1]).toBe(LADDER_ID);
    expect(afterIds[ladderAt + 1]).toBe("bp_wait_minutes");
    expect(ladderAt).toBeLessThan(waitAt);
    expect(waitAt).toBeLessThan(afterIds.indexOf("bp_branch"));
    // 4 rungs of claim/card/mail/save/notify (20) + pacing steps (15) + two
    // nested branches + the never-found text + the report hold + the ladder.
    expect(countSteps(before.steps)).toBe(beforeTotal - removed.length + 40);
    const reportWait = byId(before, "bp_wait");
    expect(reportWait.when).toEqual({ var: "cr_report_held", notEquals: "1" });
    expect(byId(before, "cr_hold_report").saveAs).toBe("cr_report_held");
    expect(JSON.stringify(byId(before, "lead_sms"))).toBe(leadSms);
    expect(JSON.stringify(byId(before, "lead_email"))).toBe(leadEmail);
    expect(DO_NOT_REQUEUE_RUN_ID).toBe("ffa8dd0a-56e1-4cd3-b955-33a07f29b92d");
  });

  it("is idempotent: a second run finds nothing to do", () => {
    const def = liveDefinition();
    patchDefinition(def);
    expect(patchDefinition(def)).toEqual([]);
    expect(unsafeResumeIds(def)).toEqual([]);
  });

  it("gates each rung on notEquals found and never pages the team three times", () => {
    const def = liveDefinition();
    patchDefinition(def);
    const ladder = byId(def, LADDER_ID);
    expect(ladder.branches?.map((arm) => arm.id)).toEqual([LOST_ARM_ID, GO_ARM_ID]);
    expect(ladder.branches?.[0].condition).toEqual({ var: "already_claimed", equals: "yes" });
    const go = ladder.branches?.[1].condition;
    expect(go).toEqual({ var: "contact_status", notEquals: "found" });
    if (!go?.var || go.notEquals === undefined) throw new Error("rung 1 gate missing");
    const goCond = { var: go.var, notEquals: go.notEquals };
    expect(evaluateStepCondition(goCond, { vars: {} })).toBe(true);
    expect(evaluateStepCondition(goCond, { vars: { contact_status: "found" } })).toBe(false);
    expect(evaluateStepCondition(goCond, { vars: { contact_status: "missing" } })).toBe(true);

    for (let rung = 1; rung <= RUNG_COUNT; rung += 1) {
      const status = statusVar(rung);
      const sleep = byId(def, `cr${rung}_sleep`);
      const claim = byId(def, `cr${rung}_claim`);
      const card = byId(def, `cr${rung}_card`);
      const mail = byId(def, `cr${rung}_mail`);
      const notify = byId(def, `cr${rung}_notify`);
      expect(sleep.type).toBe("sleep");
      expect(sleep.minutes).toBe(RUNG_SLEEP_MINUTES);
      expect(sleep.when).toEqual({ var: "claimed_agent_phone", equals: "none" });
      const unset = byId(def, `cr${rung}_sleep_unset`);
      expect(unset.type).toBe("sleep");
      expect(unset.minutes).toBe(RUNG_SLEEP_MINUTES);
      expect(unset.when).toEqual({ var: "claimed_agent_phone", blank: true });
      const watch = byId(def, `cr${rung}_watch`);
      expect(watch.type).toBe("wait_for_reply");
      expect(watch.phoneVar).toBe("claimed_agent_phone");
      expect(watch.saveAs).toBe("agent_report");
      expect(watch.timeoutMinutes).toBe(RUNG_SLEEP_MINUTES);
      if (rung === 1) {
        expect(watch.when).toBeUndefined();
      } else {
        expect(watch.when).toEqual({ var: "agent_report", equals: "no_reply" });
        expect(byId(def, `cr${rung}_pace`).when).toEqual({
          var: "agent_report",
          notEquals: "no_reply"
        });
      }
      expect(claim.type).toBe("browse_action");
      expect(claim.when).toEqual(CLAIM_WHEN);
      expect(claim.screenshot).toBeUndefined();
      expect(claim.continueWhenText).toBeUndefined();
      expect(claim.continueWhenMissingControl).toBe(true);
      expect((claim.actions as Array<{ target?: string }>)[0]?.target).toBe(CLAIM_BUTTON);
      expect(card.screenshot).toBe(true);
      expect(card.fillOnlyEmpty).toBe(true);
      expect(card.continueWhenText).toBe(ALREADY_CLAIMED_DIALOG);
      expect(mail.fillOnlyEmpty).toBe(true);
      expect(mail.lookbackMinutes).toBe(MAIL_LOOKBACK_MINUTES);
      expect(mail.noMatchVars).toEqual({ [status]: "missing" });
      const save = byId(def, `cr${rung}_save`);
      expect(save.type).toBe("upsert_customer");
      expect(save.phoneVar).toBe("lead_phone");
      expect(save.nameVar).toBe("lead_name");
      expect(save.emailVar).toBe("lead_email");
      expect(save.when).toEqual({ var: status, equals: "found" });
      expect(notify.type).toBe("notify_lead_owner");
      expect(notify.unownedFallback).toBe("team");
      expect(notify.attachScreenshot).toBe(true);
      expect(notify.message).toBe(REVEAL_MESSAGE);
      expect(notify.when).toEqual({ var: status, equals: "found" });
      const cardStatus = (card.fields as Array<{ name?: string; description?: string }>).find(
        (f) => f.name === status
      );
      const mailStatus = (mail.fields as Array<{ name?: string; description?: string }>).find(
        (f) => f.name === status
      );
      expect(cardStatus?.description).toBe(CARD_STATUS_DESCRIPTION);
      expect(mailStatus?.description).toBe(EMAIL_STATUS_DESCRIPTION);
      expect((cardStatus?.description ?? "").length).toBeLessThanOrEqual(300);
      expect(cardStatus?.description).not.toContain("missing");
    }

    const rung2 = byId(def, "cr_rung2");
    const rung3 = byId(def, "cr_rung3");
    expect(rung2.branches?.[0].condition).toEqual({ var: "cr1_status", notEquals: "found" });
    expect(rung3.branches?.[0].condition).toEqual({ var: "cr2_status", notEquals: "found" });
    expect(byId(def, "cr4_watch").when).toEqual({ var: "agent_report", equals: "no_reply" });
    expect(byId(def, "cr4_card").when).toEqual({ var: "cr3_status", notEquals: "found" });
    expect(byId(def, "cr4_mail").when).toEqual({ var: "cr3_status", notEquals: "found" });
    const hold = byId(def, "cr_hold_report");
    expect(hold.type).toBe("math");
    expect(hold.when).toEqual({ var: "agent_report", notEquals: "no_reply" });
    expect(
      evaluateStepCondition({ var: "cr_report_held", notEquals: "1" }, { vars: {} })
    ).toBe(true);
    expect(
      evaluateStepCondition(
        { var: "cr_report_held", notEquals: "1" },
        { vars: { cr_report_held: "1" } }
      )
    ).toBe(false);
    const never = byId(def, "cr_never");
    expect(never.attachScreenshot).toBeUndefined();
    expect(never.when).toEqual({ var: "cr4_status", equals: "missing" });
    expect(never.message).toBe(NEVER_MESSAGE);
    expect(REVEAL_MESSAGE).not.toMatch(/\u2014/);
    expect(NEVER_MESSAGE).not.toMatch(/\u2014/);
    expect(evaluateStepCondition({ var: "cr1_status", notEquals: "found" }, { vars: {} })).toBe(
      true
    );
    expect(
      evaluateStepCondition({ var: "cr1_status", notEquals: "found" }, { vars: { cr1_status: "found" } })
    ).toBe(false);
  });

  it("keeps the already_claimed and contact_status readers that are not the old ladders", () => {
    const def = liveDefinition();
    patchDefinition(def);
    expect(conditionsOn(def, "already_claimed").sort()).toEqual(
      [
        "cr_lost arm {\"var\":\"already_claimed\",\"equals\":\"yes\"}",
        "hl_note_ours arm {\"var\":\"already_claimed\",\"notEquals\":\"yes\"}",
        "still_ours arm {\"var\":\"already_claimed\",\"notEquals\":\"yes\"}"
      ].sort()
    );
    const contact = conditionsOn(def, "contact_status");
    expect(contact).toEqual(
      expect.arrayContaining([
        'cr_go arm {"var":"contact_status","notEquals":"found"}',
        'lead_sms when {"var":"contact_status","equals":"found"}',
        'lead_email when {"var":"contact_status","equals":"found"}'
      ])
    );
    expect(contact.some((line) => line.startsWith("late"))).toBe(false);
  });

  it("does not tell the applier to start the Heather run again", () => {
    const source = readFileSync(
      join(__dirname, "../scripts/oneshot/homelight-claim-reveal-ladder.ts"),
      "utf8"
    );
    const definition = readFileSync(
      join(__dirname, "../scripts/oneshot/homelight-claim-reveal-ladder-definition.ts"),
      "utf8"
    );
    expect(definition).toContain(DO_NOT_REQUEUE_RUN_ID);
    expect(source).toContain("DO_NOT_REQUEUE_RUN_ID");
    expect(source).toContain("r.id === DO_NOT_REQUEUE_RUN_ID");
    expect(source.replaceAll("DO_NOT_REQUEUE_RUN_ID", "")).not.toMatch(/requeue/i);
    expect(source).toContain('edit_source: "oneshot"');
  });
});
