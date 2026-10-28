// Tests for the publish state machine port (publish-core.mjs).
// Run from vps/social-post-worker/:  node --test src/
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  classifyPublishError,
  CONTAINER_READY_ATTEMPTS,
  CONTAINER_READY_DELAY_MS,
  DUE_BATCH_LIMIT,
  IN_FLIGHT_BATCH_LIMIT,
  resolveInFlightDecision,
  selectDuePosts,
  selectInFlightPosts,
  SOCIAL_PUBLISH_RESUME_GRACE_MINUTES,
  SOCIAL_PUBLISH_STALE_MINUTES,
} from "./publish-core.mjs";
import {
  MetaApiError,
  META_ERROR_CODE_BAD_TOKEN,
} from "./meta-graph.mjs";

const NOW = "2026-10-28T12:00:00.000Z";
const bizA = "11111111-1111-1111-1111-111111111111";
const bizB = "22222222-2222-2222-2222-222222222222";

function post(overrides) {
  return {
    id: "post-1",
    business_id: bizA,
    status: "scheduled",
    publish_at: "2026-10-28T11:00:00.000Z",
    started_at: null,
    platform: "instagram",
    caption: "hello",
    media_url: "https://example.com/img.jpg",
    ...overrides,
  };
}

describe("selectDuePosts", () => {
  it("picks scheduled posts whose publish time has passed", () => {
    const rows = [
      post({ id: "due" }),
      post({ id: "future", publish_at: "2026-10-28T13:00:00.000Z" }),
      post({ id: "draft", status: "draft" }),
      post({ id: "done", status: "published" }),
    ];
    assert.deepEqual(
      selectDuePosts(rows, NOW).map((r) => r.id),
      ["due"],
    );
  });

  it("orders oldest publish_at first and caps at the batch limit", () => {
    const rows = Array.from({ length: DUE_BATCH_LIMIT + 5 }, (_, i) =>
      post({
        id: `p${i}`,
        publish_at: `2026-10-28T10:${String(i).padStart(2, "0")}:00.000Z`,
      }),
    );
    const out = selectDuePosts(rows, NOW);
    assert.equal(out.length, DUE_BATCH_LIMIT);
    assert.equal(out[0].id, "p0");
  });

  it("filters by platform and by disabled business", () => {
    const rows = [
      post({ id: "ig" }),
      post({ id: "fb", platform: "facebook" }),
      post({ id: "off", business_id: bizB }),
    ];
    assert.deepEqual(
      selectDuePosts(rows, NOW, { platforms: ["facebook"] }).map((r) => r.id),
      ["fb"],
    );
    assert.deepEqual(
      selectDuePosts(rows, NOW, {
        disabledBusinessIds: new Set([bizB]),
      }).map((r) => r.id),
      ["ig", "fb"],
    );
  });

  it("VPS claim scoping: only the worker's own business", () => {
    const rows = [
      post({ id: "mine" }),
      post({ id: "theirs", business_id: bizB }),
    ];
    assert.deepEqual(
      selectDuePosts(rows, NOW, { businessIds: [bizA] }).map((r) => r.id),
      ["mine"],
    );
  });
});

describe("selectInFlightPosts", () => {
  it("picks publishing rows, oldest started_at first, capped", () => {
    const rows = [
      post({ id: "old", status: "publishing", started_at: "2026-10-28T10:00:00.000Z" }),
      post({ id: "new", status: "publishing", started_at: "2026-10-28T11:30:00.000Z" }),
      post({ id: "sched", status: "scheduled", started_at: "2026-10-28T09:00:00.000Z" }),
    ];
    assert.deepEqual(
      selectInFlightPosts(rows).map((r) => r.id),
      ["old", "new"],
    );
    assert.equal(IN_FLIGHT_BATCH_LIMIT, 20);
  });
});

