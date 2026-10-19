/**
 * Deploy cloudflare/email-worker from the admin fleet page.
 *
 * Push-to-main does not publish this worker. The fleet op bundles the
 * source in this deployment and uploads a Workers version, then points
 * 100% of traffic at that version. secret_text bindings already on the
 * script (EMAIL_INBOUND_SECRET, SUPABASE_SERVICE_ROLE_KEY) are kept.
 * Plain-text vars are replaced from wrangler.toml.
 *
 * Needs CLOUDFLARE_API_TOKEN (Workers Scripts Read and Write) and
 * CLOUDFLARE_ACCOUNT_ID on the deployment. The same names provision
 * tunnels. Read is what the fleet page uses to show the version Cloudflare
 * is serving.
 */

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import PostalMime from "postal-mime";
import { redactSecrets, secretValuesFromEnv } from "@/lib/admin/ops-redact";

const REQUIRED_ENV = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"] as const;
const MODULE_NAME = "index.js";
const DEPLOY_MESSAGE = "Deployed from the admin fleet page";

export type EmailWorkerOutcome = {
  ok: boolean;
  detail: string;
  output: string;
  versionId: string | null;
  deployedAt: string | null;
  scriptName: string;
};

export type EmailWorkerStatus = {
  scriptName: string;
  versionId: string | null;
  deployedAt: string | null;
  missingEnv: string[];
  error: string | null;
};

type EmailWorkerConfig = {
  name: string;
  main: string;
  compatibilityDate: string;
  compatibilityFlags: string[];
  vars: Record<string, string>;
};

type BuiltFile = { text: string };
type BundleBuild = (entryPath: string) => Promise<{ outputFiles?: BuiltFile[] }>;

function textOf(value: unknown): string {
  if (value instanceof Error) return value.message || "request failed";
  if (typeof value === "string" && value) return value;
  return "request failed";
}

function scrub(text: string, env: NodeJS.ProcessEnv): string {
  return redactSecrets(text, secretValuesFromEnv(env));
}

function credentials(env: NodeJS.ProcessEnv): { token: string; account: string; missing: string[] } {
  const token = (env.CLOUDFLARE_API_TOKEN ?? "").trim();
  const account = (env.CLOUDFLARE_ACCOUNT_ID ?? "").trim();
  const present = { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account };
  return { token, account, missing: REQUIRED_ENV.filter((key) => !present[key]) };
}

function parseEmailWorkerConfig(
  toml: string
): { ok: true; config: EmailWorkerConfig } | { ok: false; message: string } {
  let name = "";
  let main = "";
  let compatibilityDate = "";
  const compatibilityFlags: string[] = [];
  const vars: Record<string, string> = {};
  let inVars = false;
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      inVars = line === "[vars]";
      continue;
    }
    if (inVars) {
      const match = /^([A-Za-z0-9_]+)\s*=\s*"([^"]*)"\s*$/.exec(line);
      if (!match) return { ok: false, message: `wrangler.toml var is not a quoted string: ${line}` };
      vars[match[1]] = match[2];
      continue;
    }
    const flags = /^compatibility_flags\s*=\s*\[(.*)\]\s*$/.exec(line);
    if (flags) {
      const inner = flags[1].trim();
      if (inner) {
        for (const part of inner.split(",")) {
          const item = /^"([^"]*)"$/.exec(part.trim());
          if (!item) return { ok: false, message: "wrangler.toml compatibility_flags must be quoted strings" };
          compatibilityFlags.push(item[1]);
        }
      }
      continue;
    }
    const field = /^(name|main|compatibility_date)\s*=\s*"([^"]*)"\s*$/.exec(line);
    if (!field) return { ok: false, message: `wrangler.toml has an unrecognized line: ${line}` };
    if (field[1] === "name") name = field[2];
    else if (field[1] === "main") main = field[2];
    else compatibilityDate = field[2];
  }
  if (!name || !main || !compatibilityDate) {
    return { ok: false, message: "wrangler.toml is missing name, main, or compatibility_date" };
  }
  return { ok: true, config: { name, main, compatibilityDate, compatibilityFlags, vars } };
}

function failureMessage(body: unknown, status: number): string {
  if (!body || typeof body !== "object") return `status ${status}`;
  const errors = (body as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return `status ${status}`;
  const messages: string[] = [];
  for (const item of errors) {
    if (!item || typeof item !== "object") continue;
    const message = (item as { message?: unknown }).message;
    if (typeof message === "string" && message) messages.push(message);
  }
  return messages.length ? messages.join("; ") : `status ${status}`;
}

async function cfCall(
  fetchImpl: typeof fetch,
  url: string,
  token: string,
  init: RequestInit
): Promise<{ ok: true; result: unknown } | { ok: false; message: string }> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      ...init,
      redirect: "error",
      headers: {
        ...(init.headers ?? {}),
        authorization: `Bearer ${token}`
      }
    });
  } catch (err) {
    return { ok: false, message: `Cloudflare API request failed: ${textOf(err)}` };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { ok: false, message: `Cloudflare API returned non-JSON (status ${res.status})` };
  }
  if (!body || typeof body !== "object" || (body as { success?: unknown }).success !== true) {
    return { ok: false, message: `Cloudflare API failed: ${failureMessage(body, res.status)}` };
  }
  return { ok: true, result: (body as { result?: unknown }).result };
}

