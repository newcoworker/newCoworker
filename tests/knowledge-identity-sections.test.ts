process.env.KNOWLEDGE_CONTRADICTION_HOLDOFF_ENABLED = "true"; // pragma: allowlist secret
/**
 * Identity-section splice core (get/update_business_knowledge).
 *
 * The property that matters most: splicing one section leaves every other
 * byte of the document untouched, and there is no code path that accepts a
 * whole replacement document. The splitter's reassembly (join sections with
 * "\n") must be byte-faithful or the "untouched" guarantee silently lies.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const supabaseStub = vi.hoisted(() => {
  const stub = {
    result: { data: { identity_md: "## Only\nbody" } as unknown, error: null as { message: string } | null },
    from: (_table: string) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => stub.result
        })
      })
    })
  };
  return stub;
});

// Mocked at module level so the PRODUCTION default deps (no injection) are a
// real, covered path: the identity editor pipeline modules never run for real
// in unit tests (patchBusinessConfig hits Supabase; the schedulers use
// next/server after()).
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => supabaseStub)
}));
vi.mock("@/lib/db/configs", () => ({
  patchBusinessConfig: vi.fn(async () => undefined)
}));
vi.mock("@/lib/memory/schedule-longform-extract", () => ({
  scheduleLongFormGraphExtract: vi.fn()
}));
vi.mock("@/lib/vps/schedule-vault-sync", () => ({ scheduleVaultSync: vi.fn() }));

import { patchBusinessConfig } from "@/lib/db/configs";
import { scheduleLongFormGraphExtract } from "@/lib/memory/schedule-longform-extract";
import { scheduleVaultSync } from "@/lib/vps/schedule-vault-sync";
import {
  appendIdentitySection,
  KNOWLEDGE_SPLICE_MAX_CHARS,
  readBusinessKnowledge,
  replaceIdentitySection,
  splitIdentitySections,
  updateBusinessKnowledgeCore
} from "@/lib/knowledge-tools/identity-sections";
import { BUSINESS_CONFIG_IDENTITY_MD_MAX_CHARS } from "@/lib/vault/business-config-markdown-limits";

const DOC = [
  "Intro line about the business.",
  "",
  "## Services",
  "- Scar revision",
  "- Consultations",
  "",
  "## Pricing",
  "Consults are free.",
  "",
  "### Pricing notes",
  "Custom quotes stay with Selena."
].join("\n");

describe("splitIdentitySections", () => {
  it("splits on headings, keeps an intro block, and reassembles byte-for-byte", () => {
    const sections = splitIdentitySections(DOC);
    expect(sections.map((s) => [s.index, s.heading])).toEqual([
      [0, null],
      [1, "Services"],
      [2, "Pricing"],
      [3, "Pricing notes"]
    ]);
    expect(sections.map((s) => s.content).join("\n")).toBe(DOC);
  });

  it("returns [] for an empty document", () => {
    expect(splitIdentitySections("")).toEqual([]);
  });

  it("folds a whitespace-only leader into the first heading section", () => {
    const doc = "\n\n## Hours\nMon-Fri";
    const sections = splitIdentitySections(doc);
    expect(sections).toHaveLength(1);
    expect(sections[0].heading).toBe("Hours");
    expect(sections[0].content).toBe(doc);
  });

  it("handles a document with no headings as one intro section", () => {
    const doc = "Just two devices listed.\nNo structure at all.";
    const sections = splitIdentitySections(doc);
    expect(sections).toEqual([{ index: 0, heading: null, content: doc }]);
  });
});

describe("replaceIdentitySection", () => {
  it("replaces one section's body by heading, preserving its heading line and every other byte", () => {
    const result = replaceIdentitySection(DOC, { heading: "pricing" }, "Consults are $150.");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.next).toBe(
      [
        "Intro line about the business.",
        "",
        "## Services",
        "- Scar revision",
        "- Consultations",
        "",
        "## Pricing",
        "Consults are $150.",
        "### Pricing notes",
        "Custom quotes stay with Selena."
      ].join("\n")
    );
  });

  it("replaces by index, including the intro block (which has no heading line)", () => {
    const result = replaceIdentitySection(DOC, { index: 0 }, "New intro.");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.next.startsWith("New intro.\n## Services")).toBe(true);
    expect(result.next).toContain("Custom quotes stay with Selena.");
  });

  it("prefers index over heading when both are passed", () => {
    const result = replaceIdentitySection(
      DOC,
      { index: 1, heading: "Pricing" },
      "- Everything"
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.next).toContain("## Services\n- Everything");
    expect(result.next).toContain("Consults are free.");
  });

  it("refuses a missing heading and lists the sections", () => {
    const result = replaceIdentitySection(DOC, { heading: "Refunds" }, "x");
    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining('No section named "Refunds"')
    });
    if (!result.ok) expect(result.message).toContain("1: Services");
  });

  it("refuses an ambiguous heading and points at section_index", () => {
    const doc = "## Notes\na\n## Notes\nb";
    const result = replaceIdentitySection(doc, { heading: "Notes" }, "c");
    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining("section_index")
    });
  });

  it("refuses a missing index and an unspecified target", () => {
    expect(replaceIdentitySection(DOC, { index: 9 }, "x")).toEqual({
      ok: false,
      message: expect.stringContaining("No section at index 9")
    });
    expect(replaceIdentitySection(DOC, {}, "x")).toEqual({
      ok: false,
      message: expect.stringContaining("section_heading or section_index")
    });
  });

  it("refuses empty content, oversized content, and an oversized result", () => {
    expect(replaceIdentitySection(DOC, { heading: "Pricing" }, "   ")).toEqual({
      ok: false,
      message: expect.stringContaining("empty")
    });
    expect(
      replaceIdentitySection(DOC, { heading: "Pricing" }, "x".repeat(KNOWLEDGE_SPLICE_MAX_CHARS + 1))
    ).toEqual({ ok: false, message: expect.stringContaining("per-edit limit") });
    // The untouched section A stays at ~30k, so a 7k replacement of B's
    // body pushes the reassembled document over the 32k cap.
    const bigDoc = `## A\n${"y".repeat(BUSINESS_CONFIG_IDENTITY_MD_MAX_CHARS - 2_000)}\n## B\nshort`;
    const result = replaceIdentitySection(bigDoc, { heading: "B" }, "z".repeat(7_000));
    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining(String(BUSINESS_CONFIG_IDENTITY_MD_MAX_CHARS))
    });
  });

  it("refuses an edit that would blank the whole document (empty-content cap)", () => {
    // Blanking is only reachable through blank content, which the per-splice
    // cap refuses before any document math; a non-blank splice always leaves
    // a non-blank document because every other section survives verbatim.
    const result = replaceIdentitySection("plain text only", { index: 0 }, " ");
    expect(result.ok).toBe(false);
  });

  it("keeps the heading when a whitespace leader was folded into the first section", () => {
    // Bugbot Medium (PR #1379): the folded leader made lines[0] a blank
    // line, so "preserve the heading line" preserved the blank and DROPPED
    // the "## Hours" heading, leaving the body unaddressable by heading.
    const doc = "\n\n## Hours\nMon-Fri 9-5";
    const result = replaceIdentitySection(doc, { heading: "Hours" }, "Tue-Sat 10-4");
    expect(result).toEqual({ ok: true, next: "\n\n## Hours\nTue-Sat 10-4" });
  });

  it("strips one leading duplicate of the section's own heading from the new content", () => {
    // Bugbot Medium (PR #1379): the get payload is what a model pastes back
    // in, so a content starting with the section's own heading must not
    // produce "## Pricing" twice.
    const result = replaceIdentitySection(
      DOC,
      { heading: "Pricing" },
      "## Pricing\nConsults are $150."
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.next.match(/^## Pricing$/gm)).toHaveLength(1);
      expect(result.next).toContain("## Pricing\nConsults are $150.");
    }
    // A DIFFERENT heading in the content is kept: only the duplicate goes.
    const kept = replaceIdentitySection(DOC, { heading: "Pricing" }, "## Fees\nSee site.");
    expect(kept.ok).toBe(true);
    if (kept.ok) expect(kept.next).toContain("## Pricing\n## Fees\nSee site.");
    // Content that is ONLY the duplicate heading refuses instead of blanking.
    const blank = replaceIdentitySection(DOC, { heading: "Pricing" }, "## Pricing");
    expect(blank).toEqual({
      ok: false,
      message: expect.stringContaining("duplicate heading")
    });
  });

  it("refuses a replace against an empty document, saying the document is empty", () => {
    const result = replaceIdentitySection("", { heading: "Pricing" }, "x");
    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining("the document is empty")
    });
  });

  it("treats a whitespace-only heading as an unspecified target", () => {
    const result = replaceIdentitySection(DOC, { heading: "   " }, "x");
    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining("section_heading or section_index")
    });
  });
});

describe("appendIdentitySection", () => {
  it("appends a heading-led section after the trimmed document end", () => {
    const result = appendIdentitySection(`${DOC}\n\n`, "## Refunds\nStore credit only.");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.next.endsWith("Custom quotes stay with Selena.\n\n## Refunds\nStore credit only.")).toBe(
      true
    );
  });

  it("becomes the whole document when the document is empty", () => {
    const result = appendIdentitySection("", "## Hours\nMon-Fri 9-5");
    expect(result).toEqual({ ok: true, next: "## Hours\nMon-Fri 9-5" });
  });

  it("refuses content that does not start with a markdown heading", () => {
    const result = appendIdentitySection(DOC, "Store credit only.");
    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining("markdown heading")
    });
  });

  it("applies the per-splice caps before the heading check", () => {
    expect(appendIdentitySection(DOC, "   ")).toEqual({
      ok: false,
      message: expect.stringContaining("empty")
    });
    expect(
      appendIdentitySection(DOC, `## X\n${"y".repeat(KNOWLEDGE_SPLICE_MAX_CHARS)}`)
    ).toEqual({ ok: false, message: expect.stringContaining("per-edit limit") });
  });
});

describe("readBusinessKnowledge / updateBusinessKnowledgeCore", () => {
  const readIdentity = vi.fn();
  const patchConfig = vi.fn();
  const scheduleGraphExtract = vi.fn();
  const scheduleVault = vi.fn();
  const deps = { readIdentity, patchConfig, scheduleGraphExtract, scheduleVault } as never;
  const BIZ = "11111111-1111-4111-8111-111111111111";

  beforeEach(() => {
    vi.clearAllMocks();
    readIdentity.mockResolvedValue({ exists: true, identityMd: DOC });
    patchConfig.mockResolvedValue(undefined);
    supabaseStub.result = { data: { identity_md: "## Only\nbody" }, error: null };
  });

  it("reads sections with BODY-only content (the heading lives in its own field)", async () => {
    const read = await readBusinessKnowledge(BIZ, deps);
    expect(read.total_chars).toBe(DOC.length);
    const pricing = read.sections.find((s) => s.heading === "Pricing");
    // The body must NOT re-include the heading line: the get payload is what
    // a model pastes back into a replace (Bugbot Medium on PR #1379).
    expect(pricing?.content).toBe("Consults are free.\n");
    expect(read.sections[0]).toEqual({
      index: 0,
      heading: null,
      content: "Intro line about the business.\n"
    });
  });

  it("a confirmed-missing config row reads as empty", async () => {
    readIdentity.mockResolvedValue({ exists: false, identityMd: "" });
    expect(await readBusinessKnowledge(BIZ, deps)).toEqual({ sections: [], total_chars: 0 });
  });

  it("a FAILED identity read throws instead of masquerading as an empty document", async () => {
    // getBusinessConfig collapses errors into null; the strict reader must
    // not, or an append after a blip would overwrite the whole identity
    // (Bugbot High on PR #1379).
    readIdentity.mockRejectedValue(new Error("readIdentityStrict: boom"));
    await expect(readBusinessKnowledge(BIZ, deps)).rejects.toThrow(/readIdentityStrict/);
    await expect(
      updateBusinessKnowledgeCore(
        BIZ,
        { mode: "append_section", content: "## X\ny" },
        deps
      )
    ).rejects.toThrow(/readIdentityStrict/);
    expect(patchConfig).not.toHaveBeenCalled();
  });

  it("writes a replace through the identity editor's exact pipeline", async () => {
    const result = await updateBusinessKnowledgeCore(
      BIZ,
      {
        mode: "replace",
        sectionHeading: "Pricing",
        content: "Consults are $150.",
        confirmRemoval: true
      },
      deps
    );
    expect(result.ok).toBe(true);
    const written = vi.mocked(patchConfig).mock.calls[0];
    expect(written[0]).toBe(BIZ);
    const next = (written[1] as { identity_md: string }).identity_md;
    expect(next).toContain("## Pricing\nConsults are $150.");
    expect(next).toContain("- Scar revision");
    // The dashboard editor's exact follow-ups: KG extract (identity, trust-3,
    // unattributed) and the vault sync to the live box.
    expect(scheduleGraphExtract).toHaveBeenCalledWith(BIZ, {
      text: next,
      source: "identity",
      attributedTo: null
    });
    expect(scheduleVault).toHaveBeenCalledWith(BIZ);
    if (result.ok) {
      expect(result.total_chars).toBe(next.length);
      const pricing = result.sections.find((s) => s.heading === "Pricing");
      expect(pricing?.content).toBe("Consults are $150.");
    }
  });

  it("appends through the same pipeline, addressing a confirmed-missing row as an empty doc", async () => {
    readIdentity.mockResolvedValue({ exists: false, identityMd: "" });
    const result = await updateBusinessKnowledgeCore(
      BIZ,
      { mode: "append_section", content: "## Hours\nMon-Fri 9-5" },
      deps
    );
    expect(result).toMatchObject({ ok: true, total_chars: "## Hours\nMon-Fri 9-5".length });
    expect(patchConfig).toHaveBeenCalledWith(BIZ, { identity_md: "## Hours\nMon-Fri 9-5" });
  });

  it("returns the splice refusal untouched and writes nothing", async () => {
    const result = await updateBusinessKnowledgeCore(
      BIZ,
      { mode: "replace", sectionHeading: "Refunds", content: "x" },
      deps
    );
    expect(result.ok).toBe(false);
    expect(patchConfig).not.toHaveBeenCalled();
    expect(scheduleGraphExtract).not.toHaveBeenCalled();
    expect(scheduleVault).not.toHaveBeenCalled();
  });

  it("refuses section content containing the [unconfirmed] redaction marker", async () => {
    // Bugbot (new thread): while a conflict is open the get tool
    // returns disputed values as [unconfirmed], and its description
    // told the model to edit from that read. A replace built from it
    // would save the literal marker over the real prices. The core
    // refuses any content carrying the marker, on replace and on
    // append, before any read or write.
    const replace = await updateBusinessKnowledgeCore(
      BIZ,
      {
        mode: "replace",
        sectionHeading: "Pricing",
        content: "Consults are [unconfirmed]."
      },
      deps
    );
    expect(replace.ok).toBe(false);
    if (!replace.ok) expect(replace.message).toMatch(/\[unconfirmed\]/);
    const append = await updateBusinessKnowledgeCore(
      BIZ,
      { mode: "append_section", content: "## Pricing\nConsults are [unconfirmed]." },
      deps
    );
    expect(append.ok).toBe(false);
    if (!append.ok) expect(append.message).toMatch(/\[unconfirmed\]/);
    expect(patchConfig).not.toHaveBeenCalled();
    expect(scheduleGraphExtract).not.toHaveBeenCalled();
    expect(scheduleVault).not.toHaveBeenCalled();
  });

  it("an unconfirmed replace that removes lines stages the diff and writes nothing", async () => {
    const result = await updateBusinessKnowledgeCore(
      BIZ,
      { mode: "replace", sectionHeading: "Pricing", content: "Consults are $150." },
      deps
    );
    expect(result).toMatchObject({
      ok: false,
      needsConfirmation: true,
      removedLines: ["Consults are free."]
    });
    expect(patchConfig).not.toHaveBeenCalled();
    expect(scheduleGraphExtract).not.toHaveBeenCalled();
    expect(scheduleVault).not.toHaveBeenCalled();
  });

  it("an explicitly declined replace (confirmRemoval false) also writes nothing", async () => {
    const result = await updateBusinessKnowledgeCore(
      BIZ,
      {
        mode: "replace",
        sectionHeading: "Pricing",
        content: "Consults are $150.",
        confirmRemoval: false
      },
      deps
    );
    expect(result).toMatchObject({ ok: false, needsConfirmation: true });
    expect(patchConfig).not.toHaveBeenCalled();
  });

  it("a replace that removes no line applies without confirmation (pure add)", async () => {
    const result = await updateBusinessKnowledgeCore(
      BIZ,
      {
        mode: "replace",
        sectionHeading: "Pricing",
        content: "Consults are free.\nWalk-ins welcome."
      },
      deps
    );
    expect(result.ok).toBe(true);
    expect(patchConfig).toHaveBeenCalled();
  });

  it("passes sectionIndex through for index-addressed replaces", async () => {
    const result = await updateBusinessKnowledgeCore(
      BIZ,
      { mode: "replace", sectionIndex: 0, content: "New intro.", confirmRemoval: true },
      deps
    );
    expect(result.ok).toBe(true);
    expect((vi.mocked(patchConfig).mock.calls[0][1] as { identity_md: string }).identity_md).toContain(
      "New intro."
    );
  });

  it("uses the production pipeline modules when no deps are injected", async () => {
    const read = await readBusinessKnowledge(BIZ);
    expect(read.sections[0].heading).toBe("Only");
    expect(read.sections[0].content).toBe("body");

    const result = await updateBusinessKnowledgeCore(BIZ, {
      mode: "replace",
      sectionHeading: "Only",
      content: "new body",
      confirmRemoval: true
    });
    expect(result.ok).toBe(true);
    expect(vi.mocked(patchBusinessConfig)).toHaveBeenCalledWith(BIZ, {
      identity_md: "## Only\nnew body"
    });
    expect(vi.mocked(scheduleLongFormGraphExtract)).toHaveBeenCalledWith(BIZ, {
      text: "## Only\nnew body",
      source: "identity",
      attributedTo: null
    });
    expect(vi.mocked(scheduleVaultSync)).toHaveBeenCalledWith(BIZ);
    // The injected-deps tests must not have leaked into the defaults.
    expect(readIdentity).not.toHaveBeenCalled();
  });

  it("the strict default read throws on a query error and treats no-row as missing", async () => {
    supabaseStub.result = { data: null, error: { message: "boom" } };
    await expect(readBusinessKnowledge(BIZ)).rejects.toThrow(/readIdentityStrict: boom/);
    supabaseStub.result = { data: null, error: null };
    expect(await readBusinessKnowledge(BIZ)).toEqual({ sections: [], total_chars: 0 });
    // A malformed identity_md value degrades to an empty string, not a crash.
    supabaseStub.result = { data: { identity_md: 42 }, error: null };
    expect(await readBusinessKnowledge(BIZ)).toEqual({ sections: [], total_chars: 0 });
  });
});
