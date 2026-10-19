"use client";

/**
 * To-dos list (/dashboard/tasks, To-dos view).
 *
 * A flat work list over the business's to-dos: newest due date first, with
 * open / overdue / done filter chips and an assignee filter (the same roster
 * the lead card editor's Owner dropdown offers). Overdue is oldest due date
 * first. Overdue is also derived client-side from the shared predicate (due
 * in the past, not completed) and flagged on the row; nothing is stored for it.
 *
 * Managers (manage_settings) get a quick-add row (title + optional due,
 * assignee, linked contact/deal), the completion checkbox, and a small modal
 * editor; staff see the list read-only, same split as the deals board.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Briefcase, Pencil, Plus, RefreshCw, User, X } from "lucide-react";
import { Card } from "@/components/ui/Card";
import {
  MAX_TODO_DETAILS_LENGTH,
  MAX_TODO_TITLE_LENGTH,
  applyTodoCompletion,
  formatTodoDueAtLocal,
  isTodoOverdue,
  todoLandingFilters,
  type Todo,
  type TodoListFilters,
  type TodoListView,
  type TodoStatusFilter
} from "@/lib/todos/core";
import type { TodoWithRefs } from "@/lib/todos/db";
import { TASKS_VIEW_WINDOW_CLASS } from "@/components/dashboard/tasks-view-window";
import { InfiniteScrollFooter } from "@/components/dashboard/InfiniteScrollFooter";

type ApiEnvelope<T> = { ok: boolean; data?: T; error?: { message?: string } };

async function readEnvelope<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiEnvelope<T>;
  if (!res.ok || !json.ok || !json.data) {
    throw new Error(json.error?.message ?? "Request failed");
  }
  return json.data;
}

type RosterOption = { id: string; name: string };
type DealOption = { id: string; title: string };

/** Each filter chip's label key, so the chips and the "showing X"
 * confirmation always name a chip the same way. */
const CHIP_LABEL_KEY: Record<TodoStatusFilter, "filterOpen" | "filterOverdue" | "filterDone"> = {
  open: "filterOpen",
  overdue: "filterOverdue",
  done: "filterDone"
};

/**
 * The four shapes a write confirmation can take: the row is in the list
 * being looked at, or the chip moved, or the assignee filter cleared, or
 * both. Creating and saving use the same four, with the same wording after
 * the verb, so the two paths never describe one outcome two ways.
 */
type WriteNoticeKeys = {
  here: "addedHere" | "savedHere";
  status: "addedShowingStatus" | "savedShowingStatus";
  assignee: "addedShowingAssignee" | "savedShowingAssignee";
  both: "addedShowingBoth" | "savedShowingBoth";
};

const ADDED_NOTICE: WriteNoticeKeys = {
  here: "addedHere",
  status: "addedShowingStatus",
  assignee: "addedShowingAssignee",
  both: "addedShowingBoth"
};

const SAVED_NOTICE: WriteNoticeKeys = {
  here: "savedHere",
  status: "savedShowingStatus",
  assignee: "savedShowingAssignee",
  both: "savedShowingBoth"
};

/** ISO instant → the viewer-local "Tue, Aug 25, 2:00 PM" for row labels and
 * the editor summary. Delegates to the shared formatter so the year suffix
 * follows the same rule here as in the assignment SMS; an unparseable
 * instant falls back to showing the raw value. */
function dueLabel(iso: string): string {
  return formatTodoDueAtLocal(iso) ?? iso;
}

