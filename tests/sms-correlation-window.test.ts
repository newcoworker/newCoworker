import { describe, expect, it } from "vitest";
import { buildCorrelationMessages } from "../supabase/functions/_shared/ai_flows/correlation_window";
import {
  evaluateSmsTrigger,
  messagesInWindow
} from "../supabase/functions/_shared/ai_flows/engine";
import type {
  CorrelationMessage,
  SmsTrigger,
  TriggerContext
} from "../supabase/functions/_shared/ai_flows/types";

/**
 * The 0-minute correlation window hole (Amy Laidlaw, Nov 2026).
 *
 * The webhook persists the inbound job BEFORE evaluating triggers, so the
 * just-persisted row already carries the current text and must not be
 * appended a second time. But its created_at trails the evaluation instant
 * by the persist-then-eval gap, and messagesInWindow drops anything older
 * than nowMs minus the flow's window. With correlationWindowMinutes 0 the
 * row was dropped, the window came back empty, and contains/has_url
 * triggers never matched: 122 missed LIVE TRANSFER texts on Clever Cue
 * Text and 77 missed invites on Clever Lead - Accept. The fix stamps the
 * already-present row at the evaluation instant instead of appending.
 */

const SENDER = "+14165550001";
const NOW = 2_000_000_000_000;

function msg(text: string, atMs: number, from = SENDER): CorrelationMessage {
  return { text, from, atMs };
}

function cueTrigger(windowMinutes: number): SmsTrigger {
  return {
    channel: "sms",
    correlationWindowMinutes: windowMinutes,
    conditions: [{ type: "contains", value: "LIVE TRANSFER" }]
  };
}

function evalWith(
  loaded: CorrelationMessage[],
  currentText: string,
  trigger: SmsTrigger,
  nowMs = NOW
) {
  const correlated = buildCorrelationMessages({
    messages: loaded,
    current: { text: currentText, from: SENDER },
    nowMs
  });
  const ctx: TriggerContext = { messages: correlated, nowMs };
  return { correlated, result: evaluateSmsTrigger(trigger, ctx) };
}

