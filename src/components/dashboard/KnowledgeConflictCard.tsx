"use client";

/**
 * One open knowledge conflict, as a question the owner can answer.
 *
 * The card shows the disagreeing values as choices (each with where it was
 * found), plus a free-text box for a value that matches none of them.
 * Confirming posts to /api/dashboard/knowledge-conflicts, which rewrites
 * every conflicting location to the confirmed value and returns the edit
 * summary. "Both are right" dismisses the conflict and rewrites nothing.
 * Undo puts a confirmation back, or re-opens a dismissal.
 *
 * `conflict.question` is the owner-facing heading. The dashboard is
 * owner-only, so that heading may name the real values. Alerts and
 * emails keep the masked question and never use this heading.
 */

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Card } from "@/components/ui/Card";
import type { ConflictValue } from "@/lib/knowledge-contradictions/detect";
import type { ConflictEditRecord } from "@/lib/knowledge-contradictions/store";

export type KnowledgeConflictView = {
  id: string;
  factKey: string;
  factLabel: string;
  kind: string;
  question: string;
  values: ConflictValue[];
  detectedAt: string;
};

type DoneState = {
  message: string;
  edits: ConflictEditRecord[];
};

export function KnowledgeConflictCard({
  conflict,
  open,
  onOpenChange,
  startClosed = false
}: {
  conflict: KnowledgeConflictView;
  /** Controlled open state. Omitted cards stay open so a lone card still shows its choices. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Uncontrolled and collapsed, so a deep link can open the element itself. */
  startClosed?: boolean;
}) {
  const [localOpen, setLocalOpen] = useState(!startClosed);
  const controlled = open !== undefined && !startClosed;
  const isOpen = controlled ? open : localOpen;
  const t = useTranslations("dashboard.home.knowledgeConflict");
  const [selected, setSelected] = useState<string | null>(null);
  const [customValue, setCustomValue] = useState("");
  const [busy, setBusy] = useState<null | "confirm" | "dismiss" | "undo">(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<DoneState | null>(null);

  const chosenValue = selected ?? (customValue.trim() === "" ? null : customValue.trim());

  async function post(body: Record<string, unknown>): Promise<{ ok: boolean; message?: string; edits?: ConflictEditRecord[] }> {
    const res = await fetch("/api/dashboard/knowledge-conflicts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const json = (await res.json()) as {
      ok: boolean;
      data?: { message?: string; edits?: ConflictEditRecord[] };
      error?: { message?: string };
    };
    if (!res.ok || !json.ok) {
      return { ok: false, message: json.error?.message ?? "Something went wrong." };
    }
    return { ok: true, message: json.data?.message, edits: json.data?.edits };
  }

  async function confirm(): Promise<void> {
    if (!chosenValue || busy) return;
    setBusy("confirm");
    setError(null);
    try {
      // Round 32 (lupe 4738057818): a fetch rejection or a res.json()
      // throw used to escape here, so setBusy(false) never ran, no
      // error was shown, and the Confirm button stayed disabled until
      // the page was reloaded. The finally always releases the button,
      // and the catch surfaces the error.
      const result = await post({ conflictId: conflict.id, confirmedValue: chosenValue });
      if (!result.ok) {
        setError(result.message ?? "Something went wrong.");
        return;
      }
      setDone({ message: result.message ?? "", edits: result.edits ?? [] });
    } catch (error) {
      setError(error instanceof Error ? error.message : "Something went wrong.");
    } finally {
      setBusy(null);
    }
  }

  async function dismiss(): Promise<void> {
    if (busy) return;
    setBusy("dismiss");
    setError(null);
    try {
      const result = await post({ conflictId: conflict.id, dismiss: true }); // pragma: allowlist secret
      if (!result.ok) {
        setError(result.message ?? "Something went wrong.");
        return;
      }
      setDone({ message: result.message ?? "", edits: result.edits ?? [] });
    } catch (error) {
      setError(error instanceof Error ? error.message : "Something went wrong.");
    } finally {
      setBusy(null);
    }
  }

  async function undo(): Promise<void> {
    if (busy) return;
    setBusy("undo");
    setError(null);
    try {
      // Round 32 (lupe 4738057818): same stuck-busy failure on the
      // undo path; the finally always releases the button.
      const result = await post({ conflictId: conflict.id, revert: true });
      if (!result.ok) {
        setError(result.message ?? "Something went wrong.");
        return;
      }
      // A successful undo re-opens the conflict, so the card goes back to
      // the question: the owner can answer it again instead of staring at
      // an Undo button for a resolution that no longer exists.
      setDone(null);
      setSelected(null);
      setCustomValue("");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Something went wrong.");
    } finally {
      setBusy(null);
    }
  }

  if (done) {
    return (
      <Card>
        <p className="text-sm font-semibold text-parchment">{done.message}</p>
        {done.edits.length > 0 && (
          <ul className="mt-2 space-y-1">
            {done.edits.map((edit, index) => (
              <li key={`${edit.location}-${index}`} className="text-xs text-parchment/60">
                {edit.location}: {edit.status}
                {edit.reason ? ` (${edit.reason})` : ""}
              </li>
            ))}
          </ul>
        )}
        <button
          type="button"
          onClick={undo}
          disabled={busy !== null}
          className="mt-3 rounded-lg border border-parchment/20 px-3 py-1.5 text-xs font-semibold text-parchment hover:bg-parchment/10 disabled:opacity-50"
        >
          {busy === "undo" ? t("undoing") : t("undo")}
        </button>
        {error && <p className="mt-2 text-xs text-red-400">{error}</p>}
      </Card>
    );
  }

  return (
    <Card>
      <details
        id={`knowledge-conflict-${conflict.id}`}
        {...(startClosed ? {} : { open: isOpen })}
        onToggle={(event) => {
          const next = event.currentTarget.open;
          if (onOpenChange) onOpenChange(next);
          else setLocalOpen(next);
        }}
      >
      <summary className="cursor-pointer text-sm font-semibold text-parchment">{conflict.question}</summary>
      <div className="mt-3 flex flex-wrap gap-2">
        {conflict.values.map((value) => (
          <button
            key={value.displayValue}
            type="button"
            onClick={() => setSelected(value.displayValue)}
            className={`rounded-lg border px-3 py-2 text-sm font-semibold transition-colors ${
              selected === value.displayValue
                ? "border-claw-green bg-claw-green/20 text-parchment"
                : "border-parchment/20 text-parchment hover:bg-parchment/10"
            }`}
          >
            {value.displayValue}
          </button>
        ))}
      </div>
      {conflict.values.map((value) => (
        <div key={value.displayValue} className="mt-2 text-xs text-parchment/60">
          <span className="font-semibold text-parchment/80">{value.displayValue}</span>
          {value.displayValues.length > 1 && (
            <span>
              {" "}
              {t("alsoSeenAs", {
                values: value.displayValues.filter((v) => v !== value.displayValue).join(", ")
              })}
            </span>
          )}
          <span>
            {" "}
            {t("foundIn", {
              places: value.locations.map((loc) => loc.location).join("; ")
            })}
          </span>
        </div>
      ))}
      <label className="mt-3 block text-xs font-semibold text-parchment/80">
        {t("otherValue")}
        <input
          type="text"
          value={customValue}
          onChange={(event) => {
            setCustomValue(event.target.value);
            setSelected(null);
          }}
          maxLength={200}
          className="mt-1 w-full rounded-lg border border-parchment/20 bg-transparent px-3 py-2 text-sm text-parchment"
        />
      </label>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={confirm}
          disabled={!chosenValue || busy !== null}
          className="rounded-lg bg-claw-green px-4 py-2 text-sm font-semibold text-deep-ink transition-colors hover:bg-claw-green/90 disabled:opacity-50"
        >
          {busy === "confirm" ? t("confirming") : t("confirm")}
        </button>
        <button
          type="button"
          onClick={dismiss}
          disabled={busy !== null}
          className="rounded-lg border border-parchment/20 px-4 py-2 text-sm font-semibold text-parchment transition-colors hover:bg-parchment/10 disabled:opacity-50"
        >
          {busy === "dismiss" ? t("dismissing") : t("bothRight")}
        </button>
      </div>
      {error && <p className="mt-2 text-xs text-red-400">{error}</p>}
      </details>
    </Card>
  );
}

/**
 * The dashboard block the contradiction digest links to. A visit with
 * ?knowledgeConflicts=1 or #knowledge-conflicts scrolls here and opens
 * every card. Otherwise the questions stay collapsed until tapped.
 */
function contradictionLinkOpen(): boolean {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  return params.get("knowledgeConflicts") === "1" || window.location.hash === "#knowledge-conflicts";
}

export function KnowledgeConflictList({ conflicts }: { conflicts: KnowledgeConflictView[] }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = ref.current;
    if (!root || !contradictionLinkOpen()) return;
    root.querySelectorAll("details").forEach((node) => {
      node.open = true; // pragma: allowlist secret
    });
    root.scrollIntoView({ block: "start" });
  }, []);
  return (
    <div id="knowledge-conflicts" ref={ref} className="space-y-3">
      {conflicts.map((conflict) => (
        <KnowledgeConflictCard key={conflict.id} conflict={conflict} startClosed />
      ))}
    </div>
  );
}
