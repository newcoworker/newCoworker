import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bundleEmailWorker,
  emailWorkerDir,
  publishEmailWorker,
  readEmailWorkerDeploymentFromDisk
} from "@/lib/admin/email-worker-deploy";

const TOKEN = "cf-token-value-long";
const ACCOUNT = "account/id";

function asEnv(partial: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return partial as unknown as NodeJS.ProcessEnv;
}

const ENV = asEnv({
  CLOUDFLARE_API_TOKEN: TOKEN,
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT
});

const TOML = [
  "# comment",
  "",
  'name = "nc-email-inbound"',
  'main = "src/index.ts"',
  'compatibility_date = "2025-09-01"',
  'compatibility_flags = ["nodejs_compat", "another"]',
  "",
  "[vars]",
  "# kept",
  'APP_INBOUND_URL = "https://example.test/in"',
  'PLATFORM_EMAIL_DOMAIN = "example.test"'
].join("\n");

function versionBody(id = "ver-1", created = "2026-10-19T00:00:00.000Z") {
  return { success: true, result: { id, metadata: { created_on: created } } };
}

function deployBody(created = "2026-10-19T00:01:00.000Z") {
  return { success: true, result: { id: "dep-1", created_on: created, versions: [{ version_id: "ver-1", percentage: 100 }] } };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe("email worker bundle", () => {
  it("bundles the worker source into one module", async () => {
    const entry = join(emailWorkerDir(), "src", "index.ts");
    const script = await bundleEmailWorker(entry);
    expect(script).toContain("PostalMime");
    expect(script).toContain("email");
    expect(script).not.toMatch(/from ["']postal-mime["']/);
    expect(emailWorkerDir()).toContain(join("cloudflare", "email-worker"));
    expect(emailWorkerDir("/tmp/app")).toBe(join("/tmp/app", "cloudflare", "email-worker"));
  });

  it("ships the same postal-mime in the root and email worker lockfiles", () => {
    // The root admin code parses with the postal-mime its lock ships and the
    // worker parses with the one its lock ships, so the two locked versions
    // must agree. Comparing the two lockfiles, not the root manifest against
    // the worker lock: the root manifest used to pin postal-mime exactly
    // ("4.2.0") while the worker manifest carried a caret range, so a
    // worker-only Dependabot bump (4.2.0 -> 4.2.1 in #2276) desynced the
    // pair and the old manifest-vs-lock comparison went red for a version
    // neither side had chosen. The root manifest now carries the same caret
    // range ("^4.2.1") as the worker manifest, but the lockfile comparison
    // stays the guard: a range alone never proves what each tree resolved.
    // .github/dependabot.yml groups postal-mime across both
    // directories so one bump moves both locks together; this test is the
    // guard that they stayed in step.
    const rootLock = JSON.parse(readFileSyncPkg("package-lock.json")) as {
      packages: Record<string, { version: string }>;
    };
    const workerLock = JSON.parse(readFileSyncPkg("cloudflare/email-worker/package-lock.json")) as {
      packages: Record<string, { version: string }>;
    };
    const rootVersion = rootLock.packages["node_modules/postal-mime"]?.version;
    const workerVersion = workerLock.packages["node_modules/postal-mime"]?.version;
    expect(rootVersion, "package-lock.json is missing node_modules/postal-mime").toBeDefined();
    expect(workerVersion, "cloudflare/email-worker/package-lock.json is missing node_modules/postal-mime").toBeDefined();
    expect(
      workerVersion,
      `postal-mime drifted: root lock ships ${rootVersion}, email worker lock ships ${workerVersion}. Bump both together (see the postal-mime group in .github/dependabot.yml).`
    ).toBe(rootVersion);
  });

  it("wraps a missing entry and every failure shape", async () => {
    await expect(bundleEmailWorker("/no/such/worker.ts")).rejects.toThrow(/email worker bundle failed/);
    await expect(bundleEmailWorker("x", async () => { throw new Error("down"); })).rejects.toThrow(/down/);
    await expect(bundleEmailWorker("x", async () => { throw new Error(""); })).rejects.toThrow(/request failed/);
    await expect(bundleEmailWorker("x", async () => { throw "boom"; })).rejects.toThrow(/boom/);
    await expect(bundleEmailWorker("x", async () => { throw ""; })).rejects.toThrow(/request failed/);
    await expect(bundleEmailWorker("x", async () => { throw 4; })).rejects.toThrow(/request failed/);
    await expect(bundleEmailWorker("x", async () => ({}))).rejects.toThrow(/no output/);
    await expect(bundleEmailWorker("x", async () => ({ outputFiles: [] }))).rejects.toThrow(/no output/);
    await expect(bundleEmailWorker("x", async () => ({ outputFiles: [{ text: "" }] }))).rejects.toThrow(/no output/);
    await expect(bundleEmailWorker("x", async () => ({ outputFiles: [{ text: "ok" }] }))).resolves.toBe("ok");
  });
});

function readFileSyncPkg(rel: string): string {
  return readFileSync(rel, "utf8");
}

describe("publish email worker", () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];

  afterEach(() => {
    calls.length = 0;
  });

  function fetchImpl(responses: Array<Response | (() => never)>): typeof fetch {
    return (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      const next = responses.shift();
      if (!next) throw new Error("unexpected fetch");
      if (typeof next === "function") next();
      return next as Response;
    }) as typeof fetch;
  }

  it("refuses a broken wrangler file without calling Cloudflare", async () => {
    const fetchMock = vi.fn();
    const result = await publishEmailWorker({
      toml: 'name = "only"',
      script: "x",
      env: ENV,
      fetchImpl: fetchMock,
      dryRun: false
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(/missing name, main, or compatibility_date/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.scriptName).toBe("");
  });

  it("reports a dry-run, a missing token, and a blank token", async () => {
    const fetchMock = vi.fn();
    const dry = await publishEmailWorker({
      toml: TOML,
      script: "export {}",
      env: ENV,
      fetchImpl: fetchMock,
      dryRun: true
    });
    expect(dry.ok).toBe(true);
    expect(dry.detail).toBe("dry-run");
    expect(dry.output).toContain("script nc-email-inbound");
    expect(dry.output).toContain("nodejs_compat,another");
    expect(dry.output).toContain("APP_INBOUND_URL, PLATFORM_EMAIL_DOMAIN");
    expect(dry.output).toContain("parser PostalMime");
    expect(dry.output).toContain("keep secret_text");
    expect(dry.output).toContain("cloudflare credentials present");
    expect(dry.output).not.toContain(TOKEN);
    expect(fetchMock).not.toHaveBeenCalled();

    const missing = await publishEmailWorker({
      toml: TOML,
      script: "x",
      env: asEnv({ CLOUDFLARE_API_TOKEN: "   " }),
      fetchImpl: fetchMock,
      dryRun: false
    });
    expect(missing.ok).toBe(false);
    expect(missing.detail).toBe("missing CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID");

    const accountOnly = await publishEmailWorker({
      toml: TOML.replace('compatibility_flags = ["nodejs_compat", "another"]', "compatibility_flags = []"),
      script: "x",
      env: asEnv({ CLOUDFLARE_ACCOUNT_ID: ACCOUNT }),
      fetchImpl: fetchMock,
      dryRun: true
    });
    expect(accountOnly.ok).toBe(false);
    expect(accountOnly.detail).toBe("missing CLOUDFLARE_API_TOKEN");
    expect(accountOnly.output).toContain("compatibility 2025-09-01 ");
  });

  it("rejects unrecognized lines, bad flags, bad vars, and a CRLF file", async () => {
    const fetchMock = vi.fn();
    const base = { script: "x", env: ENV, fetchImpl: fetchMock, dryRun: true };
    expect((await publishEmailWorker({ ...base, toml: 'workers_dev = true\nname = "n"\nmain = "m"\ncompatibility_date = "d"' })).detail).toMatch(/unrecognized/);
    expect((await publishEmailWorker({ ...base, toml: 'name = "n"\nmain = "m"\ncompatibility_date = "d"\ncompatibility_flags = [bare]' })).detail).toMatch(/quoted strings/);
    expect((await publishEmailWorker({ ...base, toml: 'name = "n"\nmain = "m"\ncompatibility_date = "d"\n[vars]\nFOO = bar' })).detail).toMatch(/quoted string/);
    const crlf = 'name = "n"\r\nmain = "m"\r\ncompatibility_date = "d"\r\n[other]\r\n[vars]\r\n';
    const parsed = await publishEmailWorker({ ...base, toml: crlf });
    expect(parsed.ok).toBe(true);
    expect(parsed.output).toContain("vars (none)");
    expect((await publishEmailWorker({ ...base, toml: "# just a comment\n" })).detail).toMatch(/missing name, main/);
    expect((await publishEmailWorker({ ...base, toml: 'name = "n"\nmain = "m"\n' })).detail).toMatch(/missing name, main/);
  });

  it("uploads a version and deploys it, keeping secrets", async () => {
    const result = await publishEmailWorker({
      toml: TOML,
      script: "export default {}",
      env: asEnv({ CLOUDFLARE_API_TOKEN: `  ${TOKEN}  `, CLOUDFLARE_ACCOUNT_ID: ACCOUNT }),
      fetchImpl: fetchImpl([jsonResponse(versionBody()), jsonResponse(deployBody())]),
      dryRun: false
    });
    expect(result.ok).toBe(true);
    expect(result.versionId).toBe("ver-1");
    expect(result.deployedAt).toBe("2026-10-19T00:01:00.000Z");
    expect(result.detail).toBe("version ver-1");
    expect(result.output).toContain("deployed_at 2026-10-19T00:01:00.000Z");
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/account%2Fid/workers/scripts/nc-email-inbound/versions"
    );
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.redirect).toBe("error");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
    const form = calls[0].init.body as FormData;
    const metadata = JSON.parse(await (form.get("metadata") as Blob).text()) as {
      main_module: string;
      keep_bindings: string[];
      bindings: Array<{ type: string; name: string; text: string }>;
      annotations: { "workers/message": string };
    };
    expect(metadata.main_module).toBe("index.js");
    expect(metadata.keep_bindings).toEqual(["secret_text"]);
    expect(metadata.bindings.map((binding) => binding.type)).toEqual(["plain_text", "plain_text"]);
    expect(metadata.bindings.map((binding) => binding.name)).toEqual(["APP_INBOUND_URL", "PLATFORM_EMAIL_DOMAIN"]);
    expect(JSON.stringify(metadata)).not.toContain(TOKEN);
    expect(metadata.annotations["workers/message"]).toBe("Deployed from the admin fleet page");
    expect(await (form.get("index.js") as Blob).text()).toBe("export default {}");
    const deployHeaders = calls[1].init.headers as Record<string, string>;
    expect(deployHeaders["content-type"]).toBe("application/json");
    expect(deployHeaders.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(String(calls[1].init.body))).toEqual({
      strategy: "percentage",
      versions: [{ percentage: 100, version_id: "ver-1" }],
      annotations: { "workers/message": "Deployed from the admin fleet page" }
    });
  });

  it("records an uploaded version that did not go live, and a version with no timestamp", async () => {
    const notLive = await publishEmailWorker({
      toml: TOML,
      script: "x",
      env: ENV,
      fetchImpl: fetchImpl([
        jsonResponse(versionBody("ver-2", "2026-10-19T00:00:00.000Z")),
        jsonResponse({ success: false, errors: [{ message: "deploy denied" }, { message: "" }, null, 1] }, 403)
      ]),
      dryRun: false
    });
    expect(notLive.ok).toBe(false);
    expect(notLive.versionId).toBe("ver-2");
    expect(notLive.deployedAt).toBe("2026-10-19T00:00:00.000Z");
    expect(notLive.detail).toMatch(/uploaded but not deployed: Cloudflare API failed: deploy denied/);

    const noTime = await publishEmailWorker({
      toml: TOML,
      script: "x",
      env: ENV,
      fetchImpl: fetchImpl([
        jsonResponse({ success: true, result: { id: "ver-3" } }),
        jsonResponse({ success: true, result: null })
      ]),
      dryRun: false
    });
    expect(noTime.ok).toBe(true);
    expect(noTime.versionId).toBe("ver-3");
    expect(noTime.deployedAt).toBeNull();
    expect(noTime.output).toContain("deployed_at unknown");

    const emptyCreated = await publishEmailWorker({
      toml: TOML,
      script: "x",
      env: ENV,
      fetchImpl: fetchImpl([
        jsonResponse({ success: true, result: { id: "ver-4", metadata: { created_on: "" } } }),
        jsonResponse({ success: true, result: { created_on: "" } })
      ]),
      dryRun: false
    });
    expect(emptyCreated.deployedAt).toBeNull();

    const fallbackTime = await publishEmailWorker({
      toml: TOML,
      script: "x",
      env: ENV,
      fetchImpl: fetchImpl([
        jsonResponse({ success: true, result: { id: "ver-5", metadata: "nope" } }),
        jsonResponse({ success: true, result: 4 })
      ]),
      dryRun: false
    });
    expect(fallbackTime.ok).toBe(true);
    expect(fallbackTime.deployedAt).toBeNull();
  });

  it("fails closed on a bad version response and a transport error", async () => {
    const noId = await publishEmailWorker({
      toml: TOML,
      script: "x",
      env: ENV,
      fetchImpl: fetchImpl([jsonResponse({ success: true, result: { id: "" } })]),
      dryRun: false
    });
    expect(noId.ok).toBe(false);
    expect(noId.detail).toMatch(/no version id/);

    const notObject = await publishEmailWorker({
      toml: TOML,
      script: "x",
      env: ENV,
      fetchImpl: fetchImpl([jsonResponse({ success: true, result: 5 })]),
      dryRun: false
    });
    expect(notObject.detail).toMatch(/no version id/);

    const missingResult = await publishEmailWorker({
      toml: TOML,
      script: "x",
      env: ENV,
      fetchImpl: fetchImpl([jsonResponse({ success: true })]),
      dryRun: false
    });
    expect(missingResult.detail).toMatch(/no version id/);

    const idNotString = await publishEmailWorker({
      toml: TOML,
      script: "x",
      env: ENV,
      fetchImpl: fetchImpl([jsonResponse({ success: true, result: { id: 9 } })]),
      dryRun: false
    });
    expect(idNotString.detail).toMatch(/no version id/);

    const numericCreated = await publishEmailWorker({
      toml: TOML,
      script: "x",
      env: ENV,
      fetchImpl: fetchImpl([
        jsonResponse({ success: true, result: { id: "ver-8", metadata: { created_on: 9 } } }),
        jsonResponse({ success: true, result: {} })
      ]),
      dryRun: false
    });
    expect(numericCreated.ok).toBe(true);
    expect(numericCreated.deployedAt).toBeNull();

    const nonJson = await publishEmailWorker({
      toml: TOML,
      script: "x",
      env: ENV,
      fetchImpl: fetchImpl([new Response("nope", { status: 502 })]),
      dryRun: false
    });
    expect(nonJson.detail).toMatch(/non-JSON \(status 502\)/);

    const boom = await publishEmailWorker({
      toml: TOML,
      script: "x",
      env: ENV,
      fetchImpl: fetchImpl([(() => { throw new Error(`down ${TOKEN}`); }) as unknown as Response]),
      dryRun: false
    });
    expect(boom.detail).toMatch(/request failed: down/);
    expect(boom.detail).not.toContain(TOKEN);
    expect(boom.output).not.toContain(TOKEN);

    const stringThrow = await publishEmailWorker({
      toml: TOML,
      script: "x",
      env: ENV,
      fetchImpl: (async () => { throw "socket"; }) as typeof fetch,
      dryRun: false
    });
    expect(stringThrow.detail).toMatch(/socket/);

    const emptyErrors = await publishEmailWorker({
      toml: TOML,
      script: "x",
      env: ENV,
      fetchImpl: fetchImpl([jsonResponse({ success: false }, 401)]),
      dryRun: false
    });
    expect(emptyErrors.detail).toMatch(/status 401/);

    const blankMessages = await publishEmailWorker({
      toml: TOML,
      script: "x",
      env: ENV,
      fetchImpl: fetchImpl([jsonResponse({ success: false, errors: [{ message: "" }, { code: 1 }] }, 400)]),
      dryRun: false
    });
    expect(blankMessages.detail).toMatch(/status 400/);

    const arrayBody = await publishEmailWorker({
      toml: TOML,
      script: "x",
      env: ENV,
      fetchImpl: fetchImpl([jsonResponse([1], 500)]),
      dryRun: false
    });
    expect(arrayBody.detail).toMatch(/status 500/);

    const nullBody = await publishEmailWorker({
      toml: TOML,
      script: "x",
      env: ENV,
      fetchImpl: fetchImpl([jsonResponse(null, 500)]),
      dryRun: false
    });
    expect(nullBody.detail).toMatch(/status 500/);
  });
});

