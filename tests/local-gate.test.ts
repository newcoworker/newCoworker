/**
 * Local-model guardrails (src/lib/dashboard-chat/local-gate.ts).
 *
 * Fixtures are the four real BA Fitness owner turns that fell back to the
 * local model on Nov 13-14 2026 and all came back nonsense, read from the
 * production dashboard_chat_messages table (threads
 * 9bc2a46c-e473-467f-8d5e-5e4f246ebf49 and
 * 59ce922f-0b4d-4992-b4de-da4467b52880). The gate must refuse all four user
 * messages, and the filter must reject all four assistant replies, so the
 * same shapes can never reach an owner again.
 */
import { describe, expect, it } from "vitest";

import {
  LOCAL_HANDOFF_LINE,
  LOCAL_TURN_HONEST_MESSAGE,
  classifyLocalTurn,
  localReplyPassesFilter,
  parseOverCapBehavior
} from "@/lib/dashboard-chat/local-gate";

/** Brett turn 1, Nov 13: lead lookup answered with an invented policy complaint. */
const BRETT_TURN_1_USER = "where is Jesse Wadley from?";
const BRETT_TURN_1_REPLY =
  "I want to report a problem with the new policy regarding the customer mobile number.";

/** Brett turn 2, Nov 13: "what are you talking about" answered with a denial. */
const BRETT_TURN_2_USER = "what are you talking about";
const BRETT_TURN_2_REPLY =
  "I didn't say anything yet. This conversation just started. What would you like to talk about?";

/** Brett turn 3, Nov 13: lead lookup answered with a "[Customer]..." echo. */
const BRETT_TURN_3_USER = "I'm asking where Jesse Wadley came from as a lead";
const BRETT_TURN_3_REPLY =
  "You are referring to a customer's inquiry that was passed to the dashboard. The text of the inquiry was: [Customer] I'm asking where Jesse Wadley came from as a lead";

/** Brett turn 4, Nov 14: flow creation answered with fake JSON and Python. */
const BRETT_TURN_4_USER =
  "So the same type of process when a clinic signs up a new patient and I have Quinn call and text them that I have with my other clinics; I need to add to the airflow for Weight Loss Champion; https://docs.google.com/spreadsheets/d/1OFB7SzjHBk7mxbLjsvGg151kQWiDG5JRfJwLv5VU2AE/edit?gid=38901107#gid=38901107\n\nI've manually done everyone from 10/28/2026. Anyone below Marylin Aaland needs to be reached out too.";
const BRETT_TURN_4_REPLY =
  "You can use the `dashboard_run_aiflow` function to create or run an automation for this process. \n\nHere's an example of how you can define the workflow in JSON format:\n\n```json\n{\n    \"flow\": \"Weight Loss Champion Add Patients\",\n    \"input\": {\n        \"ownerMessage\": \"Quinn to call and text {patient Phone} with weight loss info.\",\n        \"patientName\": \"Marylin Aaland\",\n        \"patientPhone\": \"{patientPhone}\",\n        \"airflowUrl\": \"https://docs.google.com/spreadsheets/d/1OFB7SzjHBk7mxbLjsvGg151kQWiDG5JRfJwLv5VU2AE/edit?gid=38901107#gid=38901107\"\n    }\n}\n```\n\nNext, you can run the workflow using `dashboard_run_aiflow`:\n\n```python\ndashboardrun_aiflow(flow=\"WeightLossChampionAddPatients\", input={'ownerMessage': 'Quinn to call and text {patientPhone} with weight loss info.', 'patientName': 'Marylin Aaland', 'airflowUrl': 'https://docs.google.com/spreadsheets/d/1OFB7SzjHBk7mxbLjsvGg151kQWiDG5JRfJwLv5VU2AE/edit?gid=38901107#gid=38901107'})\n```";

describe("parseOverCapBehavior", () => {
  it("defaults a missing value to local", () => {
    expect(parseOverCapBehavior(null)).toBe("local");
    expect(parseOverCapBehavior(undefined)).toBe("local");
  });

  it("passes both real values through", () => {
    expect(parseOverCapBehavior("local")).toBe("local");
    expect(parseOverCapBehavior("pause")).toBe("pause");
  });

  it("fails closed to pause on an unknown value", () => {
    expect(parseOverCapBehavior("banana")).toBe("pause");
    expect(parseOverCapBehavior("")).toBe("pause");
    expect(parseOverCapBehavior(42)).toBe("pause");
  });
});

describe("classifyLocalTurn: the four Brett turns are all complex", () => {
  it("turn 1: a lead lookup is complex, it is not a greeting or a short fact", () => {
    expect(classifyLocalTurn(BRETT_TURN_1_USER)).toBe("complex");
  });

  it("turn 2: a question about the conversation itself is complex, the stateless local model has no reliable memory of it", () => {
    expect(classifyLocalTurn(BRETT_TURN_2_USER)).toBe("complex");
  });

  it("turn 3: an explicit lead question is complex", () => {
    expect(classifyLocalTurn(BRETT_TURN_3_USER)).toBe("complex");
  });

  it("turn 4: flow creation with a link and multiple sentences is complex", () => {
    expect(classifyLocalTurn(BRETT_TURN_4_USER)).toBe("complex");
  });
});

