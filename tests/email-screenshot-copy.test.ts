import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  createClient: vi.fn(),
  readMovedRows: vi.fn(),
  update: vi.fn(),
  DataApiClient: vi.fn()
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: hoisted.createClient
}));
vi.mock("@/lib/residency/read", () => ({
  readMovedRows: hoisted.readMovedRows
}));
vi.mock("@/lib/residency/client", () => ({
  DataApiClient: hoisted.DataApiClient
}));

import {
  applyEmailedScreenshotCopies,
  listAllEmailedScreenshotRows,
  loadLiveReferencedScreenshotPaths,
  updateBoxEmailedScreenshotAttachments,
  writeEmailedScreenshotAttachments
} from "@/lib/email/emailed-screenshot-copy";
import {
  AIFLOW_SCREENSHOT_BUCKET,
  EMAIL_ATTACHMENTS_BUCKET,
  emailedScreenshotCopyPath,
  isAiFlowScreenshotAttachment,
  retainedScreenshotPathsFromAttachments,
  screenshotRetainedForEmail,
  stageEmailedScreenshot
} from "../supabase/functions/_shared/email_screenshot_copy.ts";

const BIZ = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const RUN = "12121212-1212-4121-8121-121212121212";
const SHOT = `${BIZ}/${RUN}/step-1.jpg`;
const SHOT_2 = `${BIZ}/${RUN}/step-2.jpg`;
const NESTED = `${BIZ}/${RUN}/step-3/attempt-1/action-0-before.jpg`;
const DEST = `${BIZ}/flow-screenshot/${RUN}/step-1.jpg`;
const DEST_2 = `${BIZ}/flow-screenshot/${RUN}/step-2.jpg`;

type QueryResult = { data: unknown; error: { message: string } | null };

function shot(
  path: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    filename: "lead-screenshot.jpg",
    mime_type: "image/jpeg",
    size_bytes: 10,
    storage_path: path,
    bucket: AIFLOW_SCREENSHOT_BUCKET,
    ...extra
  };
}

function row(id: string, attachments: unknown, businessId = BIZ) {
  return { id, business_id: businessId, attachments };
}

function makeDb(opts: {
  onCentral?: (offset: number) => QueryResult;
  onBusinesses?: (offset: number) => QueryResult;
  onUpdate?: (attachments: unknown, filters: Record<string, unknown>) => QueryResult;
}) {
  const seen: Array<Record<string, unknown>> = [];
  const db = {
    seen,
    from(table: string) {
      const state: {
        filters: Record<string, unknown>;
        update?: unknown;
        contains?: unknown;
      } = { filters: {} };
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      builder.select = () => {
        if (state.update !== undefined) {
          seen.push({
            op: "update",
            table,
            filters: { ...state.filters },
            attachments: state.update
          });
          return Promise.resolve(
            (opts.onUpdate ?? (() => ({ data: [], error: null })))(state.update, state.filters)
          );
        }
        return chain();
      };
      builder.contains = (_column: string, value: unknown) => {
        state.contains = value;
        seen.push({ op: "contains", table, value });
        return chain();
      };
      builder.order = () => chain();
      builder.eq = (column: string, value: unknown) => {
        state.filters[column] = value;
        return chain();
      };
      builder.update = (payload: { attachments: unknown }) => {
        state.update = payload.attachments;
        return chain();
      };
      builder.range = (offset: number) => {
        seen.push({
          op: "range",
          table,
          offset,
          contains: state.contains,
          filters: { ...state.filters }
        });
        const result =
          table === "businesses"
            ? (opts.onBusinesses ?? (() => ({ data: [], error: null })))(offset)
            : (opts.onCentral ?? (() => ({ data: [], error: null })))(offset);
        return Promise.resolve(result);
      };
      return builder;
    }
  };
  return db;
}