/** ISO instant → the value a datetime-local input holds (viewer-local). */
function isoToLocalInput(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}`;
}

/** datetime-local value → ISO instant (null for empty/unparseable). */
function localInputToIso(value: string): string | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function TodosPanel({
  businessId,
  canManage
}: {
  businessId: string;
  canManage: boolean;
}) {
  const t = useTranslations("dashboard.todos");
  /** The loaded rows AND the chip they were loaded under, kept together so a
   * late completion response is judged against the list actually on screen. */
  const [list, setList] = useState<TodoListView<TodoWithRefs> | null>(null);
  const [employees, setEmployees] = useState<RosterOption[]>([]);
  const [dealOptions, setDealOptions] = useState<DealOption[]>([]);
  const [status, setStatus] = useState<TodoStatusFilter>("open");
  const [assigneeFilter, setAssigneeFilter] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  /** Confirmation for the last successful write, add or edit, so a save is
   * always acknowledged even when the row lands under different filters. */
  const [addedNotice, setAddedNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editing, setEditing] = useState<TodoWithRefs | null>(null);
  /** The scrolling to-do window. The load-more sentinel watches this, not the page. */
  const listRef = useRef<HTMLDivElement>(null);
  /** Monotonic fetch counter: only the LATEST load may write state, so a
   * slow earlier response can never overwrite a newer filter's list. */
  const loadSeq = useRef(0);
  /** The nextCursor the rows on screen were loaded with. A load-more that
   * started against an older cursor must not append after a refresh. */
  const servedCursor = useRef<string | null>(null);
  /** The filters on screen RIGHT NOW. A create can resolve after the user
   * has moved to another chip, and the values captured when the form was
   * submitted are stale by then; this is always current. */
  const filtersRef = useRef<TodoListFilters>({
    status,
    assigneeEmployeeId: assigneeFilter
  });

  useEffect(() => {
    filtersRef.current = { status, assigneeEmployeeId: assigneeFilter };
  }, [status, assigneeFilter]);

  /**
   * Fetch one view. The filters are an ARGUMENT rather than read from state
   * so this identity never changes: a caller holding an older copy still
   * fetches whatever view it asks for, and the rows are stamped with the
   * filters the request actually used.
   */
  const load = useCallback(
    async (filters: TodoListFilters) => {
      const seq = ++loadSeq.current;
      servedCursor.current = null;
      setLoading(true);
      setLoadingMore(false);
      setLoadMoreError(null);
      setError(null);
      try {
        const params = new URLSearchParams({ businessId, status: filters.status });
        if (filters.assigneeEmployeeId) {
          params.set("assigneeEmployeeId", filters.assigneeEmployeeId);
        }
        const data = await fetch(`/api/dashboard/todos?${params.toString()}`, {
          cache: "no-store"
        }).then((r) =>
          readEnvelope<{
            todos: TodoWithRefs[];
            nextCursor: string | null;
            employees: RosterOption[];
          }>(r)
        );
        if (seq !== loadSeq.current) return;
        // Stamped with the chip THIS fetch asked for, not whatever the chip
        // reads at the moment the rows land.
        setList({ status: filters.status, rows: data.todos });
        servedCursor.current = data.nextCursor;
        setNextCursor(data.nextCursor);
        setLoadMoreError(null);
        setEmployees(data.employees);
      } catch (e) {
        if (seq !== loadSeq.current) return;
        setError(e instanceof Error ? e.message : t("loadFailed"));
        setList(null);
        setNextCursor(null);
      } finally {
        if (seq === loadSeq.current) setLoading(false);
      }
    },
    [businessId, t]
  );

  const loadMore = useCallback(async () => {
    const filters = filtersRef.current;
    const cursor = nextCursor;
    if (!cursor || loadingMore || servedCursor.current !== cursor) return;
    const seq = loadSeq.current;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const params = new URLSearchParams({
        businessId,
        status: filters.status,
        cursor
      });
      if (filters.assigneeEmployeeId) params.set("assigneeEmployeeId", filters.assigneeEmployeeId);
      const data = await fetch(`/api/dashboard/todos?${params.toString()}`, {
        cache: "no-store"
      }).then((r) =>
        readEnvelope<{ todos: TodoWithRefs[]; nextCursor: string | null }>(r)
      );
      if (seq !== loadSeq.current || servedCursor.current !== cursor) return;
      setList((prev) => {
        if (!prev || prev.status !== filters.status) return prev;
        const seen = new Set(prev.rows.map((row) => row.id));
        return {
          ...prev,
          rows: [...prev.rows, ...data.todos.filter((row) => !seen.has(row.id))]
        };
      });
      const following = data.todos.length === 0 ? null : data.nextCursor;
      servedCursor.current = following;
      setNextCursor(following);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      setLoadMoreError(e instanceof Error ? e.message : t("loadFailed"));
    } finally {
      if (seq === loadSeq.current) setLoadingMore(false);
    }
  }, [businessId, nextCursor, loadingMore, t]);

  useEffect(() => {
    void (async () => {
      await load({ status, assigneeEmployeeId: assigneeFilter });
    })();
  }, [load, status, assigneeFilter]);

  // Deal titles for the link dropdowns; a blip just leaves the list empty
  // (the to-dos themselves still render their linked deal's title).
  useEffect(() => {
    void fetch(`/api/dashboard/deals?businessId=${encodeURIComponent(businessId)}`, {
      cache: "no-store"
    })
      .then((r) => readEnvelope<{ deals: DealOption[] }>(r))
      .then((data) => setDealOptions(data.deals.map((d) => ({ id: d.id, title: d.title }))))
      .catch(() => setDealOptions([]));
  }, [businessId]);

  const toggleComplete = useCallback(
    async (todo: TodoWithRefs) => {
      setActionError(null);
      setBusyId(todo.id);
      try {
        const data = await fetch(
          `/api/dashboard/todos/${encodeURIComponent(todo.id)}?businessId=${encodeURIComponent(businessId)}`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ completed: todo.completedAt === null })
          }
        ).then((r) => readEnvelope<{ todo: Todo }>(r));
        // Merge the authoritative row (the PATCH response carries no resolved
        // refs, keep the row's), then drop it when it no longer belongs under
        // the chip. Read out of the updater, so the chip is the one the list
        // on screen belongs to at the moment this response lands: the user
        // can switch chips mid-request, and judging membership by the chip
        // captured when the request went out hid rows the newer list had
        // just legitimately loaded. A row that list does not hold is left
        // alone, so this can never write over a newer fetch either.
        setList((cur) => (cur ? applyTodoCompletion(cur, data.todo) : cur));
      } catch (e) {
        setActionError(e instanceof Error ? e.message : t("updateFailed"));
      } finally {
        setBusyId(null);
      }
    },
    [businessId, t]
  );

  /**
   * What both write paths do once the server has the row: land the user
   * somewhere the row is actually visible, and say where that is.
   *
   * Quick-add can create a to-do straight out of the current view (a new
   * row is always open, and carries whatever assignee the form named), and
   * the editor can push an existing row out of it (reassign it, or move its
   * due date so Overdue no longer holds it). Either way, reloading the
   * filters already on screen shows nothing new, or shows the row
   * disappearing, and both read as a failed save.
   */
  const settleAfterWrite = useCallback(
    (row: Todo, notice: WriteNoticeKeys) => {
      // Live filters, not the ones captured when the request started: the
      // user may have switched chips while it was in flight.
      const current = filtersRef.current;
      const landing = todoLandingFilters(row, current);
      const movedStatus = landing !== null && landing.status !== current.status;
      const movedAssignee =
        landing !== null && landing.assigneeEmployeeId !== current.assigneeEmployeeId;

      if (movedStatus && movedAssignee) {
        setAddedNotice(t(notice.both, { filter: t(CHIP_LABEL_KEY[landing.status]) }));
      } else if (movedStatus) {
        setAddedNotice(t(notice.status, { filter: t(CHIP_LABEL_KEY[landing.status]) }));
      } else if (movedAssignee) {
        setAddedNotice(t(notice.assignee));
      } else {
        setAddedNotice(t(notice.here));
      }

      if (movedStatus || movedAssignee) {
        // Changing a filter re-runs the load effect, which fetches the view
        // that holds the row; a second fetch here would only be a duplicate.
        if (landing !== null) {
          setStatus(landing.status);
          setAssigneeFilter(landing.assigneeEmployeeId);
        }
        return;
      }
      // Nothing moved, so nothing else will refetch, and the list on screen
      // may have been loaded before this write landed.
      void load(current);
    },
    [load, t]
  );

  const handleAdded = useCallback(
    (created: Todo) => settleAfterWrite(created, ADDED_NOTICE),
    [settleAfterWrite]
  );

  const handleSaved = useCallback(
    (saved: Todo) => {
      setEditing(null);
      settleAfterWrite(saved, SAVED_NOTICE);
    },
    [settleAfterWrite]
  );

  const chips: { id: TodoStatusFilter; label: string }[] = [
    { id: "open", label: t(CHIP_LABEL_KEY.open) },
    { id: "overdue", label: t(CHIP_LABEL_KEY.overdue) },
    { id: "done", label: t(CHIP_LABEL_KEY.done) }
  ];

  if (error) {
    // The retry control lives right on the error card: without it a failed
    // first load stranded the panel until the user left and came back.
    return (
      <Card>
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm text-spark-orange">{error}</p>
          <button
            onClick={() => void load({ status, assigneeEmployeeId: assigneeFilter })}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-parchment/15 px-3 py-1.5 text-xs text-parchment/60 hover:text-parchment"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            {t("refresh")}
          </button>
        </div>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex overflow-hidden rounded-md border border-parchment/15">
          {chips.map((chip) => (
            <button
              key={chip.id}
              onClick={() => {
                // The confirmation described the list the user was just
                // moved to; once they pick a chip themselves it is stale.
                setAddedNotice(null);
                setStatus(chip.id);
              }}
              className={`px-3 py-1.5 text-xs font-medium transition-colors ${
                status === chip.id
                  ? "bg-signal-teal/15 text-signal-teal"
                  : "text-parchment/50 hover:text-parchment/80"
              }`}
            >
              {chip.label}
            </button>
          ))}
        </div>
        <select
          value={assigneeFilter}
          onChange={(e) => {
            // Same reason as the chips: the confirmation named the view the
            // user was moved to, and they have just chosen another one.
            setAddedNotice(null);
            setAssigneeFilter(e.target.value);
          }}
          aria-label={t("filterAssignee")}
          className="rounded-md border border-parchment/15 bg-deep-ink/40 px-2 py-1.5 text-xs text-parchment/80"
        >
          <option value="">{t("assigneeAll")}</option>
          {employees.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
        <div className="ml-auto">
          <button
            onClick={() => void load({ status, assigneeEmployeeId: assigneeFilter })}
            className="inline-flex items-center gap-1.5 rounded-md border border-parchment/15 px-3 py-1.5 text-xs text-parchment/60 hover:text-parchment"
            aria-label={t("refresh")}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            {t("refresh")}
          </button>
        </div>
      </div>

      {canManage && (
        <QuickAddRow
          businessId={businessId}
          employees={employees}
          dealOptions={dealOptions}
          onAdded={handleAdded}
        />
      )}

      {addedNotice && (
        <Card>
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm text-claw-green">{addedNotice}</p>
            <button
              onClick={() => setAddedNotice(null)}
              className="text-parchment/40 hover:text-parchment"
              aria-label={t("dismiss")}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </Card>
      )}

      {actionError && (
        <Card>
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm text-spark-orange">{actionError}</p>
            <button
              onClick={() => setActionError(null)}
              className="text-parchment/40 hover:text-parchment"
              aria-label={t("dismiss")}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </Card>
      )}

      {list !== null && list.rows.length === 0 && (
        <Card>
          <div className="space-y-3 py-4 text-center">
            <p className="text-sm text-parchment/60">{t("empty")}</p>
            {!canManage && <p className="text-xs text-parchment/40">{t("askManager")}</p>}
          </div>
        </Card>
      )}

      {list !== null && list.rows.length > 0 && (
        <div
          ref={listRef}
          className={`${TASKS_VIEW_WINDOW_CLASS} divide-y divide-parchment/10 rounded-lg border border-parchment/10 bg-parchment/5`}
        >
          {list.rows.map((todo) => {
            const overdue = isTodoOverdue(todo);
            const assignee = todo.assigneeEmployeeId
              ? employees.find((m) => m.id === todo.assigneeEmployeeId)?.name ?? null
              : null;
            return (
              <div
                key={todo.id}
                className={`flex items-start gap-3 px-3 py-2.5 ${
                  overdue ? "border-l-2 border-l-spark-orange bg-spark-orange/5" : ""
                }`}
              >
                <input
                  type="checkbox"
                  checked={todo.completedAt !== null}
                  disabled={!canManage || busyId === todo.id}
                  onChange={() => void toggleComplete(todo)}
                  aria-label={todo.completedAt === null ? t("markDone") : t("markOpen")}
                  className="mt-0.5 h-4 w-4 shrink-0 accent-claw-green disabled:opacity-40"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className={`truncate text-sm font-medium ${
                        todo.completedAt !== null
                          ? "text-parchment/40 line-through"
                          : "text-parchment"
                      }`}
                      title={todo.title}
                    >
                      {todo.title}
                    </span>
                    {overdue && (
                      <span className="shrink-0 rounded-full bg-spark-orange/15 px-1.5 py-0.5 text-[10px] font-semibold text-spark-orange">
                        {t("overdueBadge")}
                      </span>
                    )}
                    {canManage && (
                      <button
                        type="button"
                        data-testid="todo-row-edit"
                        onClick={() => setEditing(todo)}
                        className="ml-auto shrink-0 text-parchment/30 hover:text-signal-teal"
                        aria-label={t("editTodo")}
                        title={t("editTodo")}
                      >
                        <Pencil className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                  {todo.details && (
                    <p className="mt-0.5 truncate text-[11px] text-parchment/50" title={todo.details}>
                      {todo.details}
                    </p>
                  )}
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-parchment/50">
                    {todo.dueAt ? (
                      <span className={overdue ? "font-medium text-spark-orange" : ""}>
                        {t("due", { date: dueLabel(todo.dueAt) })}
                      </span>
                    ) : (
                      <span className="text-parchment/30">{t("noDueDate")}</span>
                    )}
                    <span className="inline-flex items-center gap-1">
                      <User className="h-3 w-3" />
                      {assignee ?? t("unassigned")}
                    </span>
                    {todo.contactE164 && (
                      <Link
                        href={`/dashboard/customers/${encodeURIComponent(todo.contactE164)}`}
                        className="hover:text-signal-teal hover:underline"
                        title={todo.contactName ?? todo.contactE164}
                      >
                        {todo.contactName ?? todo.contactE164}
                      </Link>
                    )}
                    {todo.dealTitle && (
                      <span className="inline-flex items-center gap-1" title={todo.dealTitle}>
                        <Briefcase className="h-3 w-3" />
                        {todo.dealTitle}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
          <InfiniteScrollFooter
            hasMore={nextCursor !== null}
            loading={loadingMore}
            error={loadMoreError}
            onLoadMore={() => void loadMore()}
            rootRef={listRef}
          />
        </div>
      )}

      {editing && (
        <TodoEditorModal
          businessId={businessId}
          todo={editing}
          employees={employees}
          dealOptions={dealOptions}
          onClose={() => setEditing(null)}
          onSaved={handleSaved}
          onDeleted={() => {
            // A delete needs no landing: the row is gone on purpose, and the
            // confirm dialog already said so.
            setEditing(null);
            setAddedNotice(null);
            void load({ status, assigneeEmployeeId: assigneeFilter });
          }}
        />
      )}
    </div>
  );
}

type ContactHit = { id: string; customerE164: string; displayName: string | null };

/** Compact contact typeahead over /api/dashboard/customers, shared by the
 * quick-add row and the editor modal (same endpoint the deals editor uses). */
function ContactPicker({
  businessId,
  contactId,
  contactLabel,
  onPick,
  onClear,
  inputClass
}: {
  businessId: string;
  contactId: string | null;
  contactLabel: string | null;
  onPick: (id: string, label: string) => void;
  onClear: () => void;
  inputClass: string;
}) {
  const t = useTranslations("dashboard.todos");
  const [search, setSearch] = useState("");
  const [hits, setHits] = useState<ContactHit[]>([]);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (searchTimer.current) clearTimeout(searchTimer.current);
    const q = search.trim();
    // Everything (including clearing on an emptied box) runs inside the
    // debounce callback, never synchronously in the effect body, so the
    // set-state-in-effect rule's cascading-render concern does not apply.
    searchTimer.current = setTimeout(() => {
      if (!q) {
        setHits([]);
        return;
      }
      void fetch(
        `/api/dashboard/customers?businessId=${encodeURIComponent(businessId)}&search=${encodeURIComponent(q)}&limit=8`,
        { cache: "no-store" }
      )
        .then((r) => readEnvelope<{ customers: ContactHit[] }>(r))
        .then((data) => setHits(data.customers))
        .catch(() => setHits([]));
    }, 250);
    return () => {
      if (searchTimer.current) clearTimeout(searchTimer.current);
    };
  }, [search, businessId]);

  if (contactId) {
    return (
      <div className="flex items-center gap-2">
        <span className="inline-flex items-center gap-1 rounded-full bg-parchment/10 px-2 py-1 text-xs text-parchment/80">
          <User className="h-3 w-3" />
          {contactLabel}
        </span>
        <button
          type="button"
          onClick={onClear}
          className="text-parchment/40 hover:text-parchment"
          aria-label={t("clearContact")}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }
  return (
    <div className="relative">
      <input
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder={t("contactSearchPlaceholder")}
        className={inputClass}
        aria-label={t("editContact")}
      />
      {hits.length > 0 && (
        <div className="absolute z-10 mt-1 max-h-40 w-full overflow-y-auto rounded-md border border-parchment/15 bg-deep-ink">
          {hits.map((hit) => (
            <button
              key={hit.id}
              type="button"
              onClick={() => {
                onPick(hit.id, hit.displayName ?? hit.customerE164);
                setSearch("");
                setHits([]);
              }}
              className="block w-full truncate px-2 py-1.5 text-left text-xs text-parchment/80 hover:bg-parchment/10"
            >
              {hit.displayName ?? hit.customerE164}
              {hit.displayName ? (
                <span className="text-parchment/40"> · {hit.customerE164}</span>
              ) : null}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** The one-line create form: title + optional due / assignee / links. */
function QuickAddRow({
  businessId,
  employees,
  dealOptions,
  onAdded
}: {
  businessId: string;
  employees: RosterOption[];
  dealOptions: DealOption[];
  /** Handed the row the server actually created, so the panel can put the
   * user on a chip that shows it. */
  onAdded: (created: Todo) => void;
}) {
  const t = useTranslations("dashboard.todos");
  const [title, setTitle] = useState("");
  const [dueLocal, setDueLocal] = useState("");
  const [assigneeId, setAssigneeId] = useState("");
  const [dealId, setDealId] = useState("");
  const [contactId, setContactId] = useState<string | null>(null);
  const [contactLabel, setContactLabel] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const inputClass =
    "rounded-md border border-parchment/15 bg-deep-ink/40 px-2 py-1.5 text-xs text-parchment placeholder:text-parchment/30";

  const add = async () => {
    // Guarded here, not just on the button: the title input's Enter key
    // reaches this too, and a double Enter must not double-create.
    if (busy) return;
    const trimmed = title.trim();
    if (!trimmed) {
      setFormError(t("titleRequired"));
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      const data = await fetch(`/api/dashboard/todos?businessId=${encodeURIComponent(businessId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: trimmed,
          ...(dueLocal ? { dueAt: localInputToIso(dueLocal) } : {}),
          ...(assigneeId ? { assigneeEmployeeId: assigneeId } : {}),
          ...(contactId ? { contactId } : {}),
          ...(dealId ? { dealId } : {})
        })
      }).then((r) => readEnvelope<{ todo: Todo }>(r));
      setTitle("");
      setDueLocal("");
      setAssigneeId("");
      setDealId("");
      setContactId(null);
      setContactLabel(null);
      onAdded(data.todo);
    } catch (e) {
      setFormError(e instanceof Error ? e.message : t("addFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <div className="space-y-2">
        {formError && <p className="text-xs text-spark-orange">{formError}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void add();
            }}
            maxLength={MAX_TODO_TITLE_LENGTH}
            placeholder={t("quickAddPlaceholder")}
            aria-label={t("editTitle")}
            className={`${inputClass} min-w-48 flex-1`}
          />
          <input
            type="datetime-local"
            value={dueLocal}
            onChange={(e) => setDueLocal(e.target.value)}
            aria-label={t("editDue")}
            className={inputClass}
          />
          <select
            value={assigneeId}
            onChange={(e) => setAssigneeId(e.target.value)}
            aria-label={t("editAssignee")}
            className={inputClass}
          >
            <option value="">{t("unassigned")}</option>
            {employees.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
          <ContactPicker
            businessId={businessId}
            contactId={contactId}
            contactLabel={contactLabel}
            onPick={(id, label) => {
              setContactId(id);
              setContactLabel(label);
            }}
            onClear={() => {
              setContactId(null);
              setContactLabel(null);
            }}
            inputClass={`${inputClass} w-44`}
          />
          <select
            value={dealId}
            onChange={(e) => setDealId(e.target.value)}
            aria-label={t("editDeal")}
            className={`${inputClass} max-w-40`}
          >
            <option value="">{t("noDeal")}</option>
            {dealOptions.map((d) => (
              <option key={d.id} value={d.id}>
                {d.title}
              </option>
            ))}
          </select>
          <button
            onClick={() => void add()}
            disabled={busy || !title.trim()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-claw-green px-3 py-1.5 text-xs font-semibold text-deep-ink transition-colors hover:bg-claw-green/90 disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            {busy ? t("quickAddAdding") : t("quickAddAdd")}
          </button>
        </div>
      </div>
    </Card>
  );
}

/** Edit one to-do in a modal, the same overlay treatment as the deals
 * editor: full fields plus delete. */
function TodoEditorModal({
  businessId,
  todo,
  employees,
  dealOptions,
  onClose,
  onSaved,
  onDeleted
}: {
  businessId: string;
  todo: TodoWithRefs;
  employees: RosterOption[];
  dealOptions: DealOption[];
  onClose: () => void;
  /** Handed the row the server actually stored, so the panel can land the
   * user on filters that still show it after a reassignment or a due-date
   * change. */
  onSaved: (saved: Todo) => void;
  onDeleted: () => void;
}) {
  const t = useTranslations("dashboard.todos");
  const [title, setTitle] = useState(todo.title);
  const [details, setDetails] = useState(todo.details ?? "");
  const [dueLocal, setDueLocal] = useState(isoToLocalInput(todo.dueAt));
  const [assigneeId, setAssigneeId] = useState(todo.assigneeEmployeeId ?? "");
  const [dealId, setDealId] = useState(todo.dealId ?? "");
  const [contactId, setContactId] = useState<string | null>(todo.contactId);
  const [contactLabel, setContactLabel] = useState<string | null>(
    todo.contactId ? todo.contactName ?? todo.contactE164 : null
  );
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const inputClass =
    "w-full rounded-md border border-parchment/15 bg-deep-ink/40 px-2 py-1.5 text-sm text-parchment placeholder:text-parchment/30";

  const save = async () => {
    const trimmed = title.trim();
    if (!trimmed) {
      setFormError(t("titleRequired"));
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      const data = await fetch(
        `/api/dashboard/todos/${encodeURIComponent(todo.id)}?businessId=${encodeURIComponent(businessId)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: trimmed,
            details: details.trim() ? details : null,
            dueAt: localInputToIso(dueLocal),
            assigneeEmployeeId: assigneeId || null,
            contactId,
            dealId: dealId || null
          })
        }
      ).then((r) => readEnvelope<{ todo: Todo }>(r));
      onSaved(data.todo);
    } catch (e) {
      setFormError(e instanceof Error ? e.message : t("updateFailed"));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!window.confirm(t("deleteConfirm", { title: todo.title }))) return;
    setBusy(true);
    setFormError(null);
    try {
      await fetch(
        `/api/dashboard/todos/${encodeURIComponent(todo.id)}?businessId=${encodeURIComponent(businessId)}`,
        { method: "DELETE", headers: { "Content-Type": "application/json" } }
      ).then((r) => readEnvelope<unknown>(r));
      onDeleted();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : t("deleteFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={t("editTodo")}
    >
      <div
        className="w-full max-w-lg rounded-xl border border-parchment/15 bg-deep-ink p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-parchment">{t("editTodo")}</h3>
          <button
            onClick={onClose}
            className="text-parchment/40 hover:text-parchment"
            aria-label={t("editCancel")}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3">
          {formError && <p className="text-sm text-spark-orange">{formError}</p>}

          <div>
            <label className="mb-1 block text-xs font-medium text-parchment/60" htmlFor="todo-title">
              {t("editTitle")}
            </label>
            <input
              id="todo-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={MAX_TODO_TITLE_LENGTH}
              className={inputClass}
            />
          </div>

          <div>
            <label
              className="mb-1 block text-xs font-medium text-parchment/60"
              htmlFor="todo-details"
            >
              {t("editDetails")}
            </label>
            <textarea
              id="todo-details"
              value={details}
              onChange={(e) => setDetails(e.target.value)}
              maxLength={MAX_TODO_DETAILS_LENGTH}
              rows={3}
              placeholder={t("detailsPlaceholder")}
              className={inputClass}
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-parchment/60" htmlFor="todo-due">
                {t("editDue")}
              </label>
              <input
                id="todo-due"
                type="datetime-local"
                value={dueLocal}
                onChange={(e) => setDueLocal(e.target.value)}
                className={inputClass}
              />
            </div>
            <div>
              <label
                className="mb-1 block text-xs font-medium text-parchment/60"
                htmlFor="todo-assignee"
              >
                {t("editAssignee")}
              </label>
              <select
                id="todo-assignee"
                value={assigneeId}
                onChange={(e) => setAssigneeId(e.target.value)}
                className={inputClass}
              >
                <option value="">{t("unassigned")}</option>
                {employees.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <span className="mb-1 block text-xs font-medium text-parchment/60">
              {t("editContact")}
            </span>
            <ContactPicker
              businessId={businessId}
              contactId={contactId}
              contactLabel={contactLabel}
              onPick={(id, label) => {
                setContactId(id);
                setContactLabel(label);
              }}
              onClear={() => {
                setContactId(null);
                setContactLabel(null);
              }}
              inputClass={inputClass}
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-parchment/60" htmlFor="todo-deal">
              {t("editDeal")}
            </label>
            <select
              id="todo-deal"
              value={dealId}
              onChange={(e) => setDealId(e.target.value)}
              className={inputClass}
            >
              <option value="">{t("noDeal")}</option>
              {/* A linked deal missing from the open list (e.g. beyond the
                  list cap) stays selectable so saving never silently unlinks. */}
              {todo.dealId && !dealOptions.some((d) => d.id === todo.dealId) && (
                <option value={todo.dealId}>{todo.dealTitle ?? t("editDeal")}</option>
              )}
              {dealOptions.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.title}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center justify-between gap-2 pt-1">
            <button
              onClick={() => void remove()}
              disabled={busy}
              className="rounded-md border border-spark-orange/40 px-2.5 py-1.5 text-xs text-spark-orange hover:bg-spark-orange/10 disabled:opacity-40"
            >
              {t("editDelete")}
            </button>
            <div className="flex items-center gap-2">
              <button
                onClick={onClose}
                disabled={busy}
                className="rounded-md border border-parchment/15 px-3 py-1.5 text-xs text-parchment/60 hover:text-parchment disabled:opacity-40"
              >
                {t("editCancel")}
              </button>
              <button
                onClick={() => void save()}
                disabled={busy || !title.trim()}
                className="rounded-lg bg-claw-green px-4 py-1.5 text-xs font-semibold text-deep-ink transition-colors hover:bg-claw-green/90 disabled:opacity-50"
              >
                {busy ? t("editSaving") : t("editSave")}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
