import fs from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");

// The pinned brianlane/rowboat commit that production bootstrap and the
// integration compose files build from. Update this (and the five places
// below) together when the pin is deliberately bumped.
const EXPECTED_ROWBOAT_GIT_REF = "e24e3213f459551d03bebd8e351be7005137ea95";

function read(rel: string): string {
  return fs.readFileSync(join(ROOT, rel), "utf8");
}

function bootstrapRef(): string {
  const text = read("vps/scripts/bootstrap.sh");
  const match = text.match(
    /ROWBOAT_GIT_REF="\$\{ROWBOAT_GIT_REF:-([0-9a-f]{40})\}"/,
  );
  expect(match, "bootstrap.sh must set a ROWBOAT_GIT_REF default").not.toBeNull();
  return match![1];
}

function gitRefFile(): string {
  return read("vps/integration/real/rowboat-git-ref").trim();
}

function composeRefs(rel: string): string[] {
  const text = read(rel);
  const refs = [...text.matchAll(/rowboat\.git#([0-9a-f]{40}):apps\/rowboat/g)].map(
    (m) => m[1],
  );
  expect(refs.length, `${rel} must pin rowboat in its context URLs`).toBeGreaterThan(0);
  return refs;
}

describe("ROWBOAT_GIT_REF parity", () => {
  it("pins the same rowboat commit in all five places", () => {
    const refs = [
      bootstrapRef(),
      gitRefFile(),
      ...composeRefs("vps/integration/real/docker-compose.kvm2.yml"),
      ...composeRefs("vps/integration/real/docker-compose.kvm8.yml"),
    ];
    expect(refs).toHaveLength(5);
    for (const ref of refs) {
      expect(ref).toBe(EXPECTED_ROWBOAT_GIT_REF);
    }
  });
});