describe("emailed screenshot copy path", () => {
  it("copies under the same business prefix, including nested captures", () => {
    expect(emailedScreenshotCopyPath(BIZ, SHOT)).toBe(DEST);
    expect(emailedScreenshotCopyPath(BIZ, NESTED)).toBe(
      `${BIZ}/flow-screenshot/${RUN}/step-3/attempt-1/action-0-before.jpg`
    );
    expect(emailedScreenshotCopyPath(BIZ, `${BIZ}//${RUN}/step-1.jpg`)).toBe(DEST);
    const upper = BIZ.toUpperCase();
    expect(emailedScreenshotCopyPath(upper, `${upper}/${RUN}/step-1.jpg`)).toBe(
      `${upper}/flow-screenshot/${RUN}/step-1.jpg`
    );
  });

  it("refuses a source this business does not own", () => {
    expect(emailedScreenshotCopyPath("not-a-uuid", SHOT)).toBeNull();
    expect(emailedScreenshotCopyPath(BIZ, `${BIZ}\\${RUN}\\step-1.jpg`)).toBeNull();
    expect(emailedScreenshotCopyPath(BIZ, `${BIZ}/../${OTHER}/step-1.jpg`)).toBeNull();
    expect(emailedScreenshotCopyPath(BIZ, `${BIZ}/foo..bar/step-1.jpg`)).toBeNull();
    expect(emailedScreenshotCopyPath(BIZ, BIZ)).toBeNull();
    expect(emailedScreenshotCopyPath(BIZ, "///")).toBeNull();
    expect(emailedScreenshotCopyPath(BIZ, `${OTHER}/${RUN}/step-1.jpg`)).toBeNull();
    expect(emailedScreenshotCopyPath(BIZ, `${BIZ}/./${RUN}/step-1.jpg`)).toBeNull();
    expect(emailedScreenshotCopyPath(BIZ.toUpperCase(), SHOT)).toBeNull();
  });

  it("recognizes only a non-empty screenshot-bucket path", () => {
    expect(isAiFlowScreenshotAttachment({ bucket: AIFLOW_SCREENSHOT_BUCKET, storage_path: SHOT })).toBe(
      true
    );
    expect(isAiFlowScreenshotAttachment({ bucket: EMAIL_ATTACHMENTS_BUCKET, storage_path: SHOT })).toBe(
      false
    );
    expect(isAiFlowScreenshotAttachment({ bucket: AIFLOW_SCREENSHOT_BUCKET, storage_path: "" })).toBe(
      false
    );
    expect(isAiFlowScreenshotAttachment({ bucket: AIFLOW_SCREENSHOT_BUCKET })).toBe(false);
  });

  it("keeps only paths that already live under this business", () => {
    expect(
      retainedScreenshotPathsFromAttachments(BIZ, [
        shot(SHOT),
        shot(`${OTHER}/${RUN}/step-9.jpg`),
        { filename: "note.pdf", storage_path: "docs/note.pdf", bucket: EMAIL_ATTACHMENTS_BUCKET },
        null,
        "nope",
        shot(SHOT_2)
      ])
    ).toEqual([SHOT, SHOT_2]);
    expect(retainedScreenshotPathsFromAttachments(BIZ, null)).toEqual([]);
    expect(retainedScreenshotPathsFromAttachments(BIZ, { storage_path: SHOT })).toEqual([]);
  });

  it("is the only exemption hook, and only for an exact path", () => {
    const linked = new Set([SHOT]);
    expect(screenshotRetainedForEmail(SHOT, linked)).toBe(true);
    expect(screenshotRetainedForEmail(SHOT_2, linked)).toBe(false);
  });
});