function versionFields(
  result: unknown
): { ok: true; id: string; createdOn: string | null } | { ok: false; message: string } {
  if (!result || typeof result !== "object") {
    return { ok: false, message: "Cloudflare version response had no version id" };
  }
  const id = (result as { id?: unknown }).id;
  if (typeof id !== "string" || !id) {
    return { ok: false, message: "Cloudflare version response had no version id" };
  }
  const metadata = (result as { metadata?: unknown }).metadata;
  if (!metadata || typeof metadata !== "object") return { ok: true, id, createdOn: null };
  const created = (metadata as { created_on?: unknown }).created_on;
  return { ok: true, id, createdOn: typeof created === "string" && created ? created : null };
}

function deploymentTime(result: unknown, fallback: string | null): string | null {
  if (!result || typeof result !== "object") return fallback;
  const created = (result as { created_on?: unknown }).created_on;
  if (typeof created === "string" && created) return created;
  return fallback;
}

function pickServing(result: unknown): { versionId: string | null; deployedAt: string | null } {
  if (!result || typeof result !== "object") return { versionId: null, deployedAt: null };
  const rawList = (result as { deployments?: unknown }).deployments;
  if (!Array.isArray(rawList)) return { versionId: null, deployedAt: null };
  const rows = rawList.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const createdOn = (item as { created_on?: unknown }).created_on;
    const versions = (item as { versions?: unknown }).versions;
    return [
      {
        createdOn: typeof createdOn === "string" ? createdOn : "",
        versions: Array.isArray(versions) ? versions : []
      }
    ];
  });
  // Newest stamp first. An equal stamp keeps array order (stable sort).
  rows.sort((a, b) => b.createdOn.localeCompare(a.createdOn));
  const newest = rows[0];
  if (!newest) return { versionId: null, deployedAt: null };
  let bestId = "";
  let bestPct = -1;
  for (const version of newest.versions) {
    if (!version || typeof version !== "object") continue;
    const id = (version as { version_id?: unknown }).version_id;
    if (typeof id !== "string" || !id) continue;
    const percentage = (version as { percentage?: unknown }).percentage;
    const pct = typeof percentage === "number" ? percentage : 0;
    if (pct > bestPct) {
      bestPct = pct;
      bestId = id;
    }
  }
  return { versionId: bestId || null, deployedAt: newest.createdOn || null };
}

function reportLines(config: EmailWorkerConfig, script: string, missing: string[]): string[] {
  const flags = config.compatibilityFlags.join(",");
  const varNames = Object.keys(config.vars).join(", ") || "(none)";
  const sha = createHash("sha256").update(script).digest("hex").slice(0, 12);
  return [
    `script ${config.name}`,
    `module ${MODULE_NAME} (${script.length} bytes, sha ${sha})`,
    `compatibility ${config.compatibilityDate} ${flags}`,
    `vars ${varNames}`,
    `parser ${PostalMime.name}`,
    "keep secret_text bindings already on the worker",
    missing.length ? `missing ${missing.join(", ")}` : "cloudflare credentials present"
  ];
}

function outcome(
  env: NodeJS.ProcessEnv,
  fields: EmailWorkerOutcome
): EmailWorkerOutcome {
  return {
    ...fields,
    detail: scrub(fields.detail, env),
    output: scrub(fields.output, env)
  };
}

function uploadMetadata(config: EmailWorkerConfig): Record<string, unknown> {
  return {
    main_module: MODULE_NAME,
    compatibility_date: config.compatibilityDate,
    compatibility_flags: config.compatibilityFlags,
    bindings: Object.entries(config.vars).map(([name, text]) => ({ type: "plain_text", name, text })),
    keep_bindings: ["secret_text"],
    annotations: { "workers/message": DEPLOY_MESSAGE }
  };
}

async function defaultBuild(entryPath: string): Promise<{ outputFiles?: BuiltFile[] }> {
  const esbuild = await import("esbuild");
  const result = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    write: false,
    logLevel: "silent"
  });
  return { outputFiles: result.outputFiles!.map((file) => ({ text: file.text })) };
}

export async function bundleEmailWorker(entryPath: string, build: BundleBuild = defaultBuild): Promise<string> {
  let built: { outputFiles?: BuiltFile[] };
  try {
    built = await build(entryPath);
  } catch (err) {
    throw new Error(`email worker bundle failed: ${textOf(err)}`);
  }
  const file = built.outputFiles?.[0];
  if (!file || file.text.length === 0) throw new Error("email worker bundle produced no output");
  return file.text;
}

