import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AIFLOW_CAPTURE_HTML_LABEL,
  AIFLOW_CAPTURE_HTML_MAX_BYTES,
  AIFLOW_CAPTURE_HTML_MAX_FILES,
  AIFLOW_CAPTURE_HTML_MAX_TOTAL_BYTES,
  AIFLOW_CAPTURE_IMAGE_MAX_BYTES,
  AIFLOW_CAPTURE_IMAGE_MAX_COUNT,
  AIFLOW_CAPTURE_SIGNED_URL_TTL_S
} from "@/lib/ai-flows/capture-limits";
import { listAiFlowRunCaptures } from "@/lib/ai-flows/db";

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn()
}));

import { createSupabaseServiceClient } from "@/lib/supabase/server";

const BIZ = "11111111-1111-4111-8111-111111111111";
const RUN = "44444444-4444-4444-8444-444444444444";

type Listed = {
  name?: unknown;
  id?: string | null;
  updated_at?: unknown;
  metadata?: unknown;
};

function bytesOf(source: Uint8Array): ArrayBuffer {
  return source.buffer.slice(
    source.byteOffset,
    source.byteOffset + source.byteLength
  ) as ArrayBuffer;
}

const ROOT = `${BIZ}/${RUN}`;

function makeStorage(opts: {
  files?: Listed[];
  /** Full storage prefix to the rows in that folder. Overrides `files`. */
  tree?: Record<string, Listed[]>;
  listError?: { message: string } | null;
  listNull?: boolean;
  ignoreLimit?: boolean;
  signed?: Array<{ path: string | null; signedUrl: string | null }> | null;
  signedError?: { message: string } | null;
  downloads?: Record<
    string,
    { error?: { message: string } | null; bytes?: Uint8Array; nullData?: boolean }
  >;
}) {
  const files = opts.files ?? [];
  const list = vi.fn(async (prefix: string, options?: { limit?: number; offset?: number }) => {
    if (opts.listError) return { data: null, error: opts.listError };
    if (opts.listNull) return { data: null, error: null };
    const all = opts.tree ? (opts.tree[prefix] ?? []) : files;
    const offset = options?.offset ?? 0;
    if (opts.ignoreLimit) {
      return { data: offset > 0 ? [] : all, error: null };
    }
    const limit = options?.limit ?? 100;
    return { data: all.slice(offset, offset + limit), error: null };
  });
  const createSignedUrls = vi.fn(async (paths: string[]) => {
    if (opts.signedError) return { data: null, error: opts.signedError };
    if (opts.signed) return { data: opts.signed, error: null };
    return {
      data: paths.map((path) => ({ path, signedUrl: `https://signed.example/${path}` })),
      error: null
    };
  });
  const download = vi.fn(async (path: string) => {
    const spec = opts.downloads?.[path];
    if (!spec || spec.error) return { data: null, error: spec?.error ?? { message: "missing" } };
    if (spec.nullData || !spec.bytes) return { data: null, error: null };
    const bytes = spec.bytes;
    return { data: { arrayBuffer: async () => bytesOf(bytes) }, error: null };
  });
  const from = vi.fn(() => ({ list, createSignedUrls, download }));
  return { list, createSignedUrls, download, from, db: { storage: { from } } };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("listAiFlowRunCaptures", () => {
  it("rejects an id that is not a uuid before touching storage", async () => {
    const storage = makeStorage({});
    await expect(listAiFlowRunCaptures("not-a-uuid", RUN, undefined, storage.db as never)).rejects.toThrow(
      "listAiFlowRunCaptures: invalid id"
    );
    await expect(listAiFlowRunCaptures(BIZ, "../other", undefined, storage.db as never)).rejects.toThrow(
      "listAiFlowRunCaptures: invalid id"
    );
    expect(storage.from).not.toHaveBeenCalled();
    expect(createSupabaseServiceClient).not.toHaveBeenCalled();
  });

  it("returns an empty list when the folder is empty or the list payload is null", async () => {
    for (const opts of [{ files: [] }, { listNull: true }]) {
      const storage = makeStorage(opts);
      const out = await listAiFlowRunCaptures(BIZ, RUN, undefined, storage.db as never);
      expect(out).toEqual({
        run_id: RUN,
        business_id: BIZ,
        expires_in_seconds: AIFLOW_CAPTURE_SIGNED_URL_TTL_S,
        captures: [],
        image_note: null,
        html_note: null,
        skipped_unrecognized: 0,
        skipped_note: null,
        truncated_note: null,
        images: []
      });
      expect(storage.createSignedUrls).not.toHaveBeenCalled();
      expect(storage.download).not.toHaveBeenCalled();
    }
  });

  it("throws when the folder list fails, instead of looking like an empty run", async () => {
    const storage = makeStorage({ listError: { message: "bucket down" } });
    await expect(listAiFlowRunCaptures(BIZ, RUN, undefined, storage.db as never)).rejects.toThrow(
      "listAiFlowRunCaptures: bucket down"
    );
    expect(storage.from).toHaveBeenCalledWith("aiflow-screenshots");
  });

  it("groups jpg and html, signs them, and skips names that are not captures", async () => {
    const storage = makeStorage({
      files: [
        { name: "notes.txt", updated_at: "2026-10-01T00:00:00.000Z", metadata: { size: 1 } },
        { name: 12, updated_at: "2026-10-01T00:00:00.000Z", metadata: { size: 1 } },
        {
          name: "step-2.jpg",
          updated_at: "2026-10-02T00:00:00.000Z",
          metadata: { size: 20 }
        },
        {
          name: "step-1-before.html",
          updated_at: null,
          metadata: { contentLength: 30 }
        },
        {
          name: "step-1.jpg",
          updated_at: "2026-10-01T00:00:00.000Z",
          metadata: { size: 0 }
        },
        {
          name: "step-1.html",
          updated_at: "2026-10-01T00:00:01.000Z",
          metadata: null
        },
        { name: "step-1.png", metadata: { size: "12" } },
        { name: "step-3.jpg", metadata: { size: Number.NaN } },
        { name: "step-4.jpg" }
      ]
    });
    const out = await listAiFlowRunCaptures(BIZ, RUN, undefined, storage.db as never);
    expect(storage.list).toHaveBeenCalledWith(`${BIZ}/${RUN}`, {
      limit: 100,
      offset: 0,
      sortBy: { column: "name", order: "asc" }
    });
    expect(storage.createSignedUrls).toHaveBeenCalledWith(
      [
        `${BIZ}/${RUN}/step-1.jpg`,
        `${BIZ}/${RUN}/step-1.html`,
        `${BIZ}/${RUN}/step-1-before.html`,
        `${BIZ}/${RUN}/step-2.jpg`,
        `${BIZ}/${RUN}/step-3.jpg`,
        `${BIZ}/${RUN}/step-4.jpg`
      ],
      AIFLOW_CAPTURE_SIGNED_URL_TTL_S
    );
    expect(out.captures.map((c) => [c.step, c.variant, c.screenshot_size, c.html_size])).toEqual([
      [1, null, 0, null],
      [1, "before", null, 30],
      [2, null, 20, null],
      [3, null, null, null],
      [4, null, null, null]
    ]);
    expect(out.captures[0].screenshot_url).toBe(`https://signed.example/${BIZ}/${RUN}/step-1.jpg`);
    expect(out.captures[0].html_url).toBe(`https://signed.example/${BIZ}/${RUN}/step-1.html`);
    expect(out.captures[0].screenshot_updated_at).toBe("2026-10-01T00:00:00.000Z");
    expect(out.captures[1].html_updated_at).toBeNull();
    expect(out.captures[1].screenshot_path).toBeNull();
    expect(out.captures[1].screenshot_url).toBeNull();
    expect(out.captures[0].attempt).toBeNull();
    expect(out.captures[0].action).toBeNull();
    expect(out.captures[0].phase).toBeNull();
    expect(out.captures[0].manifest_path).toBeNull();
    expect(out.images).toEqual([]);
    expect(out.image_note).toBeNull();
    expect(out.skipped_unrecognized).toBe(3);
    expect(out.skipped_note).toBe(
      "3 stored objects did not match a capture name and were left out."
    );
  });

  it("leaves urls empty when signing fails, and skips a signature that did not come back", async () => {
    const failed = makeStorage({
      files: [{ name: "step-1.jpg", updated_at: "2026-10-01T00:00:00.000Z", metadata: { size: 4 } }],
      signedError: { message: "denied" }
    });
    const denied = await listAiFlowRunCaptures(BIZ, RUN, undefined, failed.db as never);
    expect(denied.captures[0].screenshot_url).toBeNull();
    expect(denied.captures[0].screenshot_path).toBe(`${BIZ}/${RUN}/step-1.jpg`);

    const partial = makeStorage({
      files: [
        { name: "step-1.jpg", metadata: { size: 4 } },
        { name: "step-1.html", metadata: { size: 5 } }
      ],
      signed: [
        { path: `${BIZ}/${RUN}/step-1.jpg`, signedUrl: "https://signed.example/jpg" },
        { path: null, signedUrl: "https://orphan" },
        { path: `${BIZ}/${RUN}/step-1.html`, signedUrl: null }
      ]
    });
    const out = await listAiFlowRunCaptures(BIZ, RUN, undefined, partial.db as never);
    expect(out.captures[0].screenshot_url).toBe("https://signed.example/jpg");
    expect(out.captures[0].html_url).toBeNull();
  });

  it("filters to one step and does not download the other steps", async () => {
    const html = new TextEncoder().encode("<p>one</p>");
    const storage = makeStorage({
      files: [
        { name: "step-0.jpg", metadata: { size: 1 } },
        { name: "step-1.html", metadata: { size: 2 } },
        { name: "step-1-before.html", metadata: { size: 3 } },
        { name: "step-2.html", metadata: { size: 4 } }
      ],
      downloads: {
        [`${BIZ}/${RUN}/step-1.html`]: { bytes: html },
        [`${BIZ}/${RUN}/step-1-before.html`]: { bytes: html }
      }
    });
    const out = await listAiFlowRunCaptures(
      BIZ,
      RUN,
      { step: 1, includeHtml: true },
      storage.db as never
    );
    expect(out.captures.map((c) => [c.step, c.variant])).toEqual([
      [1, null],
      [1, "before"]
    ]);
    expect(out.captures[0].html).toBe("<p>one</p>");
    expect(out.captures[0].html_label).toBe(AIFLOW_CAPTURE_HTML_LABEL);
    expect(out.captures[0].html_truncated).toBe(false);
    expect(out.captures[1].html_truncated).toBe(false);
    expect(out.html_note).toBeNull();
    expect(storage.download).toHaveBeenCalledTimes(2);
    expect(storage.createSignedUrls).toHaveBeenCalledWith(
      [`${BIZ}/${RUN}/step-1.html`, `${BIZ}/${RUN}/step-1-before.html`],
      AIFLOW_CAPTURE_SIGNED_URL_TTL_S
    );
  });

  it("truncates page source on a character boundary and caps how many files are inlined", async () => {
    const ascii = Buffer.alloc(AIFLOW_CAPTURE_HTML_MAX_BYTES + 1, 0x61);
    const split = Buffer.concat([
      Buffer.alloc(AIFLOW_CAPTURE_HTML_MAX_BYTES - 1, 0x62),
      Buffer.from([0xc3, 0xa9])
    ]);
    const files = [
      { name: "step-0.html", metadata: { size: 1 } },
      { name: "step-1.html", metadata: { size: 1 } },
      { name: "step-2.html", metadata: { size: ascii.length } },
      { name: "step-3.html", metadata: { size: split.length } },
      { name: "step-4.html", metadata: { size: 1 } },
      { name: "step-5.html", metadata: { size: 1 } },
      { name: "step-6.html", metadata: { size: 1 } }
    ];
    const downloads: Record<string, { error?: { message: string }; bytes?: Uint8Array; nullData?: boolean }> =
      {
        [`${BIZ}/${RUN}/step-0.html`]: { error: { message: "gone" } },
        [`${BIZ}/${RUN}/step-1.html`]: { nullData: true },
        [`${BIZ}/${RUN}/step-2.html`]: { bytes: ascii },
        [`${BIZ}/${RUN}/step-3.html`]: { bytes: split },
        [`${BIZ}/${RUN}/step-4.html`]: { bytes: new TextEncoder().encode("tail") },
        [`${BIZ}/${RUN}/step-5.html`]: { bytes: new TextEncoder().encode("more") }
      };
    const storage = makeStorage({ files, downloads });
    const out = await listAiFlowRunCaptures(BIZ, RUN, { includeHtml: true }, storage.db as never);
    // step-0 errors and step-1 has no body, so they do not count toward the cap.
    // step-2 and step-3 are the truncated bodies. step-4 fills the cap. step-5 is omitted.
    expect(out.captures[0].html).toBeUndefined();
    expect(out.captures[1].html).toBeUndefined();
    expect(out.captures[2].html_truncated).toBe(true);
    expect(out.captures[2].html_label).toBe(AIFLOW_CAPTURE_HTML_LABEL);
    expect(Buffer.byteLength(out.captures[2].html ?? "")).toBe(AIFLOW_CAPTURE_HTML_MAX_BYTES);
    expect(out.captures[3].html_truncated).toBe(true);
    expect(out.captures[3].html).toBe("b".repeat(AIFLOW_CAPTURE_HTML_MAX_BYTES - 1));
    expect(Buffer.byteLength(out.captures[3].html ?? "")).toBe(AIFLOW_CAPTURE_HTML_MAX_BYTES - 1);
    expect(out.captures[3].html).not.toContain("\u00e9");
    expect(out.captures[4].html).toBe("tail");
    expect(out.captures[5].html).toBe("more");
    expect(out.captures[6].html).toBeUndefined();
    expect(storage.download).not.toHaveBeenCalledWith(`${BIZ}/${RUN}/step-6.html`);
    expect(out.html_note).toContain(`first ${AIFLOW_CAPTURE_HTML_MAX_FILES} captures`);
    expect(out.html_note).toContain("could not be read");
  });

  it("asks for a step before attaching screenshots, and attaches one when the step is set", async () => {
    const jpg = new Uint8Array([1, 2, 3, 4]);
    const held = makeStorage({
      files: [{ name: "step-2.jpg", metadata: { size: 4 } }]
    });
    const note = await listAiFlowRunCaptures(
      BIZ,
      RUN,
      { includeImage: true },
      held.db as never
    );
    expect(note.image_note).toContain("Pass step");
    expect(note.images).toEqual([]);
    expect(held.download).not.toHaveBeenCalled();

    const storage = makeStorage({
      files: [{ name: "step-2.jpg", metadata: { size: jpg.byteLength } }],
      downloads: { [`${BIZ}/${RUN}/step-2.jpg`]: { bytes: jpg } }
    });
    const out = await listAiFlowRunCaptures(
      BIZ,
      RUN,
      { step: 2, includeImage: true },
      storage.db as never
    );
    expect(out.images).toEqual([{ data: Buffer.from(jpg).toString("base64"), mimeType: "image/jpeg" }]);
    expect(out.image_note).toBeNull();
  });

  it("skips an inline screenshot that is too large, unreadable, or past the count", async () => {
    const huge = Buffer.alloc(AIFLOW_CAPTURE_IMAGE_MAX_BYTES + 1, 7);
    const small = new Uint8Array([9]);
    const storage = makeStorage({
      files: [
        { name: "step-3.jpg", metadata: { size: AIFLOW_CAPTURE_IMAGE_MAX_BYTES + 1 } },
        { name: "step-3-a.jpg", metadata: null },
        { name: "step-3-b.jpg", metadata: { size: 1 } },
        { name: "step-3-c.jpg", metadata: { size: 1 } },
        { name: "step-3-d.html", metadata: { size: 1 } },
        { name: "step-3-e.jpg", metadata: { size: 1 } },
        { name: "step-3-f.jpg", metadata: { size: 1 } }
      ],
      downloads: {
        [`${BIZ}/${RUN}/step-3-b.jpg`]: { bytes: huge },
        [`${BIZ}/${RUN}/step-3-c.jpg`]: { bytes: small },
        [`${BIZ}/${RUN}/step-3-e.jpg`]: { bytes: small }
      }
    });
    const out = await listAiFlowRunCaptures(
      BIZ,
      RUN,
      { step: 3, includeImage: true },
      storage.db as never
    );
    expect(storage.download).not.toHaveBeenCalledWith(`${BIZ}/${RUN}/step-3.jpg`);
    expect(storage.download).not.toHaveBeenCalledWith(`${BIZ}/${RUN}/step-3-a.jpg`);
    expect(storage.download).not.toHaveBeenCalledWith(`${BIZ}/${RUN}/step-3-f.jpg`);
    expect(out.images).toHaveLength(AIFLOW_CAPTURE_IMAGE_MAX_COUNT);
    expect(out.image_note).toContain("too large");
    expect(out.image_note).toContain(`first ${AIFLOW_CAPTURE_IMAGE_MAX_COUNT}`);

    const missing = makeStorage({
      files: [{ name: "step-4.jpg", metadata: { size: 1 } }],
      downloads: { [`${BIZ}/${RUN}/step-4.jpg`]: { error: { message: "nope" } } }
    });
    const unread = await listAiFlowRunCaptures(
      BIZ,
      RUN,
      { step: 4, includeImage: true },
      missing.db as never
    );
    expect(unread.images).toEqual([]);
    expect(unread.image_note).toContain("could not be read");

    const htmlOnly = makeStorage({
      files: [{ name: "step-5.html", metadata: { size: 1 } }]
    });
    const noShot = await listAiFlowRunCaptures(
      BIZ,
      RUN,
      { step: 5, includeImage: true },
      htmlOnly.db as never
    );
    expect(noShot.images).toEqual([]);
    expect(noShot.image_note).toBeNull();
    expect(htmlOnly.download).not.toHaveBeenCalled();
  });

  it("pages the folder and stops at the cap", async () => {
    const page = Array.from({ length: 150 }, (_, i) => ({
      name: `step-${i}.jpg`,
      metadata: { size: 1 }
    }));
    const paged = makeStorage({ files: page });
    const first = await listAiFlowRunCaptures(BIZ, RUN, undefined, paged.db as never);
    expect(paged.list).toHaveBeenCalledTimes(2);
    expect(first.captures).toHaveLength(150);

    const many = Array.from({ length: 600 }, (_, i) => ({
      name: `step-${i}.jpg`,
      metadata: { size: 1 }
    }));
    const capped = makeStorage({ files: many });
    const second = await listAiFlowRunCaptures(BIZ, RUN, undefined, capped.db as never);
    // Six full pages, then an empty page. The cap is applied after the sort.
    expect(capped.list).toHaveBeenCalledTimes(7);
    expect(second.captures).toHaveLength(500);
    expect(second.captures[0].step).toBe(0);
    expect(second.captures[499].step).toBe(499);
    expect(second.truncated_note).toBeNull();
    expect(capped.createSignedUrls).toHaveBeenCalledTimes(5);

    const reversed = Array.from({ length: 501 }, (_, i) => ({
      name: `step-${500 - i}.jpg`,
      metadata: { size: 1 }
    }));
    const overflow = makeStorage({ files: reversed, ignoreLimit: true });
    const third = await listAiFlowRunCaptures(BIZ, RUN, undefined, overflow.db as never);
    expect(overflow.list).toHaveBeenCalledTimes(1);
    expect(third.captures).toHaveLength(500);
    expect(third.captures[0].step).toBe(0);
    expect(third.captures.some((c) => c.step === 500)).toBe(false);
    expect(third.captures[2].step).toBe(2);
    expect(third.captures[10].step).toBe(10);
  });

  it("hides debug-max folders from tenants and returns them for an admin", async () => {
    const tree: Record<string, Listed[]> = {
      [ROOT]: [
        { name: "step-1.jpg", id: "legacy", metadata: { size: 4 }, updated_at: "2026-10-01T00:00:00.000Z" },
        { name: "step-2", id: null },
        { name: "other", id: null },
        { name: "..", id: null },
        { name: "../nope.jpg", id: "bad", metadata: { size: 1 } }
      ],
      [`${ROOT}/other`]: [{ name: "readme.txt", id: "r", metadata: { size: 1 } }],
      [`${ROOT}/step-2`]: [{ name: "attempt-1", id: null }],
      [`${ROOT}/step-2/attempt-1`]: [
        { name: "action-0-before.jpg", id: "b", metadata: { size: 8 } },
        { name: "action-0-before.html", id: "h", metadata: { size: 9 } },
        { name: "action-0-after.jpg", id: "a", metadata: { size: 7 } },
        { name: "manifest.json", id: "m", metadata: { size: 3 } },
        { name: "notes.txt", id: "junk", metadata: { size: 2 } },
        { name: "extra", id: null }
      ],
      [`${ROOT}/step-2/attempt-1/extra`]: [
        { name: "secret.jpg", id: "s", metadata: { size: 1 } }
      ]
    };
    const hidden = makeStorage({ tree });
    const tenant = await listAiFlowRunCaptures(BIZ, RUN, undefined, hidden.db as never);
    expect(tenant.captures.map((c) => c.screenshot_path)).toEqual([`${ROOT}/step-1.jpg`]);
    expect(tenant.captures.some((c) => c.attempt != null)).toBe(false);
    expect(hidden.createSignedUrls).toHaveBeenCalledWith([`${ROOT}/step-1.jpg`], AIFLOW_CAPTURE_SIGNED_URL_TTL_S);
    expect(hidden.list).toHaveBeenCalledWith(`${ROOT}/other`, expect.anything());
    expect(hidden.list).not.toHaveBeenCalledWith(`${ROOT}/step-2`, expect.anything());
    expect(hidden.list).not.toHaveBeenCalledWith(`${ROOT}/step-2/attempt-1`, expect.anything());
    expect(hidden.list).not.toHaveBeenCalledWith(`${ROOT}/..`, expect.anything());
    expect(tenant.skipped_unrecognized).toBe(2);
    expect(tenant.skipped_note).not.toMatch(/attempt|debug/i);

    const shown = makeStorage({ tree });
    const admin = await listAiFlowRunCaptures(
      BIZ,
      RUN,
      { includeDebugMax: true },
      shown.db as never
    );
    expect(admin.captures.map((c) => [c.step, c.attempt, c.action, c.phase, c.manifest_path != null])).toEqual([
      [1, null, null, null, false],
      [2, 1, 0, "before", false],
      [2, 1, 0, "after", false],
      [2, 1, null, null, true]
    ]);
    const before = admin.captures[1];
    expect(before.screenshot_path).toBe(`${ROOT}/step-2/attempt-1/action-0-before.jpg`);
    expect(before.html_path).toBe(`${ROOT}/step-2/attempt-1/action-0-before.html`);
    expect(admin.captures[2].screenshot_path).toBe(`${ROOT}/step-2/attempt-1/action-0-after.jpg`);
    expect(admin.captures[3].manifest_path).toBe(`${ROOT}/step-2/attempt-1/manifest.json`);
    expect(admin.captures[3].manifest_url).toBe(
      `https://signed.example/${ROOT}/step-2/attempt-1/manifest.json`
    );

    const unsigned = makeStorage({
      tree,
      signed: [
        { path: `${ROOT}/step-2/attempt-1/manifest.json`, signedUrl: null }
      ]
    });
    const missingUrl = await listAiFlowRunCaptures(
      BIZ,
      RUN,
      { includeDebugMax: true },
      unsigned.db as never
    );
    const manifest = missingUrl.captures.find((c) => c.manifest_path);
    expect(manifest?.manifest_url).toBeNull();
    expect(admin.skipped_unrecognized).toBe(3);
  });

  it("opens only the requested step of a long debug-max run", async () => {
    const stepNames = Array.from({ length: 30 }, (_, i) => `step-${i}`);
    stepNames.sort((a, b) => a.localeCompare(b));
    const tree: Record<string, Listed[]> = {
      [ROOT]: [
        { name: "other", id: null },
        ...stepNames.map((name) => ({ name, id: null as null }))
      ]
    };
    tree[`${ROOT}/other`] = [{ name: "readme.txt", id: "r", metadata: { size: 1 } }];
    for (let i = 0; i < 30; i++) {
      tree[`${ROOT}/step-${i}`] = [
        { name: "attempt-2", id: null },
        { name: "attempt-10", id: null }
      ];
      for (const attempt of [2, 10]) {
        tree[`${ROOT}/step-${i}/attempt-${attempt}`] = [
          { name: "action-0-before.jpg", id: `b-${i}-${attempt}`, metadata: { size: 4 } },
          { name: "action-0-after.html", id: `a-${i}-${attempt}`, metadata: { size: 5 } },
          { name: "manifest.json", id: `m-${i}-${attempt}`, metadata: { size: 6 } }
        ];
      }
    }
    const storage = makeStorage({ tree });
    const out = await listAiFlowRunCaptures(
      BIZ,
      RUN,
      { step: 23, includeDebugMax: true },
      storage.db as never
    );
    expect(out.truncated_note).toBeNull();
    expect(out.captures.every((c) => c.step === 23)).toBe(true);
    expect(out.captures.map((c) => [c.attempt, c.action, c.phase, c.manifest_path != null])).toEqual([
      [2, 0, "before", false],
      [2, 0, "after", false],
      [2, null, null, true],
      [10, 0, "before", false],
      [10, 0, "after", false],
      [10, null, null, true]
    ]);
    expect(storage.list).toHaveBeenCalledWith(`${ROOT}/step-23`, expect.anything());
    expect(storage.list).toHaveBeenCalledWith(`${ROOT}/step-23/attempt-2`, expect.anything());
    expect(storage.list).toHaveBeenCalledWith(`${ROOT}/step-23/attempt-10`, expect.anything());
    for (const skipped of [0, 2, 10, 22, 24, 29]) {
      expect(storage.list).not.toHaveBeenCalledWith(`${ROOT}/step-${skipped}`, expect.anything());
    }
    expect(storage.list).not.toHaveBeenCalledWith(`${ROOT}/other`, expect.anything());

    const tenant = makeStorage({ tree });
    const hidden = await listAiFlowRunCaptures(
      BIZ,
      RUN,
      { step: 23 },
      tenant.db as never
    );
    expect(hidden.captures).toEqual([]);
    expect(tenant.list).not.toHaveBeenCalledWith(`${ROOT}/step-23`, expect.anything());
    expect(hidden.skipped_unrecognized).toBe(0);
  });

  it("without a step, cuts a long debug-max run after the lowest step numbers", async () => {
    const stepNames = Array.from({ length: 40 }, (_, i) => `step-${i}`);
    stepNames.sort((a, b) => a.localeCompare(b));
    const tree: Record<string, Listed[]> = {
      [ROOT]: stepNames.map((name) => ({ name, id: null as null }))
    };
    for (let i = 0; i < 40; i++) {
      tree[`${ROOT}/step-${i}`] = [{ name: "attempt-1", id: null }];
      tree[`${ROOT}/step-${i}/attempt-1`] = [
        { name: "action-0-before.jpg", id: `b-${i}`, metadata: { size: 4 } }
      ];
    }
    const storage = makeStorage({ tree });
    const out = await listAiFlowRunCaptures(BIZ, RUN, { includeDebugMax: true }, storage.db as never);
    const prefixes = storage.list.mock.calls.map((call) => String(call[0]));
    const stepFolders = prefixes.filter((prefix) => prefix.startsWith(`${ROOT}/step-`));
    expect(stepFolders.slice(0, 3)).toEqual([
      `${ROOT}/step-0`,
      `${ROOT}/step-0/attempt-1`,
      `${ROOT}/step-1`
    ]);
    expect(stepFolders.indexOf(`${ROOT}/step-2`)).toBeLessThan(stepFolders.indexOf(`${ROOT}/step-10`));
    expect(out.captures.map((c) => c.step)).toEqual(Array.from({ length: 31 }, (_, i) => i));
    expect(out.captures.some((c) => c.step === 23)).toBe(true);
    expect(out.captures.some((c) => c.step === 39)).toBe(false);
    expect(storage.list).not.toHaveBeenCalledWith(`${ROOT}/step-39`, expect.anything());
    expect(storage.list).toHaveBeenCalledTimes(64);
    expect(out.truncated_note).toBe("The capture list was cut short before every folder was read.");
  });

  it("does not download page source that is missing a size or over 1 MB, and still caps a single step at 4 files", async () => {
    const huge = makeStorage({
      files: [
        { name: "step-1.html", metadata: null },
        { name: "step-2.html", metadata: { size: AIFLOW_CAPTURE_HTML_MAX_TOTAL_BYTES + 1 } }
      ]
    });
    const skipped = await listAiFlowRunCaptures(
      BIZ,
      RUN,
      { includeHtml: true },
      huge.db as never
    );
    expect(huge.download).not.toHaveBeenCalled();
    expect(skipped.captures[0].html).toBeUndefined();
    expect(skipped.html_note).toContain("no size");

    const files = Array.from({ length: 5 }, (_, i) => ({
      name: "action-" + i + "-before.html",
      id: `h${i}`,
      metadata: { size: 4 }
    }));
    const tree: Record<string, Listed[]> = {
      [ROOT]: [{ name: "step-3", id: null }],
      [`${ROOT}/step-3`]: [{ name: "attempt-1", id: null }],
      [`${ROOT}/step-3/attempt-1`]: files
    };
    const downloads: Record<string, { bytes: Uint8Array }> = {};
    for (let i = 0; i < 5; i++) {
      downloads[`${ROOT}/step-3/attempt-1/action-${i}-before.html`] = {
        bytes: new TextEncoder().encode(`<p>${i}</p>`)
      };
    }
    const storage = makeStorage({ tree, downloads });
    const out = await listAiFlowRunCaptures(
      BIZ,
      RUN,
      { step: 3, includeHtml: true, includeDebugMax: true },
      storage.db as never
    );
    expect(out.captures.filter((c) => c.html).map((c) => c.action)).toEqual([0, 1, 2, 3]);
    expect(out.captures[4].html).toBeUndefined();
    expect(storage.download).not.toHaveBeenCalledWith(
      `${ROOT}/step-3/attempt-1/action-4-before.html`
    );
    expect(out.html_note).toContain(`first ${AIFLOW_CAPTURE_HTML_MAX_FILES}`);
  });
});