describe("buildCorrelationMessages", () => {
  it("stamps the just-persisted row at nowMs instead of appending a duplicate", () => {
    const loaded = [msg("LIVE TRANSFER: Jane Seller", NOW - 250)];
    const out = buildCorrelationMessages({
      messages: loaded,
      current: { text: "LIVE TRANSFER: Jane Seller", from: SENDER },
      nowMs: NOW
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({ text: "LIVE TRANSFER: Jane Seller", from: SENDER, atMs: NOW });
    expect(loaded[0].atMs).toBe(NOW - 250);
  });

  it("appends the current message when the last row has different text", () => {
    const loaded = [msg("hello", NOW - 30_000)];
    const out = buildCorrelationMessages({
      messages: loaded,
      current: { text: "LIVE TRANSFER: Jane Seller", from: SENDER },
      nowMs: NOW
    });
    expect(out).toEqual([
      { text: "hello", from: SENDER, atMs: NOW - 30_000 },
      { text: "LIVE TRANSFER: Jane Seller", from: SENDER, atMs: NOW }
    ]);
  });

  it("appends when no rows were loaded", () => {
    const out = buildCorrelationMessages({
      messages: [],
      current: { text: "LIVE TRANSFER: Jane Seller", from: SENDER },
      nowMs: NOW
    });
    expect(out).toEqual([{ text: "LIVE TRANSFER: Jane Seller", from: SENDER, atMs: NOW }]);
  });

  it("stamps the sender's last message even when another sender spoke after it", () => {
    const loaded = [
      msg("LIVE TRANSFER: Jane Seller", NOW - 250),
      msg("unrelated", NOW - 100, "+14165550002")
    ];
    const out = buildCorrelationMessages({
      messages: loaded,
      current: { text: "LIVE TRANSFER: Jane Seller", from: SENDER },
      nowMs: NOW
    });
    expect(out).toHaveLength(2);
    expect(out[0].atMs).toBe(NOW);
    expect(out[1]).toEqual({ text: "unrelated", from: "+14165550002", atMs: NOW - 100 });
  });

  it("does not mutate the input array or its messages", () => {
    const loaded = [msg("LIVE TRANSFER: Jane Seller", NOW - 250)];
    const snapshot = loaded.map((m) => ({ ...m }));
    buildCorrelationMessages({
      messages: loaded,
      current: { text: "LIVE TRANSFER: Jane Seller", from: SENDER },
      nowMs: NOW
    });
    expect(loaded).toEqual(snapshot);
  });
});

describe("0-minute window after persist-before-eval", () => {
  it("matches a persisted LIVE TRANSFER row at window 0, windowText is only the current body", () => {
    const { correlated, result } = evalWith(
      [msg("LIVE TRANSFER: Jane Seller, 602-555-0100", NOW - 250)],
      "LIVE TRANSFER: Jane Seller, 602-555-0100",
      cueTrigger(0)
    );
    expect(correlated).toHaveLength(1);
    expect(result.matched).toBe(true);
    expect(result.windowText).toBe("LIVE TRANSFER: Jane Seller, 602-555-0100");
  });

  it("without the stamp the same row is dropped at window 0 (the bug)", () => {
    const ctx: TriggerContext = {
      messages: [msg("LIVE TRANSFER: Jane Seller, 602-555-0100", NOW - 250)],
      nowMs: NOW
    };
    expect(evaluateSmsTrigger(cueTrigger(0), ctx).matched).toBe(false);
  });

  it("excludes a prior different SMS 30s earlier at window 0", () => {
    const { result } = evalWith(
      [
        msg("New referral lead for you", NOW - 30_000),
        msg("LIVE TRANSFER: Jane Seller, 602-555-0100", NOW - 250)
      ],
      "LIVE TRANSFER: Jane Seller, 602-555-0100",
      cueTrigger(0)
    );
    expect(result.matched).toBe(true);
    expect(result.windowText).toBe("LIVE TRANSFER: Jane Seller, 602-555-0100");
    expect(result.windowText).not.toContain("New referral lead");
  });

  it("a keyword-less follow-up does not match even with a prior LIVE TRANSFER in jobs", () => {
    const { correlated, result } = evalWith(
      [
        msg("LIVE TRANSFER: Jane Seller, 602-555-0100", NOW - 30_000),
        msg("ok thanks", NOW - 250)
      ],
      "ok thanks",
      cueTrigger(0)
    );
    expect(correlated).toHaveLength(2);
    expect(result.matched).toBe(false);
    expect(result.windowText).toBe("ok thanks");
  });

  it("15-minute HomeLight text-then-link still correlates without double count", () => {
    const intro = "New HomeLight Warm Transfer: John Buyer, 602-555-0100";
    const link = "View details https://hmlt.co/abc123";
    const trigger: SmsTrigger = {
      channel: "sms",
      correlationWindowMinutes: 15,
      conditions: [
        { type: "contains", value: "New HomeLight" },
        { type: "has_url" }
      ]
    };
    const { correlated, result } = evalWith(
      [msg(intro, NOW - 14 * 60_000), msg(link, NOW - 250)],
      link,
      trigger
    );
    expect(correlated).toHaveLength(2);
    expect(result.matched).toBe(true);
    expect(result.url).toBe("https://hmlt.co/abc123");
    expect(result.windowText).toBe(`${intro}\n${link}`);
    expect(result.windowText.split(intro).length - 1).toBe(1);
    expect(result.windowText.split(link).length - 1).toBe(1);
  });
});

describe("messagesInWindow at window 0", () => {
  it("keeps a message at nowMs, drops one 1ms earlier, keeps a future one", () => {
    const ctx: TriggerContext = {
      nowMs: NOW,
      messages: [
        msg("stale", NOW - 1),
        msg("current", NOW),
        msg("future", NOW + 60_000)
      ]
    };
    expect(messagesInWindow(ctx, 0).map((m) => m.text)).toEqual(["current", "future"]);
  });
});
