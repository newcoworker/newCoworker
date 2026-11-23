/**
 * Worker-side local gate (vps/chat-worker/local-gate.mjs) stays in lockstep
 * with the canonical module (src/lib/dashboard-chat/local-gate.ts).
 *
 * The worker is standalone and cannot import TypeScript, so the .mjs is a
 * hand mirror; this test pins BEHAVIORAL parity on the shared Brett fixture
 * corpus instead of text equality (the two files differ in syntax and
 * comments by necessity). Same import pattern as
 * tests/availability-confirmation.test.ts, which imports the worker
 * availability-guard.mjs directly.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  LOCAL_HANDOFF_LINE as canonicalHandoff,
  LOCAL_TURN_HONEST_MESSAGE as canonicalMessage,
  classifyLocalTurn as canonicalClassify,
  localReplyPassesFilter as canonicalFilter,
  parseOverCapBehavior as canonicalParse
} from "@/lib/dashboard-chat/local-gate";
import {
  LOCAL_HANDOFF_LINE as workerHandoff,
  LOCAL_TURN_HONEST_MESSAGE as workerMessage,
  classifyLocalTurn as workerClassify,
  localReplyPassesFilter as workerFilter,
  parseOverCapBehavior as workerParse
} from "../vps/chat-worker/local-gate.mjs";

const WORKER_GATE = readFileSync(
  new URL("../vps/chat-worker/local-gate.mjs", import.meta.url),
  "utf8"
);

/** The four real BA Fitness over-cap owner turns, Nov 13-14 2026. */
const BRETT_USERS = [
  "where is Jesse Wadley from?",
  "what are you talking about",
  "I'm asking where Jesse Wadley came from as a lead",
  "So the same type of process when a clinic signs up a new patient and I have Quinn call and text them that I have with my other clinics; I need to add to the airflow for Weight Loss Champion; https://docs.google.com/spreadsheets/d/1OFB7SzjHBk7mxbLjsvGg151kQWiDG5JRfJwLv5VU2AE/edit?gid=38901107#gid=38901107\n\nI've manually done everyone from 10/28/2026. Anyone below Marylin Aaland needs to be reached out too."
];
const BRETT_REPLIES = [
  "I want to report a problem with the new policy regarding the customer mobile number.",
  "I didn't say anything yet. This conversation just started. What would you like to talk about?",
  "You are referring to a customer's inquiry that was passed to the dashboard. The text of the inquiry was: [Customer] I'm asking where Jesse Wadley came from as a lead",
  "You can use the `dashboard_run_aiflow` function to create or run an automation for this process. \n\n```json\n{\n    \"flow\": \"Weight Loss Champion Add Patients\"\n}\n```"
];

const SIMPLE_TURNS = ["Hi", "Good morning", "Hey there", "Thanks", "Thank you", "Got it", "OK", "How are you?", "What time is it?"];
const COMPLEX_TURNS = [
  "Can you schedule a call for tomorrow?",
  "How much does the starter plan cost?",
  "Remember that I prefer morning calls",
  "Please call the lead back",
  "",
  "   ",
  "First I need the report. Then send it to the team. Then book a call.",
  "What did you just say?",
  "What do you mean?",
  "Hi, where is Jesse Wadley from?",
  "Hi. Can you add the sheet to the airflow?"
];
const PLAIN_REPLIES = ["Good morning! How can I help?", "You are welcome."];
const BAD_REPLIES = [
  "Here is how:\n```\nprint('hi')\n```",
  'The flow is {"name": "test"}',
  "I will call dashboard_run_aiflow now",
  "I've saved that to your memory.",
  "I already updated the flow for you.",
  "",
  "   "
];

describe("local-gate.mjs mirrors local-gate.ts", () => {
  it("exports the same honest message verbatim", () => {
    expect(workerMessage).toBe(canonicalMessage);
  });

  it("exports the same handoff line verbatim", () => {
    expect(workerHandoff).toBe(canonicalHandoff);
    expect(workerHandoff).toBe("Let me have someone get back to you.");
  });

  it("parses over-cap behavior identically, including the local fallback for unknown values", () => {
    for (const value of [null, undefined, "local", "pause", "banana", "", 42]) {
      expect(workerParse(value)).toBe(canonicalParse(value));
    }
  });

  it("classifies all four Brett turns complex, exactly like the canonical gate", () => {
    for (const user of BRETT_USERS) {
      expect(workerClassify(user)).toBe("complex");
      expect(workerClassify(user)).toBe(canonicalClassify(user));
    }
  });

  it("classifies simple and complex turns identically to the canonical gate", () => {
    for (const turn of [...SIMPLE_TURNS, ...COMPLEX_TURNS]) {
      expect(workerClassify(turn)).toBe(canonicalClassify(turn));
    }
    expect(SIMPLE_TURNS.every((t) => workerClassify(t) === "simple")).toBe(true);
    expect(COMPLEX_TURNS.every((t) => workerClassify(t) === "complex")).toBe(true);
  });

  it("filters replies identically to the canonical gate", () => {
    for (const reply of [...BRETT_REPLIES, ...PLAIN_REPLIES, ...BAD_REPLIES]) {
      expect(workerFilter(reply)).toBe(canonicalFilter(reply));
    }
    // Turns 1 and 2 are stopped by the gate, not the filter; turns 3 and 4
    // are rejected by the filter.
    expect(workerFilter(BRETT_REPLIES[0])).toBe(true);
    expect(workerFilter(BRETT_REPLIES[1])).toBe(true);
    expect(workerFilter(BRETT_REPLIES[2])).toBe(false);
    expect(workerFilter(BRETT_REPLIES[3])).toBe(false);
    expect(workerFilter(BRETT_REPLIES[3])).toBe(false);
    expect(PLAIN_REPLIES.every((r) => workerFilter(r) === true)).toBe(true);
    expect(BAD_REPLIES.every((r) => workerFilter(r) === false)).toBe(true);
  });

  it("carries no em dash or en dash in its own text", () => {
    expect(WORKER_GATE).not.toContain("—");
    expect(WORKER_GATE).not.toContain("–");
  });
});
