import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TASKS_VIEW_WINDOW_CLASS } from "@/components/dashboard/tasks-view-window";

/**
 * Every Tasks view is the same viewport window as the pipeline board's
 * columns. A one-off max-height on a single view is how List and Data grew
 * the page while the board stayed put.
 */

const ROOT = join(__dirname, "..");
const VIEWS = [
  "src/components/dashboard/PipelineBoard.tsx",
  "src/components/dashboard/LeadDataGrid.tsx",
  "src/components/dashboard/TaskCenter.tsx",
  "src/components/dashboard/DealsBoard.tsx",
  "src/components/dashboard/TodosPanel.tsx"
];

describe("tasks views share the board window", () => {
  it("is the board column's viewport window", () => {
    expect(TASKS_VIEW_WINDOW_CLASS).toBe("max-h-[calc(100vh-16rem)] overflow-y-auto");
  });

  it.each(VIEWS)("%s scrolls inside that window", (rel) => {
    const src = readFileSync(join(ROOT, rel), "utf8");
    expect(src).toContain("TASKS_VIEW_WINDOW_CLASS");
  });
});