describe("stageEmailedScreenshot", () => {
  const bytes = new Uint8Array([1, 2, 3]);

  it("uploads the bytes into this business's email-attachments prefix", async () => {
    const upload = vi.fn(async () => ({ error: null }));
    const staged = await stageEmailedScreenshot({
      businessId: BIZ,
      sourcePath: SHOT,
      bytes,
      upload
    });
    expect(staged).toEqual({ storagePath: DEST, bucket: EMAIL_ATTACHMENTS_BUCKET });
    expect(upload).toHaveBeenCalledWith(EMAIL_ATTACHMENTS_BUCKET, DEST, bytes);
  });

  it("does not upload when the source is outside this business", async () => {
    const upload = vi.fn();
    const staged = await stageEmailedScreenshot({
      businessId: BIZ,
      sourcePath: `${OTHER}/${RUN}/step-1.jpg`,
      bytes,
      upload
    });
    expect(staged).toEqual({ error: "screenshot path is outside this business" });
    expect(upload).not.toHaveBeenCalled();
  });

  it("returns the upload error so the send can retry", async () => {
    const upload = vi.fn(async () => ({ error: { message: "disk full" } }));
    const staged = await stageEmailedScreenshot({
      businessId: BIZ,
      sourcePath: SHOT,
      bytes,
      upload
    });
    expect(staged).toEqual({ error: "screenshot copy failed: disk full" });
  });
});

describe("attachment planning", () => {
  const quietStore = {
    download: async () => ({ data: new Uint8Array([1]), error: null as { message: string } | null }),
    upload: async () => ({ error: null as { message: string } | null })
  };

  it("leaves rows that are not screenshot attachments unchanged", async () => {
    const summary = await applyEmailedScreenshotCopies({
      rows: [
        row("a", null),
        row("b", "nope"),
        row("c", []),
        row("d", [{ filename: "note.pdf", storage_path: "docs/note.pdf", bucket: EMAIL_ATTACHMENTS_BUCKET }]),
        row("e", [{ ...shot(DEST), bucket: EMAIL_ATTACHMENTS_BUCKET }]),
        row("f", [null]),
        row("g", ["x"]),
        row("h", [{ filename: 1, storage_path: SHOT }]),
        row("i", [{ filename: "a.jpg", storage_path: 1 }]),
        row("j", [shot(SHOT), { filename: 1, storage_path: "bad" }])
      ],
      store: quietStore,
      writeRow: async () => true,
      apply: false
    });
    expect(summary).toMatchObject({ unchanged: 10, copied: 0, refused: 0, missing: 0, failed: 0 });
  });

  it("rewrites this business's screenshot and leaves the other attachments in place", async () => {
    const original = [
      shot(SHOT),
      { filename: "note.pdf", mime_type: "application/pdf", size_bytes: 4, storage_path: "docs/note.pdf" },
      shot(`${OTHER}/${RUN}/step-9.jpg`)
    ];
    const source = row("e", original);
    const written: unknown[] = [];
    const uploads: string[] = [];
    const summary = await applyEmailedScreenshotCopies({
      rows: [source],
      store: {
        download: async (_bucket, path) => {
          expect(path).toBe(SHOT);
          return { data: new Uint8Array([1]), error: null };
        },
        upload: async (bucket, path) => {
          uploads.push(`${bucket}:${path}`);
          return { error: null };
        }
      },
      writeRow: async (_email, next) => {
        written.push(next);
        return true;
      },
      apply: true
    });
    expect(summary).toMatchObject({ copied: 1, refused: 1, failed: 0 });
    expect(uploads).toEqual([`${EMAIL_ATTACHMENTS_BUCKET}:${DEST}`]);
    const next = written[0] as Array<Record<string, unknown>>;
    expect(next[0]).toMatchObject({ storage_path: DEST, bucket: EMAIL_ATTACHMENTS_BUCKET });
    expect(next[1]).toMatchObject({ storage_path: "docs/note.pdf" });
    expect(next[2]).toMatchObject({
      storage_path: `${OTHER}/${RUN}/step-9.jpg`,
      bucket: AIFLOW_SCREENSHOT_BUCKET
    });
    expect(original[0]).toMatchObject({ storage_path: SHOT, bucket: AIFLOW_SCREENSHOT_BUCKET });
  });
});

