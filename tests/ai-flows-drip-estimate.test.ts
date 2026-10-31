import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));
vi.mock("@/lib/db/businesses", () => ({
  getBusinessTimezone: vi.fn()
}));
vi.mock("@/lib/ai-flows/db", () => ({
  listAiFlows: vi.fn(),
  getAiFlow: vi.fn()
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { getBusinessTimezone } from "@/lib/db/businesses";
import { getAiFlow, listAiFlows } from "@/lib/ai-flows/db";
import {
  dripQueueForFlow,
  dripQueuesAfterImport,
  dripQueuesForAddedTags
} from "@/lib/ai-flows/drip-estimate";

const BIZ = "11111111-1111-4111-8111-111111111111";
const NOW = Date.parse("2026-10-31T14:00:00.000Z");
const FIRST = "2026-10-31T15:00:00.000Z";
const LAST = "2026-10-31T16:39:00.000Z";

function rpcDb(row: unknown, error: { message: string } | null = null) {
  return {
    rpc: async () => ({ data: [row], error })
  };
}

const QUEUED = rpcDb({ anchor: LAST, first_slot: FIRST, queued_count: 100 });
const EMPTY = rpcDb({ anchor: null, first_slot: null, queued_count: 0 });

const WINDOW = {
  timezone: "America/Toronto",
  start: "11:00",
  end: "19:00",
  daysOfWeek: [1, 2, 3, 4, 5, 6]
};

function flow(over: Record<string, unknown> = {}) {
  return {
    id: "flow-1",
    business_id: BIZ,
    name: "Weightloss Champion Text Follow-up",
    enabled: true,
    definition: {
      drip: { intervalMinutes: 1 },
      timeWindow: WINDOW,
      trigger: { channel: "tag_changed", tag: "VIP" }
    },
    created_by: null,
    created_at: FIRST,
    updated_at: FIRST,
    ...over
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getBusinessTimezone).mockResolvedValue("America/Phoenix");
  vi.mocked(createSupabaseServiceClient).mockResolvedValue(QUEUED as never);
});

describe("dripQueueForFlow", () => {
  it("projects the window from the earliest slot", async () => {
    const view = await dripQueueForFlow(BIZ, flow(), {
      nowMs: NOW,
      client: QUEUED as never,
      businessTimeZone: "America/Phoenix"
    });
    expect(view).toMatchObject({
      flowId: "flow-1",
      flowName: "Weightloss Champion Text Follow-up",
      queuedCount: 100,
      firstSendAt: FIRST,
      lastSendAt: LAST,
      timeZone: "America/Toronto"
    });
    expect(getBusinessTimezone).not.toHaveBeenCalled();
  });

  it("keeps an import release speed instead of re-spacing at the flow interval", async () => {
    const released = "2026-10-31T15:49:30.000Z";
    const db = rpcDb({ anchor: released, first_slot: FIRST, queued_count: 100 });
    const view = await dripQueueForFlow(BIZ, flow(), {
      nowMs: NOW,
      client: db as never,
      businessTimeZone: null
    });
    expect(view?.firstSendAt).toBe(FIRST);
    expect(view?.lastSendAt).toBe(released);
  });

  it("returns null when the flow does not drip, the queue is empty, or the anchor read fails", async () => {
    expect(
      await dripQueueForFlow(BIZ, flow({ definition: { trigger: { channel: "manual" } } }), {
        nowMs: NOW,
        client: QUEUED as never,
        businessTimeZone: null
      })
    ).toBeNull();
    expect(
      await dripQueueForFlow(BIZ, flow(), {
        nowMs: NOW,
        client: EMPTY as never,
        businessTimeZone: null
      })
    ).toBeNull();
    const broken = { rpc: async () => { throw "drip down"; } };
    expect(
      await dripQueueForFlow(BIZ, flow(), {
        nowMs: NOW,
        client: broken as never,
        businessTimeZone: null
      })
    ).toBeNull();
  });

  it("uses the business timezone when the flow has no window, and UTC when that zone is unusable", async () => {
    const bare = flow({
      definition: { drip: { intervalMinutes: 1 }, trigger: { channel: "tag_changed" } }
    });
    const phoenix = await dripQueueForFlow(BIZ, bare, {
      nowMs: NOW,
      client: QUEUED as never,
      businessTimeZone: "America/Phoenix"
    });
    expect(phoenix?.timeZone).toBe("America/Phoenix");
    const blank = await dripQueueForFlow(BIZ, bare, {
      nowMs: NOW,
      client: QUEUED as never,
      businessTimeZone: "   "
    });
    expect(blank?.timeZone).toBe("UTC");
    const missing = await dripQueueForFlow(BIZ, bare, {
      nowMs: NOW,
      client: QUEUED as never,
      businessTimeZone: null
    });
    expect(missing?.timeZone).toBe("UTC");
    const badWindow = flow({
      definition: {
        drip: { intervalMinutes: 1 },
        timeWindow: { ...WINDOW, timezone: "Not/AZone" },
        trigger: { channel: "tag_changed" }
      }
    });
    const fellBack = await dripQueueForFlow(BIZ, badWindow, {
      nowMs: NOW,
      client: QUEUED as never,
      businessTimeZone: "America/Chicago"
    });
    expect(fellBack?.timeZone).toBe("America/Chicago");
  });

  it("reads the stored business timezone when the caller does not pass one", async () => {
    const bare = flow({
      definition: { drip: { intervalMinutes: 1 }, trigger: { channel: "webhook" } }
    });
    const view = await dripQueueForFlow(BIZ, bare, { client: QUEUED as never });
    expect(getBusinessTimezone).toHaveBeenCalledWith(BIZ, QUEUED);
    expect(view?.timeZone).toBe("America/Phoenix");
    expect(view?.firstSendAt).toBeTruthy();
    vi.mocked(getBusinessTimezone).mockResolvedValue("Not/AZone");
    const utc = await dripQueueForFlow(BIZ, bare, { nowMs: NOW, client: QUEUED as never });
    expect(utc?.timeZone).toBe("UTC");
    vi.mocked(getBusinessTimezone).mockResolvedValue(null);
    const none = await dripQueueForFlow(BIZ, bare, { nowMs: NOW, client: QUEUED as never });
    expect(none?.timeZone).toBe("UTC");
  });

  it("builds its own client when the caller does not pass one", async () => {
    const view = await dripQueueForFlow(BIZ, flow(), {
      nowMs: NOW,
      businessTimeZone: "America/Toronto"
    });
    expect(createSupabaseServiceClient).toHaveBeenCalled();
    expect(view?.queuedCount).toBe(100);
  });
});

describe("dripQueuesForAddedTags", () => {
  it("returns nothing for a blank tag list without reading flows", async () => {
    expect(await dripQueuesForAddedTags(BIZ, [])).toEqual([]);
    expect(await dripQueuesForAddedTags(BIZ, ["  "])).toEqual([]);
    expect(listAiFlows).not.toHaveBeenCalled();
  });

  it("keeps enabled drip flows whose tag trigger matches, once", async () => {
    vi.mocked(listAiFlows).mockResolvedValue([
      flow(),
      flow({ id: "off", enabled: false }),
      flow({
        id: "no-drip",
        definition: { trigger: { channel: "tag_changed", tag: "VIP" } }
      }),
      flow({
        id: "other-tag",
        definition: {
          drip: { intervalMinutes: 1 },
          timeWindow: WINDOW,
          trigger: { channel: "tag_changed", tag: "Cold" }
        }
      }),
      flow({
        id: "removed",
        definition: {
          drip: { intervalMinutes: 1 },
          timeWindow: WINDOW,
          trigger: { channel: "tag_changed", tag: "VIP", change: "removed" }
        }
      }),
      flow({
        id: "any-tag",
        name: "Any tag",
        definition: {
          drip: { intervalMinutes: 1 },
          trigger: { channel: "tag_changed", change: "added" }
        }
      }),
      flow({
        id: "extra",
        name: "Extra",
        definition: {
          drip: { intervalMinutes: 1 },
          timeWindow: WINDOW,
          triggers: [{ channel: "tag_changed", tag: "engaged" }]
        }
      }),
      flow({
        id: "webhook",
        definition: {
          drip: { intervalMinutes: 1 },
          timeWindow: WINDOW,
          trigger: { channel: "webhook" }
        }
      }),
      flow({
        id: "empty-queue",
        definition: {
          drip: { intervalMinutes: 1 },
          timeWindow: WINDOW,
          trigger: { channel: "tag_changed", tag: "VIP" }
        }
      })
    ] as never);
    const client = {
      rpc: async (_fn: string, args: { p_flow_id: string }) => ({
        data: [
          args.p_flow_id === "empty-queue"
            ? { anchor: null, first_slot: null, queued_count: 0 }
            : { anchor: LAST, first_slot: FIRST, queued_count: 100 }
        ],
        error: null
      })
    };
    const views = await dripQueuesForAddedTags(BIZ, ["vip", "Engaged"], {
      nowMs: NOW,
      client: client as never,
      businessTimeZone: null
    });
    expect(views.map((view) => view.flowId)).toEqual(["flow-1", "any-tag", "extra"]);
  });

  it("loads matching flows with the default client", async () => {
    vi.mocked(listAiFlows).mockResolvedValue([flow()] as never);
    const views = await dripQueuesForAddedTags(BIZ, ["VIP"], {
      nowMs: NOW,
      businessTimeZone: null
    });
    expect(createSupabaseServiceClient).toHaveBeenCalled();
    expect(views).toHaveLength(1);
  });

  it("returns nothing when the flow list fails, including a client the caller did not pass", async () => {
    vi.mocked(listAiFlows).mockRejectedValue(new Error("flows down"));
    expect(
      await dripQueuesForAddedTags(BIZ, ["VIP"], { client: QUEUED as never })
    ).toEqual([]);
    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no client"));
    expect(await dripQueuesForAddedTags(BIZ, ["VIP"])).toEqual([]);
  });
});

describe("dripQueuesAfterImport", () => {
  it("loads the named flow with the default client", async () => {
    vi.mocked(getAiFlow).mockResolvedValue(flow() as never);
    const views = await dripQueuesAfterImport(BIZ, "flow-1", {
      nowMs: NOW,
      businessTimeZone: null
    });
    expect(views).toHaveLength(1);
    expect(createSupabaseServiceClient).toHaveBeenCalled();
  });

  it("reads the chosen flow when the import named one", async () => {
    vi.mocked(getAiFlow).mockResolvedValue(flow() as never);
    const views = await dripQueuesAfterImport(BIZ, "flow-1", {
      nowMs: NOW,
      client: QUEUED as never,
      businessTimeZone: "America/Toronto"
    });
    expect(views).toHaveLength(1);
    expect(views[0]?.timeZone).toBe("America/Toronto");
    vi.mocked(getAiFlow).mockResolvedValue(null);
    expect(
      await dripQueuesAfterImport(BIZ, "flow-1", { client: QUEUED as never })
    ).toEqual([]);
    vi.mocked(getAiFlow).mockResolvedValue(flow({ enabled: false }) as never);
    expect(
      await dripQueuesAfterImport(BIZ, "flow-1", { client: QUEUED as never })
    ).toEqual([]);
    vi.mocked(getAiFlow).mockRejectedValue(new Error("missing"));
    expect(
      await dripQueuesAfterImport(BIZ, "flow-1", { client: QUEUED as never })
    ).toEqual([]);
  });

  it("lists enabled webhook drip flows when the import did not name one", async () => {
    vi.mocked(listAiFlows).mockResolvedValue([
      flow({
        id: "hook",
        definition: {
          drip: { intervalMinutes: 1 },
          timeWindow: WINDOW,
          trigger: { channel: "webhook" }
        }
      }),
      flow({ id: "tag" }),
      flow({
        id: "off",
        enabled: false,
        definition: {
          drip: { intervalMinutes: 1 },
          trigger: { channel: "webhook" }
        }
      }),
      flow({
        id: "plain",
        definition: { trigger: { channel: "webhook" } }
      })
    ] as never);
    const views = await dripQueuesAfterImport(BIZ, undefined, {
      nowMs: NOW,
      client: QUEUED as never,
      businessTimeZone: null
    });
    expect(views.map((view) => view.flowId)).toEqual(["hook"]);
    vi.mocked(listAiFlows).mockRejectedValue("list down");
    expect(
      await dripQueuesAfterImport(BIZ, undefined, { client: QUEUED as never })
    ).toEqual([]);
    vi.mocked(createSupabaseServiceClient).mockRejectedValue(new Error("no client"));
    expect(await dripQueuesAfterImport(BIZ, undefined)).toEqual([]);
  });
});
