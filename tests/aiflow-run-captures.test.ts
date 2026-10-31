import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AIFLOW_CAPTURE_HTML_MAX_BYTES,
  AIFLOW_CAPTURE_HTML_MAX_FILES,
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
  updated_at?: unknown;
  metadata?: unknown;
};

function bytesOf(source: Uint8Array): ArrayBuffer {
  return source.buffer.slice(
    source.byteOffset,
    source.byteOffset + source.byteLength
  ) as ArrayBuffer;
}

function makeStorage(opts: {
  files?: Listed[];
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
  const list = vi.fn(async (_prefix: string, options?: { limit?: number; offset?: number }) => {
    if (opts.listError) return { data: null, error: opts.listError };
    if (opts.listNull) return { data: null, error: null };
    if (opts.ignoreLimit) return { data: files, error: null };
    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? 100;
    return { data: files.slice(offset, offset + limit), error: null };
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
    return { data: { arrayBuffer: async () => bytesOf(spec.bytes) }, error: null };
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
    expect(out.images).toEqual([]);
    expect(out.image_note).toBeNull();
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
    expect(out.captures[2].html).toHaveLength(AIFLOW_CAPTURE_HTML_MAX_BYTES);
    expect(out.captures[3].html_truncated).toBe(true);
    expect(out.captures[3].html).toBe("b".repeat(AIFLOW_CAPTURE_HTML_MAX_BYTES - 1));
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
        { name: "step-3-a.jpg", metadata: {} },
        { name: "step-3-b.jpg", metadata: { size: 1 } },
        { name: "step-3-c.jpg", metadata: { size: 1 } },
        { name: "step-3-d.html", metadata: { size: 1 } },
        { name: "step-3-e.jpg", metadata: { size: 1 } }
      ],
      downloads: {
        [`${BIZ}/${RUN}/step-3-a.jpg`]: { bytes: huge },
        [`${BIZ}/${RUN}/step-3-b.jpg`]: { bytes: small },
        [`${BIZ}/${RUN}/step-3-c.jpg`]: { bytes: small }
      }
    });
    const out = await listAiFlowRunCaptures(
      BIZ,
      RUN,
      { step: 3, includeImage: true },
      storage.db as never
    );
    expect(storage.download).not.toHaveBeenCalledWith(`${BIZ}/${RUN}/step-3.jpg`);
    expect(storage.download).not.toHaveBeenCalledWith(`${BIZ}/${RUN}/step-3-e.jpg`);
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
    expect(capped.list).toHaveBeenCalledTimes(5);
    expect(second.captures).toHaveLength(500);
    expect(capped.createSignedUrls).toHaveBeenCalledTimes(5);

    const overflow = makeStorage({ files: many, ignoreLimit: true });
    const third = await listAiFlowRunCaptures(BIZ, RUN, undefined, overflow.db as never);
    expect(overflow.list).toHaveBeenCalledTimes(1);
    expect(third.captures).toHaveLength(500);
  });
});