describe("applyEmailedScreenshotCopies", () => {
  function store(opts?: {
    download?: (path: string) => Promise<{ data: Uint8Array | null; error: { message: string } | null }>;
    upload?: (path: string) => Promise<{ error: { message: string } | null }>;
  }) {
    const downloads: string[] = [];
    const uploads: Array<{ bucket: string; path: string; bytes: Uint8Array; contentType: string }> = [];
    return {
      downloads,
      uploads,
      download: async (bucket: string, path: string) => {
        expect(bucket).toBe(AIFLOW_SCREENSHOT_BUCKET);
        downloads.push(path);
        if (opts?.download) return opts.download(path);
        return { data: new Uint8Array([9]), error: null };
      },
      upload: async (bucket: string, path: string, bytes: Uint8Array, contentType: string) => {
        uploads.push({ bucket, path, bytes, contentType });
        if (opts?.upload) return opts.upload(path);
        return { error: null };
      }
    };
  }

  it("counts a dry run and does not upload or write", async () => {
    const files = store();
    const writeRow = vi.fn(async () => true);
    const summary = await applyEmailedScreenshotCopies({
      rows: [row("e", [shot(SHOT), shot(`${OTHER}/${RUN}/nope.jpg`)])],
      store: files,
      writeRow,
      apply: false
    });
    expect(summary).toEqual({ copied: 1, unchanged: 0, refused: 1, missing: 0, failed: 0 });
    expect(files.downloads).toEqual([]);
    expect(writeRow).not.toHaveBeenCalled();
  });

  it("copies, rewrites the row, and a second pass uploads nothing", async () => {
    const files = store();
    const written: unknown[] = [];
    const summary = await applyEmailedScreenshotCopies({
      rows: [
        row("plain", [{ filename: "note.pdf", storage_path: "docs/note.pdf", bucket: EMAIL_ATTACHMENTS_BUCKET }]),
        row("e", [
          { ...shot(SHOT), mime_type: "" },
          { ...shot(SHOT_2), mime_type: "image/png", filename: "other.jpg" }
        ])
      ],
      store: files,
      writeRow: async (_email, next) => {
        written.push(next);
        return true;
      },
      apply: true,
      log: () => {}
    });
    expect(summary).toMatchObject({ copied: 2, unchanged: 1, failed: 0, missing: 0 });
    expect(files.uploads.map((item) => item.path)).toEqual([DEST, DEST_2]);
    expect(files.uploads.every((item) => item.bucket === EMAIL_ATTACHMENTS_BUCKET)).toBe(true);
    expect(files.uploads.every((item) => item.path.startsWith(`${BIZ}/flow-screenshot/`))).toBe(true);
    expect(files.uploads.map((item) => item.contentType)).toEqual(["image/jpeg", "image/png"]);
    const next = written[0] as Array<{ storage_path: string; bucket: string }>;
    expect(next.map((item) => item.storage_path)).toEqual([DEST, DEST_2]);
    expect(next.every((item) => item.bucket === EMAIL_ATTACHMENTS_BUCKET)).toBe(true);

    const again = await applyEmailedScreenshotCopies({
      rows: [row("e", next)],
      store: files,
      writeRow: async () => true,
      apply: true
    });
    expect(again.unchanged).toBe(1);
    expect(files.downloads).toEqual([SHOT, SHOT_2]);
  });

  it("leaves the reference in place when the source is missing", async () => {
    const lines: string[] = [];
    const writeRow = vi.fn(async () => true);
    const missing = await applyEmailedScreenshotCopies({
      rows: [row("e", [shot(SHOT), shot(SHOT_2)])],
      store: store({
        download: async (path) =>
          path === SHOT_2
            ? { data: null, error: { message: "gone" } }
            : { data: new Uint8Array([1]), error: null }
      }),
      writeRow,
      apply: true,
      log: (message) => lines.push(message)
    });
    expect(missing).toMatchObject({ copied: 0, missing: 1, failed: 0 });
    expect(writeRow).not.toHaveBeenCalled();
    expect(lines[0]).toContain("source missing");

    const empty = await applyEmailedScreenshotCopies({
      rows: [row("e2", [shot(SHOT)])],
      store: store({ download: async () => ({ data: null, error: null }) }),
      writeRow,
      apply: true,
      log: (_message, details) => {
        expect(details.error).toBe("no data");
      }
    });
    expect(empty.missing).toBe(1);
  });

  it("does not rewrite the row when the upload or the write fails", async () => {
    const writeRow = vi.fn(async () => true);
    const uploaded = await applyEmailedScreenshotCopies({
      rows: [row("e", [shot(SHOT)])],
      store: store({ upload: async () => ({ error: { message: "full" } }) }),
      writeRow,
      apply: true,
      log: (message, details) => {
        expect(message).toContain("upload failed");
        expect(details.path).toBe(DEST);
        expect(details.businessId).toBe(BIZ);
      }
    });
    expect(uploaded).toMatchObject({ copied: 0, failed: 1 });
    expect(writeRow).not.toHaveBeenCalled();

    const missed = await applyEmailedScreenshotCopies({
      rows: [row("e", [shot(SHOT)])],
      store: store(),
      writeRow: async () => false,
      apply: true,
      log: (message) => {
        expect(message).toContain("matched no row");
      }
    });
    expect(missed.failed).toBe(1);
    expect(missed.copied).toBe(0);
  });

  it("logs a refused source without a caller-supplied logger", async () => {
    const summary = await applyEmailedScreenshotCopies({
      rows: [row("e", [shot(`${OTHER}/${RUN}/step-1.jpg`)])],
      store: store(),
      writeRow: async () => true,
      apply: true
    });
    expect(summary.refused).toBe(1);
    expect(summary.copied).toBe(0);
  });
});

