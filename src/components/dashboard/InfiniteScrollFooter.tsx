"use client";

import { useTranslations } from "next-intl";
import type { RefObject } from "react";
import { ListScrollSentinel } from "@/components/dashboard/ListScrollSentinel";

/**
 * Dashboard wrapper around {@link ListScrollSentinel}. The dashboard client
 * catalog already includes `dashboard.pages`.
 */
export function InfiniteScrollFooter({
  hasMore,
  loading,
  error,
  onLoadMore,
  placement = "end",
  rootRef
}: {
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  onLoadMore: () => void;
  placement?: "end" | "start";
  rootRef?: RefObject<HTMLElement | null>;
}) {
  const t = useTranslations("dashboard.pages");
  return (
    <ListScrollSentinel
      hasMore={hasMore}
      loading={loading}
      error={error}
      onLoadMore={onLoadMore}
      placement={placement}
      rootRef={rootRef}
      loadingLabel={t("listLoadingMore")}
      failedLabel={t("listLoadFailed")}
      endLabel={placement === "start" ? t("smsThreadBeginning") : t("listEnd")}
    />
  );
}
