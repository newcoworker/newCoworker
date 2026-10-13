"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { SortDir } from "@/lib/dashboard/keyset";
import { dropInFlightPageFetch } from "@/lib/dashboard/page-request";

export type InfinitePage<T> = {
  rows: T[];
  nextCursor: string | null;
};

/**
 * The identity of a loaded page: sort, direction, search, and any extra
 * reset (tag, mailbox, folder). The server render and the hook must build
 * this the same way, or the first paint throws away the server rows and
 * fetches page one again.
 */
export function infinitePageKey(args: {
  sortField: string;
  sortDir: string;
  query: string;
  resetKey?: string;
}): string {
  return `${args.sortField}|${args.sortDir}|${args.query}|${args.resetKey ?? ""}`;
}

/**
 * First page from the server render, then another page when the sentinel
 * scrolls into view. Search and sort changes throw away the loaded rows and
 * ask the server for page one, so the filter covers the whole table.
 */
export function useInfinitePage<T>(args: {
  initialRows: T[];
  initialCursor: string | null;
  /** The sort and query the server render already applied. */
  serverKey: string;
  sortField: string;
  sortDir: SortDir;
  query: string;
  resetKey?: string;
  idOf: (row: T) => string;
  /**
   * Changes when the server render hands over a new first page (a filter
   * navigation or a refresh). Ignored while a client search or sort is the
   * list the user is looking at.
   */
  revision?: string;
  load: (input: {
    cursor: string | null;
    sortField: string;
    sortDir: SortDir;
    query: string;
  }) => Promise<InfinitePage<T>>;
}) {
  const [rows, setRows] = useState(args.initialRows);
  const [cursor, setCursor] = useState<string | null>(args.initialCursor);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadRef = useRef(args.load);
  const idOfRef = useRef(args.idOf);
  useEffect(() => {
    loadRef.current = args.load;
    idOfRef.current = args.idOf;
  }, [args.load, args.idOf]);
  const request = useRef(0);
  const appliedKey = useRef(args.serverKey);
  const key = infinitePageKey({
    sortField: args.sortField,
    sortDir: args.sortDir,
    query: args.query,
    resetKey: args.resetKey
  });
  const [seenRevision, setSeenRevision] = useState(args.revision);
  if (args.revision !== undefined && seenRevision !== args.revision) {
    setSeenRevision(args.revision);
    if (key === args.serverKey) {
      setRows(args.initialRows);
      setCursor(args.initialCursor);
      setError(null);
    }
  }

  useEffect(() => {
    if (dropInFlightPageFetch(request, key, appliedKey.current)) {
      const dropped = request.current;
      const clear = setTimeout(() => {
        if (request.current === dropped) setLoading(false);
      }, 0);
      return () => clearTimeout(clear);
    }
    const id = ++request.current;
    const handle = setTimeout(() => {
      setLoading(true);
      setError(null);
      void loadRef
        .current({
          cursor: null,
          sortField: args.sortField,
          sortDir: args.sortDir,
          query: args.query
        })
        .then((page) => {
          if (request.current !== id) return;
          appliedKey.current = key;
          setRows(page.rows);
          setCursor(page.nextCursor);
        })
        .catch(() => {
          if (request.current !== id) return;
          setError("load");
        })
        .finally(() => {
          if (request.current === id) setLoading(false);
        });
    }, args.query.trim() ? 300 : 0);
    return () => clearTimeout(handle);
  }, [key, args.sortField, args.sortDir, args.query]);

  const loadMore = useCallback(() => {
    if (loading || !cursor) return;
    const id = ++request.current;
    const cursorNow = cursor;
    setLoading(true);
    setError(null);
    void loadRef
      .current({
        cursor: cursorNow,
        sortField: args.sortField,
        sortDir: args.sortDir,
        query: args.query
      })
      .then((page) => {
        if (request.current !== id) return;
        let next = page.nextCursor;
        setRows((prev) => {
          const seen = new Set(prev.map((row) => idOfRef.current(row)));
          const fresh = page.rows.filter((row) => !seen.has(idOfRef.current(row)));
          if (fresh.length === 0) {
            next = null;
            return prev;
          }
          return [...prev, ...fresh];
        });
        setCursor(next);
      })
      .catch(() => {
        if (request.current !== id) return;
        setError("load");
      })
      .finally(() => {
        if (request.current === id) setLoading(false);
      });
  }, [loading, cursor, args.sortField, args.sortDir, args.query]);

  return {
    rows,
    loading,
    error,
    hasMore: cursor !== null,
    loadMore
  };
}

/** `{ ok, data }` envelope from the dashboard JSON routes. */
export async function fetchDashboardData<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: "no-store" });
  const json = (await res.json()) as { ok?: boolean; data?: T };
  if (!res.ok || !json.ok || json.data === undefined) {
    throw new Error("load");
  }
  return json.data;
}