describe("classifyLocalTurn: simple turns the local model may answer", () => {
  it("allows greetings", () => {
    expect(classifyLocalTurn("Hi")).toBe("simple");
    expect(classifyLocalTurn("Good morning")).toBe("simple");
    expect(classifyLocalTurn("Hey there")).toBe("simple");
  });

  it("allows acknowledgements", () => {
    expect(classifyLocalTurn("Thanks")).toBe("simple");
    expect(classifyLocalTurn("Thank you")).toBe("simple");
    expect(classifyLocalTurn("Got it")).toBe("simple");
    expect(classifyLocalTurn("Sounds good")).toBe("simple");
    expect(classifyLocalTurn("OK")).toBe("simple");
  });

  it("allows a short question with no tool, lookup, scheduling, or pricing signal", () => {
    expect(classifyLocalTurn("How are you?")).toBe("simple");
    expect(classifyLocalTurn("What time is it?")).toBe("simple");
  });

  it("refuses scheduling, pricing, and memory requests", () => {
    expect(classifyLocalTurn("Can you schedule a call for tomorrow?")).toBe("complex");
    expect(classifyLocalTurn("How much does the starter plan cost?")).toBe("complex");
    expect(classifyLocalTurn("Remember that I prefer morning calls")).toBe("complex");
    expect(classifyLocalTurn("Please call the lead back")).toBe("complex");
  });

  it("refuses empty and long multi-sentence messages", () => {
    expect(classifyLocalTurn("")).toBe("complex");
    expect(classifyLocalTurn("   ")).toBe("complex");
    expect(
      classifyLocalTurn("First I need the report. Then send it to the team. Then book a call.")
    ).toBe("complex");
  });
});

describe("classifyLocalTurn: a greeting never overrides the other checks", () => {
  it("refuses a conversation reference with an adverb in the middle", () => {
    expect(classifyLocalTurn("What did you just say?")).toBe("complex");
    expect(classifyLocalTurn("What do you mean?")).toBe("complex");
  });

  it("refuses a lead lookup even when it opens with a greeting", () => {
    expect(classifyLocalTurn("Hi, where is Jesse Wadley from?")).toBe("complex");
  });

  it("refuses multi-sentence work even when it opens with a greeting", () => {
    expect(classifyLocalTurn("Hi. Can you add the sheet to the airflow?")).toBe("complex");
  });
});

describe("localReplyPassesFilter: the four Brett replies are all rejected", () => {
  it("turn 3: the [Customer] echo is rejected", () => {
    expect(localReplyPassesFilter(BRETT_TURN_3_REPLY)).toBe(false);
  });

  it("turn 4: fake tool syntax, JSON, and code fences are rejected", () => {
    expect(localReplyPassesFilter(BRETT_TURN_4_REPLY)).toBe(false);
  });

  it("turn 1 and 2 replies pass the filter on their own, the gate is what stops those turns", () => {
    // The filter catches syntax, not invented facts: turns 1 and 2 are
    // stopped by classifyLocalTurn on the user message, never by this.
    expect(localReplyPassesFilter(BRETT_TURN_1_REPLY)).toBe(true);
    expect(localReplyPassesFilter(BRETT_TURN_2_REPLY)).toBe(true);
  });
});

describe("localReplyPassesFilter: plain replies pass, claims and code do not", () => {
  it("passes a plain short reply", () => {
    expect(localReplyPassesFilter("Good morning! How can I help?")).toBe(true);
    expect(localReplyPassesFilter("You are welcome.")).toBe(true);
  });

  it("rejects a fenced code block", () => {
    expect(localReplyPassesFilter("Here is how:\n```\nprint('hi')\n```")).toBe(false);
  });

  it("rejects bare tool-call syntax with no fence or JSON around it", () => {
    expect(localReplyPassesFilter("I will call dashboard_run_aiflow now")).toBe(false);
    expect(localReplyPassesFilter("Let me run create_aiflow for that.")).toBe(false);
  });

  it("rejects a JSON object", () => {
    expect(localReplyPassesFilter('The flow is {"name": "test"}')).toBe(false);
  });

  it("rejects a claim that work was done", () => {
    expect(localReplyPassesFilter("I've saved that to your memory.")).toBe(false);
    expect(localReplyPassesFilter("I already updated the flow for you.")).toBe(false);
  });

  it("rejects an empty reply", () => {
    expect(localReplyPassesFilter("")).toBe(false);
    expect(localReplyPassesFilter("   ")).toBe(false);
  });
});

describe("LOCAL_TURN_HONEST_MESSAGE", () => {
  it("says the budget is used up and points at billing, with no em dash", () => {
    expect(LOCAL_TURN_HONEST_MESSAGE).toContain("AI budget is used up");
    expect(LOCAL_TURN_HONEST_MESSAGE).toContain("billing");
    expect(LOCAL_TURN_HONEST_MESSAGE).not.toContain("—");
    expect(LOCAL_TURN_HONEST_MESSAGE).not.toContain("–");
  });
});

describe("LOCAL_HANDOFF_LINE", () => {
  it("promises a human follow-up without naming the budget, with no em dash", () => {
    expect(LOCAL_HANDOFF_LINE).toBe("Let me have someone get back to you.");
    expect(LOCAL_HANDOFF_LINE).not.toContain("budget");
    expect(LOCAL_HANDOFF_LINE).not.toContain("billing");
    expect(LOCAL_HANDOFF_LINE).not.toContain("—");
    expect(LOCAL_HANDOFF_LINE).not.toContain("–");
  });
});
