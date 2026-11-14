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
  backfillCanFinish,
  emailedScreenshotBackfillFinished,
  listAllEmailedScreenshotRows,
  loadLiveReferencedScreenshotPaths,
  markEmailedScreenshotBackfillComplete,
  readEmailedScreenshotCheckpoint,
  runEmailedScreenshotBackfill,
  writeEmailedScreenshotCheckpoint,
  updateBoxEmailedScreenshotAttachments,
  writeEmailedScreenshotAttachments
} from "@/lib/email/emailed-screenshot-copy";
import {
  AIFLOW_SCREENSHOT_BUCKET,
  EMAIL_ATTACHMENTS_BUCKET,
  emailedScreenshotCopyPath,
  isAiFlowScreenshotAttachment,
  resolveFlowEmailScreenshot,
  retainedScreenshotPathsFromAttachments,
  screenshotPathsFromAttachments,
  screenshotRetainedForEmail,
  sendFlowEmailAfterScreenshot,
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
  onCentral?: (afterId: string | null) => QueryResult;
  onBusinesses?: (offset: number) => QueryResult;
  onUpdate?: (attachments: unknown, filters: Record<string, unknown>) => QueryResult;
  onRetentionRead?: (filters: Record<string, unknown>) => QueryResult;
  onUpsert?: (payload: unknown) => { error: { message: string } | null };
}) {
  const seen: Array<Record<string, unknown>> = [];
  const db = {
    seen,
    from(table: string) {
      const state: {
        filters: Record<string, unknown>;
        update?: unknown;
        contains?: unknown;
        afterId: string | null;
      } = { filters: {}, afterId: null };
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
      builder.filter = (column: string, operator: string, value: unknown) => {
        seen.push({ op: "filter", table, column, operator, value });
        if (operator === "cs") state.contains = value;
        return chain();
      };
      builder.order = () => chain();
      builder.eq = (column: string, value: unknown) => {
        state.filters[column] = value;
        return chain();
      };
      builder.gt = (column: string, value: string) => {
        state.afterId = value;
        state.filters[column] = value;
        return chain();
      };
      builder.update = (payload: { attachments: unknown }) => {
        state.update = payload.attachments;
        return chain();
      };
      builder.abortSignal = () => chain();
      builder.upsert = (payload: unknown) => {
        seen.push({ op: "upsert", table, payload });
        return Promise.resolve((opts.onUpsert ?? (() => ({ error: null })))(payload));
      };
      builder.maybeSingle = () => {
        seen.push({ op: "maybeSingle", table, filters: { ...state.filters } });
        // Filters are passed so a test can answer a per-row read (fleet
        // checkpoint vs a per-business box cursor) differently.
        return Promise.resolve(
          (opts.onRetentionRead ?? (() => ({ data: null, error: null })))({ ...state.filters })
        );
      };
      builder.limit = () => {
        seen.push({
          op: "limit",
          table,
          afterId: state.afterId,
          contains: state.contains
        });
        return Promise.resolve(
          (opts.onCentral ?? (() => ({ data: [], error: null })))(state.afterId)
        );
      };
      builder.range = (offset: number) => {
        seen.push({
          op: "range",
          table,
          offset,
          contains: state.contains,
          filters: { ...state.filters }
        });
        return Promise.resolve((opts.onBusinesses ?? (() => ({ data: [], error: null })))(offset));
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

  it("keeps every screenshot path an email names, including one outside the business", () => {
    const foreign = `${OTHER}/${RUN}/step-9.jpg`;
    expect(
      screenshotPathsFromAttachments([
        shot(SHOT),
        shot(foreign),
        { filename: "note.pdf", storage_path: "docs/note.pdf", bucket: EMAIL_ATTACHMENTS_BUCKET },
        null,
        "nope"
      ])
    ).toEqual([SHOT, foreign]);
    expect(screenshotPathsFromAttachments(null)).toEqual([]);
    expect(screenshotPathsFromAttachments({ storage_path: SHOT })).toEqual([]);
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
        // A malformed sibling no longer blocks the valid screenshot on the
        // same row: the dry run counts the copy instead of leaving it.
        row("j", [shot(SHOT), { filename: 1, storage_path: "bad" }])
      ],
      store: quietStore,
      writeRow: async () => true,
      apply: false
    });
    expect(summary).toMatchObject({ unchanged: 9, copied: 1, refused: 0, missing: 0, failed: 0 });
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
    expect(summary).toEqual({
      copied: 1,
      unchanged: 0,
      refused: 1,
      missing: 0,
      failed: 0,
      stoppedEarly: false
    });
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
    expect(missing).toMatchObject({ copied: 0, missing: 1, failed: 1 });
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

  it("stops before the next row when the time budget is spent", async () => {
    const files = store();
    let checks = 0;
    const writeRow = vi.fn(async () => true);
    const summary = await applyEmailedScreenshotCopies({
      rows: [row("e1", [shot(SHOT)]), row("e2", [shot(SHOT_2)])],
      store: files,
      writeRow,
      apply: true,
      pastBudget: () => {
        checks += 1;
        return checks > 1;
      }
    });
    expect(summary.stoppedEarly).toBe(true);
    expect(summary.copied).toBe(1);
    expect(summary.failed).toBe(0);
    expect(files.downloads).toEqual([SHOT]);
    expect(writeRow).toHaveBeenCalledTimes(1);
  });

  it("stops before a download, an upload, or a row write when the copy-call cap is spent", async () => {
    const writeRow = vi.fn(async () => true);
    const none = store();
    const blocked = await applyEmailedScreenshotCopies({
      rows: [row("e", [shot(SHOT)])],
      store: none,
      writeRow,
      apply: true,
      copyCalls: { left: 0 }
    });
    expect(blocked.stoppedEarly).toBe(true);
    expect(blocked.copied).toBe(0);
    expect(blocked.failed).toBe(0);
    expect(none.downloads).toEqual([]);

    const one = store();
    const afterDownload = await applyEmailedScreenshotCopies({
      rows: [row("e", [shot(SHOT)])],
      store: one,
      writeRow,
      apply: true,
      copyCalls: { left: 1 }
    });
    expect(afterDownload.stoppedEarly).toBe(true);
    expect(afterDownload.copied).toBe(0);
    expect(one.downloads).toEqual([SHOT]);
    expect(one.uploads).toEqual([]);
    expect(writeRow).not.toHaveBeenCalled();

    const two = store();
    const afterUpload = await applyEmailedScreenshotCopies({
      rows: [row("e", [shot(SHOT)])],
      store: two,
      writeRow,
      apply: true,
      copyCalls: { left: 2 }
    });
    expect(afterUpload.stoppedEarly).toBe(true);
    expect(afterUpload.copied).toBe(0);
    expect(two.uploads).toHaveLength(1);
    expect(writeRow).not.toHaveBeenCalled();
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

  it("pages a full central page and a full box page, and keeps a foreign screenshot path", async () => {
    const central = Array.from({ length: 101 }, (_, index) =>
      row(`c${index}`, [shot(`${BIZ}/${RUN}/c-${index}.jpg`)])
    );
    central[0] = row("c0", [shot(`${BIZ}/${RUN}/c-0.jpg`), shot(`${OTHER}/${RUN}/nope.jpg`)]);
    const box = Array.from({ length: 101 }, (_, index) =>
      row(`b${index}`, [shot(`${BIZ}/${RUN}/b-${index}.jpg`)])
    );
    const db = makeDb({
      onCentral: (afterId) => {
        const start = afterId ? central.findIndex((item) => item.id === afterId) + 1 : 0;
        return { data: central.slice(start, start + 100), error: null };
      },
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    hoisted.readMovedRows.mockImplementation(async (_businessId: string, req: { filters?: Array<{ value: string }> }) => {
      const afterId = req.filters?.[0]?.value;
      const start = afterId ? box.findIndex((item) => item.id === afterId) + 1 : 0;
      return box.slice(start, start + 100);
    });
    const paths = await loadLiveReferencedScreenshotPaths(() => false, db as never);
    expect(paths.complete).toBe(true);
    expect(paths.paths.size).toBe(203);
    expect(paths.paths.has(`${BIZ}/${RUN}/c-0.jpg`)).toBe(true);
    expect(paths.paths.has(`${BIZ}/${RUN}/c-100.jpg`)).toBe(true);
    expect(paths.paths.has(`${BIZ}/${RUN}/b-100.jpg`)).toBe(true);
    expect(paths.paths.has(`${OTHER}/${RUN}/nope.jpg`)).toBe(true);
    const cursors = hoisted.readMovedRows.mock.calls.map((call) => call[1].filters?.[0]?.value ?? null);
    expect(cursors[0]).toBeNull();
    expect(cursors[1]).toBe(box[99].id);
    const centralCursors = db.seen.filter((entry) => entry.op === "limit").map((entry) => entry.afterId);
    expect(centralCursors[0]).toBeNull();
    expect(centralCursors[1]).toBe(central[99].id);
  });

  it("returns null when the budget trips before the scan finishes", async () => {
    const immediate = makeDb({
      onCentral: () => {
        throw new Error("should not read");
      }
    });
    expect((await listAllEmailedScreenshotRows(() => true, immediate as never)).complete).toBe(false);

    let checks = 0;
    const cursors: Array<string | null> = [];
    const midCentral = makeDb({
      onCentral: (afterId) => {
        cursors.push(afterId);
        return {
          data: Array.from({ length: 100 }, (_item, index) => row(`c${index}`, [shot(SHOT)])),
          error: null
        };
      },
      onBusinesses: () => {
        throw new Error("should not list businesses");
      }
    });
    expect(
      (
        await listAllEmailedScreenshotRows(() => {
          checks += 1;
          return checks > 1;
        }, midCentral as never)
      ).complete
    ).toBe(false);
    expect(cursors).toEqual([null]);
  });

  it("does not copy a foreign box row, and still retains every screenshot path it names", async () => {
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
    expect(rows.complete).toBe(true);
    expect(rows.rows.map((item) => item.id).sort()).toEqual(["box-1", "c1"]);
    expect(paths.paths).toEqual(
      new Set([SHOT, boxOnly, `${BIZ}/${RUN}/step-should-not-win.jpg`, `${OTHER}/${RUN}/step-1.jpg`])
    );
    expect(paths.excludedBusinessIds).toEqual([]);
    expect(db.seen).toContainEqual({
      op: "filter",
      table: "email_log",
      column: "attachments",
      operator: "cs",
      value: JSON.stringify([{ bucket: AIFLOW_SCREENSHOT_BUCKET }])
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
      filters: [],
      order: [{ column: "id", ascending: true }],
      limit: 100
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
    expect(rows).toEqual({ rows: [], paths: new Set(), excludedBusinessIds: [], complete: true });
    expect(hoisted.readMovedRows).toHaveBeenCalledTimes(101);
    const nullBusinesses = makeDb({
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: null, error: null })
    });
    expect(await listAllEmailedScreenshotRows(() => false, nullBusinesses as never)).toEqual({
      rows: [],
      paths: new Set(),
      excludedBusinessIds: [],
      complete: true
    });
    expect(hoisted.readMovedRows).toHaveBeenLastCalledWith(
      OTHER,
      expect.objectContaining({ table: "email_log", limit: 100, filters: [] })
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
    expect(stopped.complete).toBe(false);
    expect(hoisted.readMovedRows).not.toHaveBeenCalled();

    const empty = makeDb({});
    hoisted.createClient.mockResolvedValue(empty);
    const none = await loadLiveReferencedScreenshotPaths(() => false);
    expect(none).toEqual({ paths: new Set(), excludedBusinessIds: [], complete: true });
    expect(hoisted.createClient).toHaveBeenCalledTimes(1);
  });

  it("excludes a box whose keyset page does not advance", async () => {
    const db = makeDb({
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    hoisted.readMovedRows.mockResolvedValue(
      Array.from({ length: 100 }, () => row("same", [shot(SHOT)]))
    );
    const scan = await loadLiveReferencedScreenshotPaths(() => false, db as never);
    expect(scan.complete).toBe(true);
    expect(scan.excludedBusinessIds).toEqual([BIZ]);
  });

  it("excludes only the vps business whose box read failed", async () => {
    const db = makeDb({
      onCentral: () => ({ data: [row("c1", [shot(SHOT)])], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }, { id: OTHER }], error: null })
    });
    hoisted.readMovedRows.mockImplementation(async (businessId: string) => {
      if (businessId === BIZ) throw new Error("box down");
      return [row("box-b", [shot(`${OTHER}/${RUN}/step-1.jpg`)], OTHER)];
    });
    const scan = await loadLiveReferencedScreenshotPaths(() => false, db as never);
    expect(scan.complete).toBe(true);
    expect(scan.excludedBusinessIds).toEqual([BIZ]);
    expect(scan.paths.has(SHOT)).toBe(true);
    expect(scan.paths.has(`${OTHER}/${RUN}/step-1.jpg`)).toBe(true);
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
    expect(hoisted.DataApiClient).toHaveBeenCalledWith(BIZ, { timeoutMs: 8_000 });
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

  it("aborts a central email_log write that outlives the call budget", async () => {
    const db = {
      from() {
        const builder: Record<string, () => unknown> = {};
        const chain = () => builder;
        builder.update = chain;
        builder.eq = chain;
        builder.abortSignal = chain;
        builder.select = () => new Promise(() => {});
        return builder;
      }
    };
    await expect(
      writeEmailedScreenshotAttachments(db as never, row("e1", []), next, undefined, 20)
    ).rejects.toThrow("screenshot copy call timed out");
  });
});

describe("backfill gate, checkpoint, and send", () => {
  it("does not finish while a reference or a missing source remains", () => {
    expect(backfillCanFinish({ missing: 0, failed: 0 }, 0)).toBe(true);
    expect(backfillCanFinish({ missing: 1, failed: 1 }, 0)).toBe(false);
    expect(backfillCanFinish({ missing: 0, failed: 0 }, 2)).toBe(false);
    expect(backfillCanFinish({ missing: 0, failed: 1 }, 0)).toBe(false);
  });

  it("does not write the marker when the backfill is not finished", async () => {
    const db = makeDb({});
    expect(
      await markEmailedScreenshotBackfillComplete(db as never, { missing: 1, failed: 1, remaining: 1 })
    ).toBe(false);
    expect(db.seen.some((entry) => entry.op === "upsert")).toBe(false);
  });

  it("writes the marker only when nothing remains", async () => {
    const db = makeDb({});
    expect(
      await markEmailedScreenshotBackfillComplete(db as never, {
        missing: 0,
        failed: 0,
        remaining: 0,
        details: { copied: 1 }
      })
    ).toBe(true);
    expect(db.seen[0]).toMatchObject({
      op: "upsert",
      table: "aiflow_screenshot_retention",
      payload: expect.objectContaining({ id: "emailed-screenshot-backfill", checkpoint_id: null })
    });
    const payload = db.seen[0].payload as { completed_at?: string };
    expect(typeof payload.completed_at).toBe("string");
  });

  it("resumes after the checkpoint and withholds the marker when a source is missing", async () => {
    let reads = 0;
    const db = makeDb({
      onRetentionRead: () => ({
        data: {
          completed_at: null,
          checkpoint_id: "e0",
          details: { copied: 1, unchanged: 0, refused: 0, missing: 0, failed: 0 }
        },
        error: null
      }),
      onCentral: (afterId) => {
        reads += 1;
        if (afterId === "e0") return { data: [row("e1", [shot(SHOT)])], error: null };
        return { data: [row("e1", [shot(SHOT)])], error: null };
      },
      onBusinesses: () => ({ data: [], error: null })
    });
    const summary = await runEmailedScreenshotBackfill({
      db: db as never,
      apply: true,
      store: {
        download: async () => ({ data: null, error: { message: "gone" } }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(reads).toBeGreaterThan(0);
    expect(summary.missing).toBeGreaterThan(0);
    expect(summary.failed).toBeGreaterThan(0);
    expect(summary.completed).toBe(false);
    const marked = db.seen
      .filter((entry) => entry.op === "upsert")
      .map((entry) => entry.payload as { completed_at?: string | null; checkpoint_id?: string | null });
    expect(marked.some((payload) => payload.completed_at)).toBe(false);
    expect(marked.some((payload) => payload.checkpoint_id === "e1")).toBe(false);
  });

  it("reads the marker as unfinished when the row is absent", async () => {
    const db = makeDb({ onRetentionRead: () => ({ data: null, error: null }) });
    expect(await emailedScreenshotBackfillFinished(db as never)).toBe(false);
    const done = makeDb({
      onRetentionRead: () => ({ data: { completed_at: "2026-10-31T00:00:00.000Z" }, error: null })
    });
    expect(await emailedScreenshotBackfillFinished(done as never)).toBe(true);
  });

  it("throws when the screenshot copy fails and does not send", async () => {
    const send = vi.fn(async () => "sent");
    await expect(
      sendFlowEmailAfterScreenshot({
        resolve: () =>
          resolveFlowEmailScreenshot({
            businessId: BIZ,
            sourcePath: SHOT,
            filename: "lead-screenshot.jpg",
            download: async () => ({ data: new Uint8Array([1, 2]), error: null }),
            upload: async () => ({ error: { message: "disk full" } })
          }),
        send
      })
    ).rejects.toThrow("screenshot copy failed: disk full");
    expect(send).not.toHaveBeenCalled();
  });

  it("fails the send for good when the source capture is already gone", async () => {
    const send = vi.fn(async () => "sent");
    const log = vi.fn();
    const result = await sendFlowEmailAfterScreenshot({
      resolve: () =>
        resolveFlowEmailScreenshot({
          businessId: BIZ,
          sourcePath: SHOT,
          filename: "lead-screenshot.jpg",
          download: async () => ({ data: null, error: null }),
          upload: async () => ({ error: null }),
          log
        }),
      send
    });
    expect(result).toEqual({
      action: "fail",
      error: "send_email: screenshot no longer stored: no data"
    });
    expect(send).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalled();
  });

  it("fails the send for good when the worker wrapper reports a null body as no data", async () => {
    const send = vi.fn(async () => "sent");
    const log = vi.fn();
    const result = await sendFlowEmailAfterScreenshot({
      resolve: () =>
        resolveFlowEmailScreenshot({
          businessId: BIZ,
          sourcePath: SHOT,
          filename: "lead-screenshot.jpg",
          download: async () => ({ data: null, error: { message: "no data" } }),
          upload: async () => ({ error: null }),
          log
        }),
      send
    });
    expect(result).toEqual({
      action: "fail",
      error: "send_email: screenshot no longer stored: no data"
    });
    expect(send).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalled();
  });

  it("sends only after the screenshot copy is stored", async () => {
    const send = vi.fn(async (shot: { action: string }) => shot.action);
    const result = await sendFlowEmailAfterScreenshot({
      resolve: () =>
        resolveFlowEmailScreenshot({
          businessId: BIZ,
          sourcePath: SHOT,
          filename: "lead-screenshot.jpg",
          download: async () => ({ data: new Uint8Array([4, 5]), error: null }),
          upload: async () => ({ error: null })
        }),
      send
    });
    expect(result).toBe("attach");
    expect(send).toHaveBeenCalledTimes(1);
    const shot = send.mock.calls[0][0] as { action: string; meta: { storage_path: string } };
    expect(shot.meta.storage_path).toBe(DEST);
  });

  it("copies box rows, records a box failure, and does not mark a single business done", async () => {
    let boxCalls = 0;
    const db = makeDb({
      onRetentionRead: () => ({
        data: {
          completed_at: null,
          checkpoint_id: null,
          details: { missing: 3, failed: 9 }
        },
        error: null
      }),
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    hoisted.readMovedRows.mockImplementation(async () => {
      boxCalls += 1;
      if (boxCalls === 1) return [row("b1", [shot(SHOT)])];
      return [];
    });
    const done = await runEmailedScreenshotBackfill({
      db: db as never,
      apply: true,
      store: {
        download: async () => ({ data: new Uint8Array([1]), error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(done.completed).toBe(true);
    expect(done.copied).toBe(1);
    expect(done.failed).toBe(0);
    expect(done.missing).toBe(0);

    hoisted.readMovedRows.mockImplementation(async () => {
      throw new Error("box down");
    });
    const failed = await runEmailedScreenshotBackfill({
      db: db as never,
      apply: true,
      store: {
        download: async () => ({ data: new Uint8Array([1]), error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true,
      log: (message) => {
        expect(message).toContain("box scan failed");
      }
    });
    expect(failed.completed).toBe(false);
    expect(failed.excludedBusinessIds).toEqual([BIZ]);

    const scoped = await runEmailedScreenshotBackfill({
      db: db as never,
      apply: true,
      businessId: BIZ,
      store: {
        download: async () => ({ data: null, error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(scoped.completed).toBe(false);
    expect(scoped.remaining).toBe(-1);

    const badRead = makeDb({
      onRetentionRead: () => ({ data: null, error: { message: "nope" } })
    });
    await expect(readEmailedScreenshotCheckpoint(badRead as never)).rejects.toThrow(
      "screenshot backfill checkpoint: nope"
    );
    const finished = makeDb({
      onRetentionRead: () => ({
        data: { completed_at: "2026-10-31T00:00:00.000Z", checkpoint_id: "e", details: { copied: "x" } },
        error: null
      })
    });
    expect(await readEmailedScreenshotCheckpoint(finished as never)).toMatchObject({ lastId: null, copied: 0 });
    const partial = makeDb({
      onRetentionRead: () => ({
        data: {
          completed_at: null,
          checkpoint_id: null,
          details: { copied: 2, unchanged: 1, refused: 0, missing: 0, failed: 0 }
        },
        error: null
      })
    });
    expect(await readEmailedScreenshotCheckpoint(partial as never)).toMatchObject({ copied: 2, unchanged: 1 });
    const badWrite = makeDb({ onUpsert: () => ({ error: { message: "full" } }) });
    await expect(
      writeEmailedScreenshotCheckpoint(badWrite as never, {
        lastId: "e1",
        copied: 0,
        unchanged: 0,
        refused: 0,
        missing: 0,
        failed: 0
      })
    ).rejects.toThrow("screenshot backfill checkpoint write: full");
    await expect(
      markEmailedScreenshotBackfillComplete(badWrite as never, { missing: 0, failed: 0, remaining: 0 })
    ).rejects.toThrow("screenshot backfill marker write: full");
    const badMarker = makeDb({
      onRetentionRead: () => ({ data: null, error: { message: "down" } })
    });
    await expect(emailedScreenshotBackfillFinished(badMarker as never)).rejects.toThrow(
      "screenshot backfill marker: down"
    );

    let pages = 0;
    const stuck = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    hoisted.readMovedRows.mockImplementation(async () => {
      pages += 1;
      return Array.from({ length: 100 }, () => row("same", [shot(SHOT)]));
    });
    const stalled = await runEmailedScreenshotBackfill({
      db: stuck as never,
      apply: true,
      store: {
        download: async () => ({ data: new Uint8Array([1]), error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(pages).toBeGreaterThan(0);
    expect(stalled.completed).toBe(false);
    expect(stalled.excludedBusinessIds).toContain(BIZ);

    const repeating = makeDb({
      onCentral: () => ({
        data: Array.from({ length: 100 }, () => row("same", [shot(SHOT)])),
        error: null
      }),
      onBusinesses: () => ({ data: [], error: null })
    });
    const dry = await runEmailedScreenshotBackfill({
      db: repeating as never,
      apply: false,
      store: {
        download: async () => ({ data: null, error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(dry.failed).toBe(1);
    expect(dry.completed).toBe(false);

    const quiet = makeDb({
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [], error: null })
    });
    const preview = await runEmailedScreenshotBackfill({
      db: quiet as never,
      apply: false,
      store: {
        download: async () => ({ data: null, error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(preview).toMatchObject({ copied: 0, remaining: 0, completed: false, failed: 0 });

    const fleet = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({
        data: Array.from({ length: 100 }, () => row("same", [shot(SHOT)])),
        error: null
      }),
      onBusinesses: () => ({ data: [], error: null })
    });
    const stuckCentral = await runEmailedScreenshotBackfill({
      db: fleet as never,
      apply: true,
      store: {
        download: async () => ({ data: new Uint8Array([1]), error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(stuckCentral.completed).toBe(false);
    expect(stuckCentral.failed).toBeGreaterThan(0);

    hoisted.readMovedRows.mockResolvedValue([]);
    const oneBusiness = makeDb({
      onCentral: () => ({
        data: [row("e1", [shot(SHOT)], OTHER), row("e2", [shot(`${BIZ}/${RUN}/step-9.jpg`)])],
        error: null
      })
    });
    const only = await runEmailedScreenshotBackfill({
      db: oneBusiness as never,
      apply: true,
      businessId: BIZ,
      store: {
        download: async () => ({ data: new Uint8Array([1]), error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(only.copied).toBe(1);
    expect(only.completed).toBe(false);

    const odd = makeDb({
      onRetentionRead: () => ({
        data: { completed_at: null, checkpoint_id: "e", details: null },
        error: null
      })
    });
    expect(await readEmailedScreenshotCheckpoint(odd as never)).toMatchObject({ lastId: "e", copied: 0 });
    const textDetails = makeDb({
      onRetentionRead: () => ({
        data: { completed_at: null, checkpoint_id: null, details: "nope" },
        error: null
      })
    });
    expect(await readEmailedScreenshotCheckpoint(textDetails as never)).toMatchObject({ copied: 0 });

    hoisted.readMovedRows.mockImplementation(async () => {
      throw "box down";
    });
    const stringFail = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    const stringed = await runEmailedScreenshotBackfill({
      db: stringFail as never,
      apply: true,
      store: {
        download: async () => ({ data: new Uint8Array([1]), error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true,
      log: (_message, details) => {
        expect(details.error).toBe("box down");
      }
    });
    expect(stringed.excludedBusinessIds).toEqual([BIZ]);
  });

  it("stops after the page cap and withholds the marker when verify excludes a box", async () => {
    const capped = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({
        data: Array.from({ length: 100 }, (_, index) =>
          row(`p${index}`, [shot(`${BIZ}/${RUN}/p-${index}.jpg`)])
        ),
        error: null
      }),
      onBusinesses: () => ({ data: [], error: null })
    });
    const limited = await runEmailedScreenshotBackfill({
      db: capped as never,
      apply: true,
      maxPages: 1,
      store: {
        download: async () => ({ data: new Uint8Array([1]), error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(limited.completed).toBe(false);
    expect(limited.copied).toBe(100);

    const boxCap = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    const boxPaused = await runEmailedScreenshotBackfill({
      db: boxCap as never,
      apply: true,
      maxPages: 1,
      store: {
        download: async () => ({ data: new Uint8Array([1]), error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(boxPaused.completed).toBe(false);
    expect(boxPaused.copied).toBe(0);

    hoisted.readMovedRows.mockResolvedValue([row("b1", [shot(SHOT)])]);
    const boxMissing = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    const missedOnBox = await runEmailedScreenshotBackfill({
      db: boxMissing as never,
      apply: true,
      store: {
        download: async () => ({ data: null, error: { message: "gone" } }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(missedOnBox.missing).toBeGreaterThan(0);
    expect(missedOnBox.completed).toBe(false);

    let centralCalls = 0;
    const incompleteVerify = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => {
        centralCalls += 1;
        if (centralCalls === 1) return { data: [], error: null };
        return {
          data: Array.from({ length: 100 }, () => row("same", [shot(SHOT)])),
          error: null
        };
      },
      onBusinesses: () => ({ data: [], error: null })
    });
    const unverified = await runEmailedScreenshotBackfill({
      db: incompleteVerify as never,
      apply: true,
      store: {
        download: async () => ({ data: new Uint8Array([1]), error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(unverified.remaining).toBe(-1);
    expect(unverified.completed).toBe(false);

    const budget = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => {
        throw new Error("should not page");
      }
    });
    const paused = await runEmailedScreenshotBackfill({
      db: budget as never,
      apply: true,
      pastBudget: () => true,
      store: {
        download: async () => ({ data: null, error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(paused.completed).toBe(false);
    expect(paused.copied).toBe(0);

    let businessCalls = 0;
    const excludedVerify = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => {
        businessCalls += 1;
        return { data: businessCalls === 1 ? [] : [{ id: BIZ }], error: null };
      }
    });
    hoisted.readMovedRows.mockRejectedValue(new Error("box down"));
    const blocked = await runEmailedScreenshotBackfill({
      db: excludedVerify as never,
      apply: true,
      store: {
        download: async () => ({ data: new Uint8Array([1]), error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(blocked.remaining).toBe(0);
    expect(blocked.completed).toBe(false);
  });

  it("clears the checkpoint when a row sits before it, then copies that row next run", async () => {
    let checkpoint: string | null = "m0";
    const db = makeDb({
      onRetentionRead: () => ({
        data: { completed_at: null, checkpoint_id: checkpoint, details: {} },
        error: null
      }),
      onUpsert: (payload) => {
        const row = payload as { checkpoint_id?: string | null; completed_at?: string | null };
        if (!row.completed_at) checkpoint = row.checkpoint_id ?? null;
        return { error: null };
      },
      onCentral: (afterId) => {
        if (afterId === "m0") return { data: [], error: null };
        return { data: [row("a0", [shot(SHOT)])], error: null };
      },
      onBusinesses: () => ({ data: [], error: null })
    });
    hoisted.readMovedRows.mockResolvedValue([]);
    const store = {
      download: async () => ({ data: new Uint8Array([1]), error: null }),
      upload: async () => ({ error: null })
    };
    const first = await runEmailedScreenshotBackfill({
      db: db as never,
      apply: true,
      store,
      writeRow: async () => true
    });
    expect(first.copied).toBe(0);
    expect(first.completed).toBe(false);
    expect(first.remaining).toBe(1);
    expect(checkpoint).toBeNull();
    const cleared = db.seen.filter((entry) => entry.op === "upsert").map((entry) => entry.payload);
    expect(cleared).toEqual([
      expect.objectContaining({ id: "emailed-screenshot-backfill", checkpoint_id: null })
    ]);
    expect(cleared.some((payload) => (payload as { completed_at?: string }).completed_at)).toBe(false);

    const second = await runEmailedScreenshotBackfill({
      db: db as never,
      apply: true,
      store,
      writeRow: async () => true
    });
    expect(second.copied).toBe(1);
    expect(second.completed).toBe(false);
  });

  it("counts a refused path as unresolvable and still writes the marker", async () => {
    const foreign = `${OTHER}/${RUN}/step-1.jpg`;
    const db = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({ data: [row("r1", [shot(foreign)])], error: null }),
      onBusinesses: () => ({ data: [], error: null })
    });
    hoisted.readMovedRows.mockResolvedValue([]);
    const writeRow = vi.fn(async () => true);
    const summary = await runEmailedScreenshotBackfill({
      db: db as never,
      apply: true,
      store: {
        download: async () => ({ data: new Uint8Array([1]), error: null }),
        upload: async () => ({ error: null })
      },
      writeRow
    });
    expect(summary.refused).toBe(1);
    expect(summary.copied).toBe(0);
    expect(summary.failed).toBe(0);
    expect(summary.remaining).toBe(0);
    expect(summary.completed).toBe(true);
    expect(writeRow).not.toHaveBeenCalled();
    const marker = db.seen.find((entry) => {
      if (entry.op !== "upsert") return false;
      return typeof (entry.payload as { completed_at?: unknown }).completed_at === "string";
    });
    expect(marker?.payload).toEqual(
      expect.objectContaining({
        id: "emailed-screenshot-backfill",
        checkpoint_id: null,
        details: expect.objectContaining({ refused: 1, remaining: 0 })
      })
    );
  });

  it("does not write the marker when the fresh verify runs out of budget", async () => {
    let checks = 0;
    const db = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({ data: [row("e1", [shot(SHOT)])], error: null }),
      onBusinesses: () => ({ data: [], error: null })
    });
    hoisted.readMovedRows.mockResolvedValue([]);
    const summary = await runEmailedScreenshotBackfill({
      db: db as never,
      apply: true,
      pastBudget: () => {
        checks += 1;
        return checks >= 3;
      },
      store: {
        download: async () => ({ data: new Uint8Array([1]), error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(checks).toBeGreaterThanOrEqual(3);
    expect(summary.copied).toBe(1);
    expect(summary.remaining).toBe(-1);
    expect(summary.completed).toBe(false);
    expect(
      db.seen.some(
        (entry) =>
          entry.op === "upsert" && Boolean((entry.payload as { completed_at?: string }).completed_at)
      )
    ).toBe(false);
  });

  it("stops a page on the copy-call cap and does not checkpoint past the unprocessed row", async () => {
    const downloads: string[] = [];
    const db = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({
        data: [row("e1", [shot(SHOT)]), row("e2", [shot(SHOT_2)])],
        error: null
      }),
      onBusinesses: () => ({ data: [], error: null })
    });
    const summary = await runEmailedScreenshotBackfill({
      db: db as never,
      apply: true,
      maxCopyCalls: 1,
      store: {
        download: async (_bucket, path) => {
          downloads.push(path);
          return { data: new Uint8Array([1]), error: null };
        },
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(downloads).toEqual([SHOT]);
    expect(summary.copied).toBe(0);
    expect(summary.completed).toBe(false);
    expect(summary.remaining).toBe(-1);
    expect(db.seen.some((entry) => entry.op === "upsert")).toBe(false);

    hoisted.readMovedRows.mockResolvedValue([row("b1", [shot(SHOT)])]);
    const boxDb = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    const boxStopped = await runEmailedScreenshotBackfill({
      db: boxDb as never,
      apply: true,
      maxCopyCalls: 0,
      store: {
        download: async () => ({ data: new Uint8Array([1]), error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(boxStopped.copied).toBe(0);
    expect(boxStopped.completed).toBe(false);

    const clearFails = makeDb({
      onRetentionRead: () => ({
        data: { completed_at: null, checkpoint_id: "m0", details: {} },
        error: null
      }),
      onUpsert: () => ({ error: { message: "full" } }),
      onCentral: (afterId) => {
        if (afterId === "m0") return { data: [], error: null };
        return { data: [row("a0", [shot(SHOT)])], error: null };
      },
      onBusinesses: () => ({ data: [], error: null })
    });
    hoisted.readMovedRows.mockResolvedValue([]);
    await expect(
      runEmailedScreenshotBackfill({
        db: clearFails as never,
        apply: true,
        store: {
          download: async () => ({ data: new Uint8Array([1]), error: null }),
          upload: async () => ({ error: null })
        },
        writeRow: async () => true
      })
    ).rejects.toThrow("screenshot backfill checkpoint clear: full");
  });
});

describe("review fixes: transient download, checkpoint marker, box cursor", () => {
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

  const sendShot = (download: () => Promise<{ data: Uint8Array | null; error: { message: string } | null }>) =>
    sendFlowEmailAfterScreenshot({
      resolve: () =>
        resolveFlowEmailScreenshot({
          businessId: BIZ,
          sourcePath: SHOT,
          filename: "lead-screenshot.jpg",
          download,
          upload: async () => ({ error: null })
        }),
      send: async (shot: { action: string }) => shot
    });

  it("throws on a transient download error so the run retries instead of dropping the email", async () => {
    const send = vi.fn(async () => "sent");
    await expect(
      sendFlowEmailAfterScreenshot({
        resolve: () =>
          resolveFlowEmailScreenshot({
            businessId: BIZ,
            sourcePath: SHOT,
            filename: "lead-screenshot.jpg",
            download: async () => ({ data: null, error: { message: "storage 500" } }),
            upload: async () => ({ error: null })
          }),
        send
      })
    ).rejects.toThrow("screenshot download failed: storage 500");
    expect(send).not.toHaveBeenCalled();
  });

  it("fails the send for good only on a real not-found download", async () => {
    const notFound = await sendShot(async () => ({
      data: null,
      error: { message: "Object not found" }
    }));
    expect(notFound).toEqual({
      action: "fail",
      error: "send_email: screenshot no longer stored: Object not found"
    });
    const missing404 = await sendShot(async () => ({
      data: null,
      error: { message: "404 Not Found" }
    }));
    expect(missing404.action).toBe("fail");
  });

  it("checkpoint writes carry accumulated counts and never carry completed_at", async () => {
    const centralRows = Array.from({ length: 100 }, (_v, i) => row(`e${i}`, [shot(SHOT)]));
    const db = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({ data: centralRows, error: null }),
      onBusinesses: () => ({ data: [], error: null })
    });
    const summary = await runEmailedScreenshotBackfill({
      db: db as never,
      apply: true,
      maxPages: 1,
      store: {
        download: async () => ({ data: new Uint8Array([1]), error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(summary.copied).toBe(100);
    expect(summary.completed).toBe(false);
    const checkpoints = db.seen.filter(
      (entry) =>
        entry.op === "upsert" &&
        (entry.payload as { id?: string }).id === "emailed-screenshot-backfill"
    );
    expect(checkpoints.length).toBeGreaterThan(0);
    for (const entry of checkpoints) {
      const payload = entry.payload as { completed_at?: unknown; details?: { copied?: number } };
      expect("completed_at" in payload).toBe(false);
    }
    expect(
      (checkpoints[0].payload as { details: { copied: number } }).details.copied
    ).toBe(100);
  });

  it("a stopped-early run after the gate opened does not reopen it", async () => {
    const centralRows = Array.from({ length: 100 }, (_v, i) => row(`e${i}`, [shot(SHOT)]));
    const db = makeDb({
      onRetentionRead: () => ({
        data: { completed_at: "2026-10-31T00:00:00.000Z", checkpoint_id: "old", details: {} },
        error: null
      }),
      onCentral: () => ({ data: centralRows, error: null }),
      onBusinesses: () => ({ data: [], error: null })
    });
    const summary = await runEmailedScreenshotBackfill({
      db: db as never,
      apply: true,
      maxPages: 1,
      store: {
        download: async () => ({ data: new Uint8Array([1]), error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(summary.completed).toBe(false);
    expect(summary.remaining).toBe(-1);
    const reopened = db.seen.some(
      (entry) =>
        entry.op === "upsert" && (entry.payload as { completed_at?: unknown }).completed_at === null
    );
    expect(reopened).toBe(false);
  });

  it("a box cursor resumes past the page budget instead of rereading from the first id", async () => {
    const boxRows = Array.from({ length: 150 }, (_v, i) => row(`b${String(i + 1).padStart(3, "0")}`, [shot(SHOT)]));
    const boxReads: Array<Record<string, unknown>> = [];
    hoisted.readMovedRows.mockImplementation(async (_businessId: string, request: {
      filters?: Array<{ column: string; op: string; value: string }>;
    }) => {
      const gt = request.filters?.find((f) => f.column === "id" && f.op === "gt")?.value ?? null;
      boxReads.push({ gt });
      const rows = gt ? boxRows.filter((r) => (r.id as string) > gt) : boxRows;
      return rows.slice(0, 100);
    });
    const store = {
      download: async () => ({ data: new Uint8Array([1]), error: null }),
      upload: async () => ({ error: null })
    };
    // Night 1: central takes one page, the box gets one page of 100 rows,
    // then the page budget stops the run. The box cursor must land on b100.
    const night1Db = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    const night1 = await runEmailedScreenshotBackfill({
      db: night1Db as never,
      apply: true,
      maxPages: 2,
      store,
      writeRow: async () => true
    });
    expect(night1.copied).toBe(100);
    expect(night1.completed).toBe(false);
    const cursor = night1Db.seen.find(
      (entry) =>
        entry.op === "upsert" &&
        (entry.payload as { id?: string }).id === `emailed-screenshot-backfill:box:${BIZ}`
    );
    expect(cursor?.payload).toMatchObject({ checkpoint_id: "b100" });

    // Night 2: the stored cursor resumes the box after b100, so the last 50
    // rows are copied. The mock never rewrites attachments, so the fresh
    // verify still sees leftovers and clears the cursors again.
    boxReads.length = 0;
    const night2Db = makeDb({
      onRetentionRead: (filters: Record<string, unknown>) => {
        if (filters.id === `emailed-screenshot-backfill:box:${BIZ}`) {
          return { data: { checkpoint_id: "b100" }, error: null };
        }
        return { data: null, error: null };
      },
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    const night2 = await runEmailedScreenshotBackfill({
      db: night2Db as never,
      apply: true,
      store,
      writeRow: async () => true
    });
    expect(night2.copied).toBe(50);
    expect(boxReads.some((call) => call.gt === "b100")).toBe(true);
    const cleared = night2Db.seen.find(
      (entry) =>
        entry.op === "upsert" &&
        (entry.payload as { id?: string }).id === `emailed-screenshot-backfill:box:${BIZ}` &&
        (entry.payload as { checkpoint_id?: string | null }).checkpoint_id === null
    );
    expect(cleared).toBeDefined();
  });

  it("a single-business run does not move the shared box cursor", async () => {
    hoisted.readMovedRows.mockResolvedValue([row("b1", [shot(SHOT)])]);
    const db = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    const scoped = await runEmailedScreenshotBackfill({
      db: db as never,
      apply: true,
      businessId: BIZ,
      store: {
        download: async () => ({ data: new Uint8Array([1]), error: null }),
        upload: async () => ({ error: null })
      },
      writeRow: async () => true
    });
    expect(scoped.copied).toBe(1);
    expect(
      db.seen.some(
        (entry) =>
          entry.op === "upsert" &&
          String((entry.payload as { id?: string }).id ?? "").startsWith("emailed-screenshot-backfill:box:")
      )
    ).toBe(false);
  });
});

describe("review fixes: malformed attachments, post-marker scan, filtered box pages", () => {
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

  const quietStore = {
    download: async () => ({ data: new Uint8Array([1]), error: null as { message: string } | null }),
    upload: async () => ({ error: null as { message: string } | null })
  };

  const boxRowId = `emailed-screenshot-backfill:box:${BIZ}`;

  it("copies a valid screenshot beside a malformed sibling and keeps the sibling verbatim", async () => {
    const malformed = { filename: 1, storage_path: "bad" };
    const written: unknown[] = [];
    const summary = await applyEmailedScreenshotCopies({
      rows: [row("m", [shot(SHOT), malformed, null, "x"])],
      store: quietStore,
      writeRow: async (_email, next) => {
        written.push(next);
        return true;
      },
      apply: true
    });
    expect(summary).toMatchObject({ copied: 1, failed: 0 });
    const next = written[0] as Array<unknown>;
    expect(next[0]).toMatchObject({ storage_path: DEST, bucket: EMAIL_ATTACHMENTS_BUCKET });
    expect(next[1]).toEqual(malformed);
    expect(next[2]).toBeNull();
    expect(next[3]).toBe("x");
  });

  it("keeps a malformed screenshot path in the retain set after copying the valid sibling", async () => {
    const malformedShot = { storage_path: SHOT_2, bucket: AIFLOW_SCREENSHOT_BUCKET };
    const written: unknown[] = [];
    await applyEmailedScreenshotCopies({
      rows: [row("m", [shot(SHOT), malformedShot])],
      store: quietStore,
      writeRow: async (_email, next) => {
        written.push(next);
        return true;
      },
      apply: true
    });
    expect(screenshotPathsFromAttachments(written[0])).toEqual([SHOT_2]);
  });

  it("throws when the box cursor select fails", async () => {
    const db = makeDb({
      onRetentionRead: (filters: Record<string, unknown>) => {
        if (filters.id === boxRowId) return { data: null, error: { message: "box boom" } };
        return { data: null, error: null };
      },
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    await expect(
      runEmailedScreenshotBackfill({
        db: db as never,
        apply: true,
        store: quietStore,
        writeRow: async () => true
      })
    ).rejects.toThrow("screenshot box backfill checkpoint: box boom");
  });

  it("throws when the box cursor upsert fails", async () => {
    hoisted.readMovedRows.mockResolvedValue([row("b1", [shot(SHOT)])]);
    const db = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null }),
      onUpsert: (payload: unknown) => {
        if ((payload as { id?: string }).id === boxRowId) {
          return { error: { message: "box write boom" } };
        }
        return { error: null };
      }
    });
    await expect(
      runEmailedScreenshotBackfill({
        db: db as never,
        apply: true,
        store: quietStore,
        writeRow: async () => true
      })
    ).rejects.toThrow("screenshot box backfill checkpoint write: box write boom");
  });

  it("throws when clearing the box cursor fails", async () => {
    hoisted.readMovedRows.mockResolvedValue([row("b1", [shot(SHOT)])]);
    const db = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null }),
      onUpsert: (payload: unknown) => {
        const p = payload as { id?: string; checkpoint_id?: string | null };
        if (p.id === boxRowId && p.checkpoint_id === null) {
          return { error: { message: "box clear boom" } };
        }
        return { error: null };
      }
    });
    await expect(
      runEmailedScreenshotBackfill({
        db: db as never,
        apply: true,
        store: quietStore,
        writeRow: async () => true
      })
    ).rejects.toThrow("screenshot box backfill checkpoint clear: box clear boom");
  });

  it("skips the trailing verify once the gate marker exists", async () => {
    let centralCalls = 0;
    let businessCalls = 0;
    const db = makeDb({
      onRetentionRead: (filters: Record<string, unknown>) => {
        if (filters.id === "emailed-screenshot-backfill") {
          return {
            data: { completed_at: "2026-10-31T00:00:00.000Z", checkpoint_id: null, details: {} },
            error: null
          };
        }
        return { data: null, error: null };
      },
      onCentral: () => {
        centralCalls += 1;
        return { data: [], error: null };
      },
      onBusinesses: () => {
        businessCalls += 1;
        return { data: [], error: null };
      }
    });
    const summary = await runEmailedScreenshotBackfill({
      db: db as never,
      apply: true,
      store: quietStore,
      writeRow: async () => true
    });
    expect(summary).toMatchObject({ completed: false, remaining: -1 });
    // One central page for the copy loop and one business list: a verify
    // would have read both a second time.
    expect(centralCalls).toBe(1);
    expect(businessCalls).toBe(1);
    expect(
      db.seen.some(
        (entry) =>
          entry.op === "upsert" && Boolean((entry.payload as { completed_at?: string }).completed_at)
      )
    ).toBe(false);
  });

  it("handles a box with no rows without moving the cursor", async () => {
    hoisted.readMovedRows.mockResolvedValue([]);
    const db = makeDb({
      onRetentionRead: (filters: Record<string, unknown>) => {
        if (filters.id === "emailed-screenshot-backfill") {
          return {
            data: { completed_at: "2026-10-31T00:00:00.000Z", checkpoint_id: null, details: {} },
            error: null
          };
        }
        return { data: null, error: null };
      },
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    const summary = await runEmailedScreenshotBackfill({
      db: db as never,
      apply: true,
      store: quietStore,
      writeRow: async () => true
    });
    expect(summary).toMatchObject({ copied: 0, completed: false, remaining: -1 });
    expect(
      db.seen.some(
        (entry) =>
          entry.op === "upsert" &&
          String((entry.payload as { id?: string }).id ?? "").startsWith("emailed-screenshot-backfill:box:")
      )
    ).toBe(false);
  });

  function pagedBox(rows: Array<Record<string, unknown>>) {
    return async (
      _businessId: string,
      request: {
        filters?: Array<{ column: string; op: string; value: string }>;
        limit?: number;
      }
    ) => {
      const gt = request.filters?.find((f) => f.column === "id" && f.op === "gt")?.value ?? null;
      const rest = gt ? rows.filter((r) => (r.id as string) > gt) : rows;
      return rest.slice(0, request.limit ?? 100);
    };
  }

  function bigBox() {
    const filler = Array.from({ length: 1050 }, (_v, i) =>
      row(`f${String(i).padStart(4, "0")}`, [
        { filename: "note.pdf", storage_path: "docs/note.pdf", bucket: EMAIL_ATTACHMENTS_BUCKET }
      ])
    );
    return [...filler, row("z1", [shot(SHOT)])];
  }

  it("walks past box rows without screenshots without spending the page budget on them", async () => {
    hoisted.readMovedRows.mockImplementation(pagedBox(bigBox()));
    const db = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    const summary = await runEmailedScreenshotBackfill({
      db: db as never,
      apply: true,
      maxPages: 4,
      store: quietStore,
      writeRow: async () => true
    });
    expect(summary.copied).toBe(1);
  });

  it("still stops at the page budget before reaching screenshots past it", async () => {
    hoisted.readMovedRows.mockImplementation(pagedBox(bigBox()));
    const db = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    const summary = await runEmailedScreenshotBackfill({
      db: db as never,
      apply: true,
      maxPages: 1,
      store: quietStore,
      writeRow: async () => true
    });
    expect(summary.copied).toBe(0);
    expect(summary.completed).toBe(false);
  });

  it("ends the box scan when the box keyset does not advance", async () => {
    const filler = Array.from({ length: 100 }, (_v, i) =>
      row(`s${String(i).padStart(3, "0")}`, [
        { filename: "note.pdf", storage_path: "docs/note.pdf", bucket: EMAIL_ATTACHMENTS_BUCKET }
      ])
    );
    let calls = 0;
    hoisted.readMovedRows.mockImplementation(async () => {
      calls += 1;
      return filler;
    });
    const db = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    const summary = await runEmailedScreenshotBackfill({
      db: db as never,
      apply: true,
      maxPages: 4,
      store: quietStore,
      writeRow: async () => true
    });
    // Two raw fetches for one filtered page, then the box is recorded as
    // failed instead of rereading the same page forever. The run stops
    // early, so no retain-scan calls follow.
    expect(calls).toBe(2);
    expect(summary.copied).toBe(0);
    expect(summary.completed).toBe(false);
    expect(summary.excludedBusinessIds).toEqual([BIZ]);
  });

  it("stops a box page walk on the time budget instead of reading all ten raw pages", async () => {
    const filler = Array.from({ length: 100 }, (_v, i) =>
      row(`t${String(i).padStart(3, "0")}`, [
        { filename: "note.pdf", storage_path: "docs/note.pdf", bucket: EMAIL_ATTACHMENTS_BUCKET }
      ])
    );
    let reads = 0;
    hoisted.readMovedRows.mockImplementation(async () => {
      reads += 1;
      return filler;
    });
    const db = makeDb({
      onRetentionRead: () => ({ data: null, error: null }),
      onCentral: () => ({ data: [], error: null }),
      onBusinesses: () => ({ data: [{ id: BIZ }], error: null })
    });
    const summary = await runEmailedScreenshotBackfill({
      db: db as never,
      apply: true,
      pastBudget: () => reads >= 1,
      store: quietStore,
      writeRow: async () => true
    });
    // The walk stops before the second raw read even though the cap
    // allows ten, so the run ends unfinished: no completion marker, and
    // the box cursor is kept at the last scanned row for the next night.
    expect(reads).toBe(1);
    expect(summary.completed).toBe(false);
    expect(
      db.seen.some(
        (entry) =>
          entry.op === "upsert" && Boolean((entry.payload as { completed_at?: string }).completed_at)
      )
    ).toBe(false);
    expect(
      db.seen.some(
        (entry) =>
          entry.op === "upsert" &&
          (entry.payload as { id?: string }).id === boxRowId &&
          (entry.payload as { checkpoint_id?: string }).checkpoint_id === "t099"
      )
    ).toBe(true);
  });
});