export function emailWorkerDir(cwd = process.cwd()): string {
  return path.join(cwd, "cloudflare", "email-worker");
}

export async function publishEmailWorker(input: {
  toml: string;
  script: string;
  env: NodeJS.ProcessEnv;
  fetchImpl: typeof fetch;
  dryRun: boolean;
}): Promise<EmailWorkerOutcome> {
  const parsed = parseEmailWorkerConfig(input.toml);
  if (!parsed.ok) {
    return outcome(input.env, {
      ok: false,
      detail: parsed.message,
      output: parsed.message,
      versionId: null,
      deployedAt: null,
      scriptName: ""
    });
  }
  const config = parsed.config;
  const { token, account, missing } = credentials(input.env);
  const lines = reportLines(config, input.script, missing);
  if (input.dryRun || missing.length > 0) {
    return outcome(input.env, {
      ok: input.dryRun && missing.length === 0,
      detail: missing.length ? `missing ${missing.join(", ")}` : "dry-run",
      output: lines.join("\n"),
      versionId: null,
      deployedAt: null,
      scriptName: config.name
    });
  }
  const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/workers/scripts/${encodeURIComponent(config.name)}`;
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(uploadMetadata(config))], { type: "application/json" }));
  form.append(MODULE_NAME, new Blob([input.script], { type: "application/javascript+module" }), MODULE_NAME);
  const uploaded = await cfCall(input.fetchImpl, `${base}/versions`, token, { method: "POST", body: form });
  if (!uploaded.ok) {
    return outcome(input.env, {
      ok: false,
      detail: uploaded.message,
      output: `${lines.join("\n")}\n${uploaded.message}`,
      versionId: null,
      deployedAt: null,
      scriptName: config.name
    });
  }
  const version = versionFields(uploaded.result);
  if (!version.ok) {
    return outcome(input.env, {
      ok: false,
      detail: version.message,
      output: `${lines.join("\n")}\n${version.message}`,
      versionId: null,
      deployedAt: null,
      scriptName: config.name
    });
  }
  const deployed = await cfCall(input.fetchImpl, `${base}/deployments`, token, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      strategy: "percentage",
      versions: [{ percentage: 100, version_id: version.id }],
      annotations: { "workers/message": DEPLOY_MESSAGE }
    })
  });
  if (!deployed.ok) {
    return outcome(input.env, {
      ok: false,
      detail: `version ${version.id} uploaded but not deployed: ${deployed.message}`,
      output: `${lines.join("\n")}\nversion ${version.id} not deployed\n${deployed.message}`,
      versionId: version.id,
      deployedAt: version.createdOn,
      scriptName: config.name
    });
  }
  const deployedAt = deploymentTime(deployed.result, version.createdOn);
  return outcome(input.env, {
    ok: true,
    detail: `version ${version.id}`,
    output: `${lines.join("\n")}\nversion ${version.id}\ndeployed_at ${deployedAt ?? "unknown"}`,
    versionId: version.id,
    deployedAt,
    scriptName: config.name
  });
}

async function readFromToml(
  toml: string,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch
): Promise<EmailWorkerStatus> {
  const parsed = parseEmailWorkerConfig(toml);
  if (!parsed.ok) {
    return {
      scriptName: "",
      versionId: null,
      deployedAt: null,
      missingEnv: [],
      error: scrub(parsed.message, env)
    };
  }
  const { token, account, missing } = credentials(env);
  if (missing.length > 0) {
    return {
      scriptName: parsed.config.name,
      versionId: null,
      deployedAt: null,
      missingEnv: missing,
      error: null
    };
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/workers/scripts/${encodeURIComponent(parsed.config.name)}/deployments`;
  const listed = await cfCall(fetchImpl, url, token, { method: "GET" });
  if (!listed.ok) {
    return {
      scriptName: parsed.config.name,
      versionId: null,
      deployedAt: null,
      missingEnv: [],
      error: scrub(listed.message, env)
    };
  }
  const serving = pickServing(listed.result);
  return {
    scriptName: parsed.config.name,
    versionId: serving.versionId,
    deployedAt: serving.deployedAt,
    missingEnv: [],
    error: null
  };
}

export async function readEmailWorkerDeploymentFromDisk(input: {
  workerDir: string;
  env: NodeJS.ProcessEnv;
  fetchImpl: typeof fetch;
}): Promise<EmailWorkerStatus> {
  let toml: string;
  try {
    toml = await fs.readFile(path.join(input.workerDir, "wrangler.toml"), "utf8");
  } catch (err) {
    return {
      scriptName: "",
      versionId: null,
      deployedAt: null,
      missingEnv: [],
      error: `wrangler.toml is not in this deployment: ${textOf(err)}`
    };
  }
  return readFromToml(toml, input.env, input.fetchImpl);
}
