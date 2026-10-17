import { beforeEach, describe, expect, it, vi } from "vitest";

const afterCallbacks: Array<() => Promise<void> | void> = [];

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return {
    ...actual,
    after: (cb: () => Promise<void> | void) => {
      afterCallbacks.push(cb);
    }
  };
});

vi.mock("@/lib/cron-auth", () => ({ assertCronAuth: vi.fn() }));
vi.mock("@/lib/admin/ops-live", () => ({ liveOpsIo: vi.fn(() => ({ marker: "io" })) }));
vi.mock("@/lib/admin/ops-runner", () => ({ runAdminOpsInvocation: vi.fn(async () => "done") }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { POST } from "@/app/api/internal/admin-ops-worker/route";
import { assertCronAuth } from "@/lib/cron-auth";
import { liveOpsIo } from "@/lib/admin/ops-live";
import { runAdminOpsInvocation } from "@/lib/admin/ops-runner";
import { logger } from "@/lib/logger";

const JOB = "33333333-3333-4333-8333-333333333333";

async function flush(): Promise<void> {
  while (afterCallbacks.length > 0) {
    const cb = afterCallbacks.shift();
    if (cb) await cb();
  }
}

function request(body: unknown, auth = "Bearer secret"): Request {
  return new Request("http://localhost/api/internal/admin-ops-worker", {
    method: "POST",
    headers: { authorization: auth, "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body)
  });
}

beforeEach(() => {
  afterCallbacks.length = 0;
  vi.clearAllMocks();
  vi.mocked(assertCronAuth).mockReturnValue(true);
});

describe("POST /api/internal/admin-ops-worker", () => {
  it("rejects a missing bearer and a bad body", async () => {
    vi.mocked(assertCronAuth).mockReturnValueOnce(false);
    expect((await POST(request({ jobId: JOB }))).status).toBe(401);
    expect((await POST(request("not-json"))).status).toBe(400);
    expect((await POST(request({ jobId: "nope" }))).status).toBe(400);
  });

  it("accepts a job and runs one step after the response", async () => {
    const res = await POST(request({ jobId: JOB }));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, data: { accepted: true } });
    expect(runAdminOpsInvocation).not.toHaveBeenCalled();
    await flush();
    expect(liveOpsIo).toHaveBeenCalled();
    expect(runAdminOpsInvocation).toHaveBeenCalledWith(JOB, { marker: "io" });
  });

  it("logs a step failure without failing the accepted response", async () => {
    vi.mocked(runAdminOpsInvocation).mockRejectedValueOnce(new Error("step boom"));
    expect((await POST(request({ jobId: JOB }))).status).toBe(202);
    await flush();
    expect(logger.error).toHaveBeenCalledWith("admin ops worker step failed", {
      jobId: JOB,
      errorMessage: "step boom"
    });

    vi.mocked(runAdminOpsInvocation).mockRejectedValueOnce("string-boom");
    await POST(request({ jobId: JOB }));
    await flush();
    expect(logger.error).toHaveBeenCalledWith("admin ops worker step failed", {
      jobId: JOB,
      errorMessage: "string-boom"
    });
  });
});
