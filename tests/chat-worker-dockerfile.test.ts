import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WORKER_DIR = join(__dirname, "..", "vps", "chat-worker");

/**
 * The chat-worker Dockerfile COPYs an explicit list of source files rather
 * than the whole directory. Forgetting to add a newly imported sibling
 * module crash-loops the worker in production with ERR_MODULE_NOT_FOUND
 * (this happened with email-tool.mjs). Guard: every local .mjs module that
 * worker.mjs imports must appear in a Dockerfile COPY instruction.
 */
describe("chat-worker Dockerfile", () => {
  const workerSrc = readFileSync(join(WORKER_DIR, "worker.mjs"), "utf8");
  const dockerfile = readFileSync(join(WORKER_DIR, "Dockerfile"), "utf8");
  const copied = new Set(
    dockerfile
      .split("\n")
      .filter((line) => line.trimStart().startsWith("COPY"))
      .flatMap((line) => line.split(/\s+/))
      .filter((t) => t.endsWith(".mjs"))
  );

  it("copies every local .mjs module imported by worker.mjs", () => {
    const imported = [...workerSrc.matchAll(/from\s+"\.\/([\w-]+\.mjs)"/g)].map((m) => m[1]);
    expect(imported.length).toBeGreaterThan(0);

    for (const file of ["worker.mjs", ...imported]) {
      expect(copied.has(file), `${file} missing from Dockerfile COPY`).toBe(true);
    }
  });

  it("copies every local .mjs those modules import in turn", () => {
    // One level deeper, because a helper module pulled in by email-tool.mjs
    // (or any other copied sibling) would fail exactly the same way at
    // container startup with ERR_MODULE_NOT_FOUND.
    const missing: string[] = [];
    for (const entry of [...copied]) {
      let source: string;
      try {
        source = readFileSync(join(WORKER_DIR, entry), "utf8");
      } catch {
        continue; // a copied file that does not exist is a build failure, not a runtime one
      }
      for (const dep of [...source.matchAll(/from\s+"\.\/([\w-]+\.mjs)"/g)].map((m) => m[1])) {
        if (!copied.has(dep)) missing.push(`${entry} -> ${dep}`);
      }
    }
    expect(missing, `transitively imported but not copied: ${missing.join(", ")}`).toEqual([]);
  });
});
