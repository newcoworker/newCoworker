import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The chat worker is a standalone script: importing worker.mjs would run
// main() and connect to Supabase, so these tests run the real callRowboat
// extracted from the file text against a stub fetch instead. The
// extraction fails loudly (not silently) if the function moves or is
// renamed: the slice must contain the jobId line and must evaluate.
const WORKER_SRC = readFileSync(
  new URL("../vps/chat-worker/worker.mjs", import.meta.url),
  "utf8"
);

function extractCallRowboat(): string {
  const start = WORKER_SRC.indexOf("async function callRowboat(");
  expect(start).toBeGreaterThan(-1);
  // callRowboat is a top-level function: its closing brace is the only
  // "}" at column 0 inside it, every inner block closes indented.
  const end = WORKER_SRC.indexOf("\n}\n", start);
  expect(end).toBeGreaterThan(-1);
  const fnSrc = WORKER_SRC.slice(start, end + 3);
  expect(fnSrc).toContain("if (opts.jobId) body.jobId = opts.jobId;");
  return fnSrc;
}

type CallRowboatFn = (
  messages: Array<{ role: string; content: string }>,
  conversationId: string | null,
  state: unknown,
  opts?: { startAgent?: string; jobId?: string }
) => Promise<{ content: string; conversationId: string | null; state: unknown }>;

async function loadCallRowboat(
  onFetch: (url: string, init: { body: string }) => unknown
): Promise<{ callRowboat: CallRowboatFn; bodies: Array<Record<string, unknown>> }> {
  const bodies: Array<Record<string, unknown>> = [];
  const stubFetch = async (url: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body) as Record<string, unknown>);
    return onFetch(url, init);
  };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    ...args: string[]
  ) => (...args: Array<unknown>) => Promise<unknown>;
  const factory = new AsyncFunction(
    "fetch",
    [
      'const ROWBOAT_BASE_URL = "http://rowboat:3000";',
      'const ROWBOAT_PROJECT_ID = "11111111-1111-4111-8111-111111111111";',
      'const ROWBOAT_GATEWAY_TOKEN = "gateway-token";',
      "const ROWBOAT_TIMEOUT_MS = 60000;",
      extractCallRowboat(),
      "return callRowboat;"
    ].join("\n")
  );
  const callRowboat = (await factory(stubFetch)) as CallRowboatFn;
  return { callRowboat, bodies };
}

function okTurn() {
  return {
    ok: true,
    json: async () => ({
      turn: { output: [{ role: "assistant", content: "hello" }] },
      conversationId: "conv-1",
      state: null
    })
  };
}

const MESSAGES = [{ role: "user", content: "[Dashboard] hi" }];
const JOB_ID = "55555555-5555-4555-8555-555555555555";

describe("chat worker callRowboat jobId", () => {
  it("includes jobId in the Rowboat POST body when opts carries one", async () => {
    const { callRowboat, bodies } = await loadCallRowboat(() => okTurn());
    const result = await callRowboat(MESSAGES, null, null, {
      startAgent: "OwnerCoworker",
      jobId: JOB_ID
    });
    expect(result.content).toBe("hello");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({
      messages: MESSAGES,
      stream: false,
      startAgent: "OwnerCoworker",
      jobId: JOB_ID
    });
  });

  it("omits jobId from the POST body when there is no job", async () => {
    const { callRowboat, bodies } = await loadCallRowboat(() => okTurn());
    await callRowboat(MESSAGES, null, null, { startAgent: "OwnerCoworker" });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toHaveProperty("jobId");
  });

  it("omits jobId when it is an empty string", async () => {
    const { callRowboat, bodies } = await loadCallRowboat(() => okTurn());
    await callRowboat(MESSAGES, null, null, { startAgent: "OwnerCoworker", jobId: "" });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toHaveProperty("jobId");
  });

  it("wires the owner job id into both owner call sites, and never into webchat", () => {
    // Both owner attempts (first try and stateless retry) share
    // jobStartAgentOpts, so both carry the id. Webchat turns run on an
    // agent that never declares the dashboard edit tools, so their opts
    // must never gain a jobId.
    expect(WORKER_SRC).toContain("jobStartAgentOpts.jobId = job.id;");
    expect(
      WORKER_SRC.match(/callRowboat\(turnMessages, null, null, jobStartAgentOpts\)/g)
    ).toHaveLength(2);
    expect(
      WORKER_SRC.match(/callRowboat\(turnMessages, null, null, startAgentOpts\)/g)
    ).toHaveLength(2);
    expect(WORKER_SRC).not.toContain("startAgentOpts.jobId");
  });

  it("wires the owner job id into the over-cap local call too", () => {
    // The over-cap local turn runs on OwnerCoworkerLocal, which declares
    // the dashboard edit tools, so its webhook tool calls must be
    // job-scoped like the Gemini path. This is the only owner callRowboat
    // site that builds its opts inline instead of sharing
    // jobStartAgentOpts.
    const localCallStart = WORKER_SRC.indexOf("const localResult = await callRowboat(");
    expect(localCallStart).toBeGreaterThan(-1);
    const localCall = WORKER_SRC.slice(localCallStart, WORKER_SRC.indexOf("});", localCallStart));
    expect(localCall).toContain("startAgent: OWNER_CHAT_LOCAL_AGENT");
    expect(localCall).toContain("jobId: job.id");
  });
});