describe("resolveInFlightDecision", () => {
  const base = {
    now: NOW,
    containerStatus: "FINISHED",
    hasContainerId: true,
    hasConnection: true,
  };

  it("waits inside the resume grace, whatever the container says", () => {
    const out = resolveInFlightDecision({
      ...base,
      startedAt: "2026-10-28T11:59:00.000Z", // 1 min ago
      containerStatus: "PUBLISHED",
    });
    assert.equal(out.action, "wait");
    assert.equal(SOCIAL_PUBLISH_RESUME_GRACE_MINUTES, 2);
  });

  it("PUBLISHED stamps published; FINISHED publishes now", () => {
    assert.equal(
      resolveInFlightDecision({
        ...base,
        startedAt: "2026-10-28T11:50:00.000Z",
        containerStatus: "PUBLISHED",
      }).action,
      "stamp-published",
    );
    assert.equal(
      resolveInFlightDecision({
        ...base,
        startedAt: "2026-10-28T11:50:00.000Z",
        containerStatus: "FINISHED",
      }).action,
      "publish-now",
    );
  });

  it("ERROR and EXPIRED stamp failed with an image hint", () => {
    for (const status of ["ERROR", "EXPIRED"]) {
      const out = resolveInFlightDecision({
        ...base,
        startedAt: "2026-10-28T11:50:00.000Z",
        containerStatus: status,
      });
      assert.equal(out.action, "stamp-failed");
      assert.match(out.detail, /JPEG\/PNG/);
    }
  });

  it("still preparing waits inside the stale window, dead-letters past it", () => {
    assert.equal(
      resolveInFlightDecision({
        ...base,
        startedAt: "2026-10-28T11:50:00.000Z",
        containerStatus: "IN_PROGRESS",
      }).action,
      "wait",
    );
    assert.equal(
      resolveInFlightDecision({
        ...base,
        startedAt: "2026-10-28T11:40:00.000Z", // 20 min ago
        containerStatus: "IN_PROGRESS",
      }).action,
      "dead-letter",
    );
    assert.equal(SOCIAL_PUBLISH_STALE_MINUTES, 15);
  });

  it("unverifiable rows wait, then dead-letter with a duplicate warning", () => {
    const waiting = resolveInFlightDecision({
      ...base,
      startedAt: "2026-10-28T11:50:00.000Z",
      hasContainerId: false,
    });
    assert.equal(waiting.action, "wait");
    const dead = resolveInFlightDecision({
      ...base,
      startedAt: "2026-10-28T11:40:00.000Z",
      hasContainerId: false,
    });
    assert.equal(dead.action, "dead-letter");
    assert.match(dead.detail, /duplicate/i);
    const noConn = resolveInFlightDecision({
      ...base,
      startedAt: "2026-10-28T11:40:00.000Z",
      hasConnection: false,
    });
    assert.equal(noConn.action, "dead-letter");
  });
});

describe("classifyPublishError", () => {
  it("timeout and unreachable are ambiguous: never stamp failed", () => {
    // This is the highest-value test in the file: it guards the
    // no-duplicate invariant. An ambiguous error must leave the row
    // `publishing` for container-status resolution.
    for (const code of ["upstream_timeout", "upstream_unreachable"]) {
      assert.equal(
        classifyPublishError(new MetaApiError(code, "boom")),
        "ambiguous",
      );
    }
  });

  it("code 190 is token-dead, and only code 190", () => {
    assert.equal(
      classifyPublishError(
        new MetaApiError("request_failed", "bad token", 400, META_ERROR_CODE_BAD_TOKEN),
      ),
      "token-dead",
    );
    assert.equal(
      classifyPublishError(
        new MetaApiError("request_failed", "other 4xx", 400, 100),
      ),
      "terminal",
    );
  });

  it("permission codes are permission-denied, not token-dead", () => {
    for (const metaCode of [10, 200, 299]) {
      assert.equal(
        classifyPublishError(
          new MetaApiError("request_failed", "denied", 400, metaCode),
        ),
        "permission-denied",
      );
    }
  });

  it("everything else is terminal", () => {
    assert.equal(
      classifyPublishError(new Error("plain error")),
      "terminal",
    );
    assert.equal(
      classifyPublishError(
        new MetaApiError("request_failed", "no id"),
      ),
      "terminal",
    );
  });
});

describe("constants mirror the central engine", () => {
  it("readiness poll budget and batch limits are unchanged", () => {
    assert.equal(CONTAINER_READY_ATTEMPTS, 4);
    assert.equal(CONTAINER_READY_DELAY_MS, 4000);
    assert.equal(DUE_BATCH_LIMIT, 20);
  });
});
