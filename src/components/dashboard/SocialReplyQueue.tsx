"use client";

import { useState } from "react";

export type SocialReplyQueueItem = {
  id: string;
  platform: "facebook" | "instagram";
  kind: "comment" | "review";
  author_name: string | null;
  body: string;
  draft_text: string;
  classification: string;
  status: "pending_review" | "failed";
  last_error: string | null;
};

export type SocialReplyCopy = {
  title: string;
  hint: string;
  autoTitle: string;
  autoHint: string;
  saveFailed: string;
  empty: string;
  approve: string;
  confirmSend: string;
  dismiss: string;
  commentLabel: string;
  reviewLabel: string;
  facebook: string;
  instagram: string;
  draftLabel: string;
  postFailed: string;
  dismissFailed: string;
  reasonPositive: string;
  reasonQuestion: string;
  reasonComplaint: string;
  reasonNegative: string;
  reasonSensitive: string;
  reasonAmbiguous: string;
  reasonEmpty: string;
};

type Props = {
  businessId: string;
  initialAutoPositive: boolean;
  initialDrafts: SocialReplyQueueItem[];
  copy: SocialReplyCopy;
};

function reasonKey(
  classification: string
):
  | "reasonPositive"
  | "reasonQuestion"
  | "reasonComplaint"
  | "reasonNegative"
  | "reasonSensitive"
  | "reasonAmbiguous"
  | "reasonEmpty" {
  switch (classification) {
    case "positive_simple":
      return "reasonPositive";
    case "question":
      return "reasonQuestion";
    case "complaint":
      return "reasonComplaint";
    case "negative":
      return "reasonNegative";
    case "sensitive":
      return "reasonSensitive";
    case "empty":
      return "reasonEmpty";
    default:
      return "reasonAmbiguous";
  }
}

/**
 * Owner queue for drafted public replies. Default is approve-before-post.
 * The switch allows auto-post only for simple praise; the server still
 * classifies, so this control cannot force a complaint through.
 */
export function SocialReplyQueue({
  businessId,
  initialAutoPositive,
  initialDrafts,
  copy
}: Props) {
  const [autoPositive, setAutoPositive] = useState(initialAutoPositive);
  const [savingSwitch, setSavingSwitch] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState(initialDrafts);
  const [texts, setTexts] = useState<Record<string, string>>(() =>
    Object.fromEntries(initialDrafts.map((draft) => [draft.id, draft.draft_text]))
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);

  async function toggle(next: boolean) {
    setSwitchError(null);
    setAutoPositive(next);
    setSavingSwitch(true); // pragma: allowlist secret
    try {
      const res = await fetch("/api/dashboard/social-replies", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId, autoPositive: next })
      });
      if (!res.ok) {
        setAutoPositive(!next);
        setSwitchError(copy.saveFailed);
      }
    } catch {
      setAutoPositive(!next);
      setSwitchError(copy.saveFailed);
    } finally {
      setSavingSwitch(false);
    }
  }

  function markNeedsConfirm(id: string) {
    setDrafts((current) =>
      current.map((draft) => (draft.id === id ? { ...draft, status: "failed" } : draft))
    );
  }

  async function act(id: string, action: "approve" | "dismiss", confirmUncertain = false) {
    setRowError(null);
    setBusyId(id);
    try {
      const res = await fetch("/api/dashboard/social-replies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          businessId,
          action,
          id,
          ...(action === "approve"
            ? { text: texts[id] ?? "", ...(confirmUncertain ? { confirmUncertain } : {}) }
            : {})
        })
      });
      if (!res.ok) {
        if (action === "approve") markNeedsConfirm(id);
        setRowError(action === "approve" ? copy.postFailed : copy.dismissFailed);
        return;
      }
      setDrafts((current) => current.filter((draft) => draft.id !== id));
    } catch {
      if (action === "approve") markNeedsConfirm(id);
      setRowError(action === "approve" ? copy.postFailed : copy.dismissFailed);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section id="social-replies" className="rounded-lg border border-parchment/10 bg-parchment/[0.02] p-4 space-y-4">
      <div>
        <h2 className="text-sm font-semibold text-parchment">{copy.title}</h2>
        <p className="text-[11px] text-parchment/40 mt-0.5">{copy.hint}</p>
      </div>
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-xs font-semibold text-parchment">{copy.autoTitle}</p>
          <p className="text-[11px] text-parchment/40 mt-0.5">{copy.autoHint}</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={autoPositive}
          aria-label={copy.autoTitle}
          disabled={savingSwitch}
          onClick={() => toggle(!autoPositive)}
          className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
            autoPositive ? "bg-claw-green" : "bg-parchment/20"
          }`}
        >
          <span
            className={`inline-block h-4 w-4 transform rounded-full bg-deep-ink transition-transform ${
              autoPositive ? "translate-x-6" : "translate-x-1"
            }`}
          />
        </button>
      </div>
      {switchError ? <p className="text-[11px] text-red-300">{switchError}</p> : null}
      {drafts.length === 0 ? (
        <p className="text-sm text-parchment/60">{copy.empty}</p>
      ) : (
        <ul className="space-y-4">
          {drafts.map((draft) => {
            const platform = draft.platform === "instagram" ? copy.instagram : copy.facebook;
            const kind = draft.kind === "review" ? copy.reviewLabel : copy.commentLabel;
            const uncertain = draft.status === "failed";
            return (
              <li key={draft.id} className="space-y-2 border-t border-parchment/10 pt-3">
                <p className="text-[11px] text-parchment/50">
                  {platform} {kind}
                  {draft.author_name ? ` · ${draft.author_name}` : ""}
                  {" · "}
                  {copy[reasonKey(draft.classification)]}
                </p>
                <p className="text-sm text-parchment">{draft.body || copy.reasonEmpty}</p>
                <label className="block text-[11px] text-parchment/50" htmlFor={`social-reply-${draft.id}`}>
                  {copy.draftLabel}
                  <textarea
                    id={`social-reply-${draft.id}`}
                    value={texts[draft.id] ?? draft.draft_text}
                    onChange={(event) =>
                      setTexts((current) => ({ ...current, [draft.id]: event.target.value }))
                    }
                    rows={3}
                    className="mt-1 w-full rounded-md border border-parchment/15 bg-transparent px-2 py-1 text-sm text-parchment"
                  />
                </label>
                {draft.last_error ? <p className="text-[11px] text-red-300">{draft.last_error}</p> : null}
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={busyId === draft.id}
                    onClick={() => act(draft.id, "approve", uncertain)}
                    className="rounded-md bg-claw-green px-3 py-1 text-xs font-semibold text-deep-ink disabled:opacity-50"
                  >
                    {uncertain ? copy.confirmSend : copy.approve}
                  </button>
                  <button
                    type="button"
                    disabled={busyId === draft.id}
                    onClick={() => act(draft.id, "dismiss")}
                    className="rounded-md border border-parchment/20 px-3 py-1 text-xs text-parchment disabled:opacity-50"
                  >
                    {copy.dismiss}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {rowError ? (
        <p role="alert" className="text-[11px] text-red-300">
          {rowError}
        </p>
      ) : null}
    </section>
  );
}
