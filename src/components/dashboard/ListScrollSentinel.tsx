"use client";

import { useEffect, useRef, type RefObject } from "react";

/**
 * Loads the next page when this sentinel nears the viewport.
 * `placement="start"` is the top of an oldest-first thread (scroll up).
 *
 * Strings are passed in so a page outside the dashboard (the admin web
 * chat index) can render this without the dashboard message catalog.
 */
export function ListScrollSentinel({
  hasMore,
  loading,
  error,
  onLoadMore,
  placement = "end",
  rootRef,
  loadingLabel,
  failedLabel,
  endLabel
}: {
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  onLoadMore: () => void;
  placement?: "end" | "start";
  /** Scroll pane to observe. Defaults to the browser viewport. */
  rootRef?: RefObject<HTMLElement | null>;
  loadingLabel: string;
  failedLabel: string;
  endLabel: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const onLoadRef = useRef(onLoadMore);
  useEffect(() => {
    onLoadRef.current = onLoadMore;
  }, [onLoadMore]);

  useEffect(() => {
    const el = ref.current;
    // A failed load leaves `error` set and `loading` false. The sentinel is
    // still on screen, so a new observer would fire immediately and retry
    // the same cursor forever. Wait for a click, which clears the error.
    if (!el || !hasMore || loading || error) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) onLoadRef.current();
      },
      { root: rootRef?.current ?? null, rootMargin: "240px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasMore, loading, error, rootRef]);

  return (
    <div
      ref={ref}
      className={placement === "start" ? "py-2 text-center" : "py-3 text-center"}
    >
      {loading ? (
        <p className="text-xs text-parchment/50">{loadingLabel}</p>
      ) : error ? (
        <button
          type="button"
          className="text-xs text-amber-200/80 underline"
          onClick={() => onLoadRef.current()}
        >
          {failedLabel}
        </button>
      ) : hasMore ? (
        <p className="text-xs text-parchment/40">{loadingLabel}</p>
      ) : (
        <p className="text-xs text-parchment/40">{endLabel}</p>
      )}
    </div>
  );
}
