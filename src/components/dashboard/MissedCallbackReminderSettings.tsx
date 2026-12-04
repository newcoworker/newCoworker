"use client";

import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import {
  MISSED_CALLBACK_DEFAULT_WINDOW_HOURS,
  MISSED_CALLBACK_MAX_WINDOW_HOURS
} from "@/lib/missed-callback/constants";

type Props = {
  businessId: string;
  initialEnabled: boolean;
  initialWindowHours: number;
};

/**
 * Missed-callback reminder setting (Notifications page): one toggle plus
 * the fallback window in hours, saved through its own route because the
 * values live on the businesses row, not the notification_preferences
 * row the Save preferences button writes.
 */
export function MissedCallbackReminderSettings({
  businessId,
  initialEnabled,
  initialWindowHours
}: Props) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [windowHours, setWindowHours] = useState(String(initialWindowHours));
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function save() {
    const parsed = Number.parseInt(windowHours, 10);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > MISSED_CALLBACK_MAX_WINDOW_HOURS) {
      setMessage(`Window must be 1 to ${MISSED_CALLBACK_MAX_WINDOW_HOURS} hours`);
      return;
    }
    setLoading(true);
    setMessage(null);
    try {
      const res = await fetch("/api/business/missed-callback-reminder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId, enabled, windowHours: parsed })
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        setMessage(json.error?.message ?? "Save failed");
        return;
      }
      setMessage("Saved");
      setTimeout(() => setMessage(null), 2500);
    } catch {
      setMessage("Network error");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="space-y-4">
      <label className="flex items-start gap-3 cursor-pointer group">
        <input
          type="checkbox"
          className="mt-1 rounded border-parchment/30 bg-deep-ink text-signal-teal focus:ring-signal-teal"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
          disabled={loading}
        />
        <span>
          <span className="text-sm font-medium text-parchment block">
            Remind me if a lead asked for a callback and nobody called them in time
          </span>
          <span className="text-xs text-parchment/45">
            When the AI promises a callback and no platform call to that lead happens by the
            promised time, page the lead&apos;s owner (or you) on your usual urgent channels.
            Off unless you opt in. The lead is never texted by this reminder.
          </span>
        </span>
      </label>
      <div className="max-w-xs">
        <Input
          label="Fallback window (hours)"
          type="number"
          min={1}
          max={MISSED_CALLBACK_MAX_WINDOW_HOURS}
          value={windowHours}
          onChange={(e) => setWindowHours(e.target.value)}
          disabled={loading || !enabled}
        />
        <p className="text-xs text-parchment/45 mt-1">
          Only used when the promised time could not be parsed; parsed promises use their own
          due time. Default {MISSED_CALLBACK_DEFAULT_WINDOW_HOURS} hours.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" onClick={save} loading={loading}>
          Save reminder setting
        </Button>
        {message && (
          <span
            className={
              message === "Saved" ? "text-sm text-claw-green" : "text-sm text-spark-orange"
            }
          >
            {message}
          </span>
        )}
      </div>
    </div>
  );
}