describe("referenced screenshot scan", () => {
  beforeEach(() => {
    hoisted.createClient.mockReset();
    hoisted.readMovedRows.mockReset();
    hoisted.update.mockReset();
    hoisted.DataApiClient.mockReset();
    hoisted.DataApiClient.mockImplementation(function (businessId: string) {
      return { businessId, update: hoisted.update };
    });
    hoisted.readMovedRows.mockResolvedValue([]);
  });

  it("pages a full central page and a full box page, and drops a foreign path", async () => {
    const central = Array.from({ length: 101 }, (_, index) =>
      row(`c${index}`, [shot(`${BIZ}/${RUN}/c-${index}.jpg`)])
    );
    central[0] = row("c0", [shot(`${BIZ}/${RUN}/c-0.jpg`), shot(`${OTHER}/${RUN}/nope.jpg`)]);
    const box = Array.from({ length: 101 }, (_, index) =>
      row(`b${index}`, [shot(`${BIZ}/${RUN}/b-${index}.jpg`)])
    );
    const db = makeDb({
      onCentral: (offset) => ({ data: central.slice(offset, offset + 100), error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    hoisted.readMovedRows.mockImplementation(async (_businessId: string, req: { offset: number }) =>
      box.slice(req.offset, req.offset + 100)
    );
    const paths = await loadLiveReferencedScreenshotPaths(() => false, db as never);
    expect(paths?.size).toBe(202);
    expect(paths?.has(`${BIZ}/${RUN}/c-0.jpg`)).toBe(true);
    expect(paths?.has(`${BIZ}/${RUN}/c-100.jpg`)).toBe(true);
    expect(paths?.has(`${BIZ}/${RUN}/b-100.jpg`)).toBe(true);
    expect(paths?.has(`${OTHER}/${RUN}/nope.jpg`)).toBe(false);
    const offsets = hoisted.readMovedRows.mock.calls.map((call) => call[1].offset);
    expect(offsets).toEqual([0, 100]);
  });

  it("returns null when the budget trips before the scan finishes", async () => {
    const immediate = makeDb({
      onCentral: () => {
        throw new Error("should not read");
      }
    });
    expect(await listAllEmailedScreenshotRows(() => true, immediate as never)).toBeNull();

    let checks = 0;
    const offsets: number[] = [];
    const midCentral = makeDb({
      onCentral: (offset) => {
        offsets.push(offset);
        return {
          data: Array.from({ length: 100 }, () => row("c", [shot(SHOT)])),
          error: null
        };
      },
      onBusinesses: () => {
        throw new Error("should not list businesses");
      }
    });
    expect(
      await listAllEmailedScreenshotRows(() => {
        checks += 1;
        return checks > 1;
      }, midCentral as never)
    ).toBeNull();
    expect(offsets).toEqual([0]);
  });

  it("reads central email_log and every vps box, and ignores a foreign box row", async () => {
    const boxOnly = `${BIZ}/${RUN}/step-4.jpg`;
    const db = makeDb({
      onCentral: () => ({
        data: [row("c1", [shot(SHOT)])],
        error: null
      }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    hoisted.readMovedRows.mockResolvedValue([
      row("c1", [shot(`${BIZ}/${RUN}/step-should-not-win.jpg`)]),
      row("box-1", [shot(boxOnly)]),
      row("junk", [{ filename: "a.pdf", storage_path: "docs/a.pdf", bucket: EMAIL_ATTACHMENTS_BUCKET }]),
      row("foreign", [shot(`${OTHER}/${RUN}/step-1.jpg`)], OTHER)
    ]);
    const rows = await listAllEmailedScreenshotRows(() => false, db as never);
    const paths = await loadLiveReferencedScreenshotPaths(() => false, db as never);
    expect(rows?.map((item) => item.id).sort()).toEqual(["box-1", "c1"]);
    expect(paths).toEqual(new Set([SHOT, boxOnly]));
    expect(db.seen).toContainEqual({
      op: "contains",
      table: "email_log",
      value: [{ bucket: AIFLOW_SCREENSHOT_BUCKET }]
    });
    expect(db.seen).toContainEqual(
      expect.objectContaining({
        op: "range",
        table: "businesses",
        offset: 0,
        filters: { data_residency_mode: "vps" }
      })
    );
    expect(hoisted.readMovedRows).toHaveBeenCalledWith(BIZ, {
      table: "email_log",
      columns: ["id", "business_id", "attachments"],
      order: [{ column: "id", ascending: true }],
      limit: 100,
      offset: 0
    });
    expect(hoisted.createClient).not.toHaveBeenCalled();
  });

  it("pages the vps business list and treats null pages as empty", async () => {
    const ids = Array.from({ length: 100 }, (_item, index) =>
      `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`
    );
    const db = makeDb({
      onCentral: () => ({ data: null, error: null }),
      onBusinesses: (offset) =>
        offset === 0
          ? { data: ids.map((id) => ({ id })), error: null }
          : { data: [{ id: OTHER }], error: null }
    });
    const rows = await listAllEmailedScreenshotRows(() => false, db as never);
    expect(rows).toEqual([]);
    expect(hoisted.readMovedRows).toHaveBeenCalledTimes(101);
    const nullBusinesses = makeDb({
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: null, error: null })
    });
    expect(await listAllEmailedScreenshotRows(() => false, nullBusinesses as never)).toEqual([]);
    expect(hoisted.readMovedRows).toHaveBeenLastCalledWith(
      OTHER,
      expect.objectContaining({ offset: 0, table: "email_log" })
    );
  });

  it("throws when a page fails and returns null when the scan stops early", async () => {
    const centralDown = makeDb({
      onCentral: () => ({ data: null, error: { message: "boom" } })
    });
    await expect(listAllEmailedScreenshotRows(() => false, centralDown as never)).rejects.toThrow(
      "email_log screenshot scan: boom"
    );

    const vpsDown = makeDb({
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: null, error: { message: "biz down" } })
    });
    await expect(listAllEmailedScreenshotRows(() => false, vpsDown as never)).rejects.toThrow(
      "vps business list: biz down"
    );

    const db = makeDb({
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    let checks = 0;
    const stopped = await loadLiveReferencedScreenshotPaths(() => {
      checks += 1;
      return checks > 1;
    }, db as never);
    expect(stopped).toBeNull();
    expect(hoisted.readMovedRows).not.toHaveBeenCalled();

    const empty = makeDb({});
    hoisted.createClient.mockResolvedValue(empty);
    const none = await loadLiveReferencedScreenshotPaths(() => false);
    expect(none).toEqual(new Set());
    expect(hoisted.createClient).toHaveBeenCalledTimes(1);
  });
});

describe("email_log attachment rewrite", () => {
  beforeEach(() => {
    hoisted.update.mockReset();
    hoisted.DataApiClient.mockReset();
    hoisted.DataApiClient.mockImplementation(function (businessId: string) {
      return { businessId, update: hoisted.update };
    });
  });

  const next = [{ ...shot(DEST), bucket: EMAIL_ATTACHMENTS_BUCKET }];

  it("updates the central row for that business and stops when a row matches", async () => {
    const db = makeDb({
      onUpdate: () => ({ data: [{ id: "e1" }], error: null })
    });
    const box = vi.fn(async () => true);
    const ok = await writeEmailedScreenshotAttachments(db as never, row("e1", []), next, box);
    expect(ok).toBe(true);
    expect(box).not.toHaveBeenCalled();
    expect(db.seen[0]).toMatchObject({
      op: "update",
      table: "email_log",
      filters: { id: "e1", business_id: BIZ },
      attachments: next
    });
  });

  it("updates the box when central has no row, and reports a miss", async () => {
    const missed = makeDb({ onUpdate: () => ({ data: [], error: null }) });
    expect(await writeEmailedScreenshotAttachments(missed as never, row("e1", []), next)).toBe(false);

    const db = makeDb({ onUpdate: () => ({ data: null, error: null }) });
    const box = vi.fn(async () => false);
    expect(await writeEmailedScreenshotAttachments(db as never, row("e1", []), next, box)).toBe(false);
    expect(box).toHaveBeenCalledWith(BIZ, "e1", next);

    const again = makeDb({ onUpdate: () => ({ data: [], error: null }) });
    const hit = vi.fn(async () => true);
    expect(await writeEmailedScreenshotAttachments(again as never, row("e1", []), next, hit)).toBe(true);
  });

  it("throws when the central update fails", async () => {
    const db = makeDb({
      onUpdate: () => ({ data: null, error: { message: "locked" } })
    });
    await expect(writeEmailedScreenshotAttachments(db as never, row("e1", []), next)).rejects.toThrow(
      "email_log attachment rewrite: locked"
    );
  });

  it("writes the box row only for this business", async () => {
    hoisted.update.mockResolvedValueOnce({ ok: false, error: "internal", message: "nope" });
    await expect(updateBoxEmailedScreenshotAttachments(BIZ, "e1", next)).rejects.toThrow(
      "box email_log rewrite: nope"
    );

    hoisted.update.mockResolvedValueOnce({ ok: true, rows: [] });
    expect(await updateBoxEmailedScreenshotAttachments(BIZ, "e1", next)).toBe(false);

    hoisted.update.mockResolvedValueOnce({ ok: true, rows: [{ id: "e1" }] });
    expect(await updateBoxEmailedScreenshotAttachments(BIZ, "e1", next)).toBe(true);
    expect(hoisted.DataApiClient).toHaveBeenCalledWith(BIZ);
    expect(hoisted.update).toHaveBeenCalledWith({
      table: "email_log",
      set: { attachments: next },
      filters: [
        { column: "id", op: "eq", value: "e1" },
        { column: "business_id", op: "eq", value: BIZ }
      ],
      returning: true
    });
  });
});
