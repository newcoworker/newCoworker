import { describe, expect, it, vi } from "vitest";
import { kickAdminOpsWorker } from "@/lib/admin/ops-kick";

function env(partial: Record<string, string> = {}): NodeJS.ProcessEnv {
  return partial as unknown as NodeJS.ProcessEnv;
}

describe("admin ops kick", () => {
  it("skips when the secret or the url is missing", async () => {
    const fetchImpl = vi.fn();
    expect(await kickAdminOpsWorker("job-1", env(), fetchImpl)).toEqual({
      ok: false,
      skipped: "INTERNAL_CRON_SECRET is not set"
    });
    expect(
      await kickAdminOpsWorker("job-1", env({ INTERNAL_CRON_SECRET: "s" }), fetchImpl)
    ).toEqual({ ok: false, skipped: "NEXT_PUBLIC_APP_URL is not set" });
    expect(
      await kickAdminOpsWorker("job-1", env({ INTERNAL_CRON_SECRET: "s", NEXT_PUBLIC_APP_URL: "  " }), fetchImpl)
    ).toEqual({ ok: false, skipped: "NEXT_PUBLIC_APP_URL is not set" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports a non-ok worker and a started one", async () => {
    const workerEnv = env({ INTERNAL_CRON_SECRET: "cron-secret", NEXT_PUBLIC_APP_URL: "https://app.example" });
    const seen: { url: string; init: RequestInit | undefined } = { url: "", init: undefined };
    let status = 500;
    const fetchImpl: typeof fetch = async (input, init) => {
      seen.url = String(input);
      seen.init = init;
      return new Response("x", { status });
    };
    expect(await kickAdminOpsWorker("job-1", workerEnv, fetchImpl)).toEqual({
      ok: false,
      skipped: "worker returned 500"
    });
    expect(seen.url).toBe("https://app.example/api/internal/admin-ops-worker");

    const baseSeen: { url: string } = { url: "" };
    await kickAdminOpsWorker(
      "job-1",
      env({ INTERNAL_CRON_SECRET: "cron-secret", APP_BASE_URL: "https://base.example/" }),
      async (input) => {
        baseSeen.url = String(input);
        return new Response("ok", { status: 202 });
      }
    );
    expect(baseSeen.url).toBe("https://base.example/api/internal/admin-ops-worker");
    expect(seen.init?.headers).toMatchObject({ authorization: "Bearer cron-secret" });
    expect(seen.init?.body).toBe(JSON.stringify({ jobId: "job-1" }));

    status = 202;
    expect(await kickAdminOpsWorker("job-1", workerEnv, fetchImpl)).toEqual({ ok: true });
  });
});