describe("read email worker deployment", () => {
  it("reads the real wrangler file and reports missing credentials", async () => {
    const status = await readEmailWorkerDeploymentFromDisk({
      workerDir: emailWorkerDir(),
      env: asEnv(),
      fetchImpl: vi.fn()
    });
    expect(status.scriptName).toBe("nc-email-inbound");
    expect(status.missingEnv).toEqual(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]);
    expect(status.error).toBeNull();
    expect(status.versionId).toBeNull();
  });

  it("names a missing wrangler file", async () => {
    const status = await readEmailWorkerDeploymentFromDisk({
      workerDir: "/no/such/worker",
      env: ENV,
      fetchImpl: vi.fn()
    });
    expect(status.error).toMatch(/wrangler.toml is not in this deployment/);
    expect(status.scriptName).toBe("");
  });

  it("picks the newest deployment and the highest percentage inside it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ew-"));
    await writeFile(join(dir, "wrangler.toml"), TOML);
    const fetchImpl = vi.fn(async (_url: string) => {
      return jsonResponse({
        success: true,
        result: {
          deployments: [
            null,
            2,
            { created_on: 5, versions: "nope" },
            {
              created_on: "2026-08-05T00:00:00.000Z",
              versions: [{ version_id: "old", percentage: 100 }]
            },
            {
              created_on: "2026-08-27T23:53:12.867833Z",
              versions: [
                null,
                "skip",
                { version_id: "", percentage: 100 },
                { version_id: 4, percentage: 100 },
                { version_id: "unnumbered" },
                { version_id: "low", percentage: 10 },
                { version_id: "tied-first", percentage: 40 },
                { percentage: 90 },
                { version_id: "high", percentage: 90 },
                { version_id: "also-high", percentage: 90 }
              ]
            },
            {
              created_on: "2026-08-27T23:53:12.867833Z",
              versions: [{ version_id: "same-time-later", percentage: 100 }]
            }
          ]
        }
      });
    });
    try {
      const status = await readEmailWorkerDeploymentFromDisk({
        workerDir: dir,
        env: ENV,
        fetchImpl: fetchImpl as typeof fetch
      });
      expect(status.versionId).toBe("high");
      expect(status.deployedAt).toBe("2026-08-27T23:53:12.867833Z");
      expect(status.error).toBeNull();
      expect(String(fetchImpl.mock.calls[0][0])).toContain("/deployments");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("reports an empty list, a bad envelope, and a broken toml", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ew-"));
    await writeFile(join(dir, "wrangler.toml"), TOML);
    try {
      const empty = await readEmailWorkerDeploymentFromDisk({
        workerDir: dir,
        env: ENV,
        fetchImpl: (async () => jsonResponse({ success: true, result: { deployments: [] } })) as typeof fetch
      });
      expect(empty.versionId).toBeNull();
      expect(empty.deployedAt).toBeNull();
      expect(empty.error).toBeNull();

      const noList = await readEmailWorkerDeploymentFromDisk({
        workerDir: dir,
        env: ENV,
        fetchImpl: (async () => jsonResponse({ success: true, result: { deployments: "no" } })) as typeof fetch
      });
      expect(noList.versionId).toBeNull();

      const notObject = await readEmailWorkerDeploymentFromDisk({
        workerDir: dir,
        env: ENV,
        fetchImpl: (async () => jsonResponse({ success: true, result: null })) as typeof fetch
      });
      expect(notObject.versionId).toBeNull();

      const numberResult = await readEmailWorkerDeploymentFromDisk({
        workerDir: dir,
        env: ENV,
        fetchImpl: (async () => jsonResponse({ success: true, result: 3 })) as typeof fetch
      });
      expect(numberResult.versionId).toBeNull();

      const undated = await readEmailWorkerDeploymentFromDisk({
        workerDir: dir,
        env: ENV,
        fetchImpl: (async () =>
          jsonResponse({
            success: true,
            result: { deployments: [{ versions: [{ version_id: "x", percentage: 1 }] }] }
          })) as typeof fetch
      });
      expect(undated.versionId).toBe("x");
      expect(undated.deployedAt).toBeNull();

      const failed = await readEmailWorkerDeploymentFromDisk({
        workerDir: dir,
        env: ENV,
        fetchImpl: (async () => jsonResponse({ success: false, errors: [{ message: `no ${TOKEN}` }] }, 403)) as typeof fetch
      });
      expect(failed.error).toMatch(/no /);
      expect(failed.error).not.toContain(TOKEN);

      await writeFile(join(dir, "wrangler.toml"), "nope = true");
      const bad = await readEmailWorkerDeploymentFromDisk({
        workerDir: dir,
        env: ENV,
        fetchImpl: vi.fn() as typeof fetch
      });
      expect(bad.error).toMatch(/unrecognized/);
      expect(bad.scriptName).toBe("");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("treats a deployment with no versions as a timestamp only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ew-"));
    await writeFile(join(dir, "wrangler.toml"), 'name = "n"\nmain = "m"\ncompatibility_date = "d"\n');
    try {
      const status = await readEmailWorkerDeploymentFromDisk({
        workerDir: dir,
        env: ENV,
        fetchImpl: (async () =>
          jsonResponse({
            success: true,
            result: { deployments: [{ created_on: "2026-01-01T00:00:00.000Z" }] }
          })) as typeof fetch
      });
      expect(status.scriptName).toBe("n");
      expect(status.versionId).toBeNull();
      expect(status.deployedAt).toBe("2026-01-01T00:00:00.000Z");
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
