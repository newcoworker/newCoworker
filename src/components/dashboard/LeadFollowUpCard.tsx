"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Card } from "@/components/ui/Card";

type Preset = "first_week" | "decay_until_stop";

export function LeadFollowUpCard({
  businessId,
  initialPreset,
  initialSender,
  initialSignupUrl,
  initialOnboardingUrl,
  initialTimezone,
  initialResumeAt,
  initialNoSendAfter
}: {
  businessId: string;
  initialPreset: Preset;
  initialSender: string;
  initialSignupUrl: string;
  initialOnboardingUrl: string;
  initialTimezone: string;
  initialResumeAt: string;
  initialNoSendAfter: string;
}) {
  const t = useTranslations("dashboard.settings");
  const [preset, setPreset] = useState<Preset>(initialPreset);
  const [sender, setSender] = useState(initialSender);
  const [signupUrl, setSignupUrl] = useState(initialSignupUrl);
  const [onboardingUrl, setOnboardingUrl] = useState(initialOnboardingUrl);
  const [timezone, setTimezone] = useState(initialTimezone);
  const [resumeAt, setResumeAt] = useState(initialResumeAt);
  const [noSendAfter, setNoSendAfter] = useState(initialNoSendAfter);
  const [state, setState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [message, setMessage] = useState("");

  async function save() {
    setState("saving");
    setMessage("");
    try {
      const res = await fetch("/api/business/lead-follow-up-cadence", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          businessId,
          preset,
          senderFirstName: sender,
          signupUrl,
          onboardingUrl,
          quietHours: { timezone, resumeAt, noSendAfter }
        })
      });
      const json = (await res.json()) as { ok?: boolean; error?: { message?: string } };
      if (!res.ok || json.ok === false) {
        setState("error");
        setMessage(json.error?.message || t("leadFollowUpError"));
        return;
      }
      setState("saved");
    } catch {
      setState("error");
      setMessage(t("leadFollowUpError"));
    }
  }

  return (
    <Card>
      <h2 className="text-sm font-semibold text-parchment mb-1">{t("leadFollowUpTitle")}</h2>
      <p className="text-xs text-parchment/40 mb-4">{t("leadFollowUpBlurb")}</p>
      <div className="space-y-3">
        <label className="block text-xs text-parchment/70">
          <input
            type="radio"
            name="lead-follow-up-preset"
            className="mr-2"
            checked={preset === "first_week"}
            onChange={() => setPreset("first_week")}
          />
          {t("leadFollowUpFirstWeek")}
        </label>
        <label className="block text-xs text-parchment/70">
          <input
            type="radio"
            name="lead-follow-up-preset"
            className="mr-2"
            checked={preset === "decay_until_stop"}
            onChange={() => setPreset("decay_until_stop")}
          />
          {t("leadFollowUpUntilStop")}
        </label>
        <label className="block text-xs text-parchment/70">
          {t("leadFollowUpSender")}
          <input
            value={sender}
            onChange={(event) => setSender(event.target.value)}
            className="mt-1 w-full rounded-md border border-parchment/20 bg-transparent px-2 py-1 text-sm text-parchment"
          />
        </label>
        <label className="block text-xs text-parchment/70">
          {t("leadFollowUpSignup")}
          <input
            value={signupUrl}
            onChange={(event) => setSignupUrl(event.target.value)}
            className="mt-1 w-full rounded-md border border-parchment/20 bg-transparent px-2 py-1 text-sm text-parchment"
          />
        </label>
        <label className="block text-xs text-parchment/70">
          {t("leadFollowUpOnboarding")}
          <input
            value={onboardingUrl}
            onChange={(event) => setOnboardingUrl(event.target.value)}
            className="mt-1 w-full rounded-md border border-parchment/20 bg-transparent px-2 py-1 text-sm text-parchment"
          />
        </label>
        <label className="block text-xs text-parchment/70">
          {t("leadFollowUpTimezone")}
          <input
            value={timezone}
            onChange={(event) => setTimezone(event.target.value)}
            className="mt-1 w-full rounded-md border border-parchment/20 bg-transparent px-2 py-1 text-sm text-parchment"
          />
        </label>
        <div className="flex gap-3">
          <label className="block text-xs text-parchment/70">
            {t("leadFollowUpResume")}
            <input
              type="time"
              value={resumeAt}
              onChange={(event) => setResumeAt(event.target.value)}
              className="mt-1 w-28 rounded-md border border-parchment/20 bg-transparent px-2 py-1 text-sm text-parchment"
            />
          </label>
          <label className="block text-xs text-parchment/70">
            {t("leadFollowUpStop")}
            <input
              type="time"
              value={noSendAfter}
              onChange={(event) => setNoSendAfter(event.target.value)}
              className="mt-1 w-28 rounded-md border border-parchment/20 bg-transparent px-2 py-1 text-sm text-parchment"
            />
          </label>
        </div>
        <button
          type="button"
          onClick={() => void save()}
          disabled={state === "saving"}
          className="rounded-md bg-parchment/10 px-3 py-1.5 text-sm text-parchment"
        >
          {state === "saving" ? t("leadFollowUpSaving") : t("leadFollowUpSave")}
        </button>
        {state === "saved" && <span className="ml-2 text-xs text-claw-green">{t("leadFollowUpSaved")}</span>}
        {state === "error" && <span className="ml-2 text-xs text-spark-orange">{message}</span>}
      </div>
    </Card>
  );
}
