/**
 * The pipeline board's columns are a viewport window: they scroll inside
 * the page instead of growing it. List, Data, Deals, and To-dos use this
 * same window so every Tasks view keeps the page chrome in place and
 * scrolls its own contents.
 */
export const TASKS_VIEW_WINDOW_CLASS = "max-h-[calc(100vh-16rem)] overflow-y-auto";
