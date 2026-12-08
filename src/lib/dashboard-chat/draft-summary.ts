/**
 * Deterministic, model-free summary of a flow draft: the trigger, each
 * step in order, and the send times in the timezone the definition itself
 * carries. Generated from the draft definition, never from the model.
 *
 * BA Fitness, Nov 21 2026: the model summary of a draft came back empty
 * and the fallback was a bare "Done, I've prepared a draft for you" line
 * that said nothing about what the draft does or when it sends, so the
 * owner had to ask again, and that re-ask ran out of budget. The
 * definition already holds the trigger, the steps, and the send times, so
 * the reply states them directly instead of spending another model call.
 */

import type { AiFlowDefinition, FlowStep, StepCondition } from "@/lib/ai-flows/schema";

/** A 24h "HH:MM" wall time as 12-hour ("9:00 AM"). */
function formatHhmm(hhmm: string): string {
  const [h, m] = hhmm.split(":").map(Number);
  const hour = h % 12 === 0 ? 12 : h % 12;
  const ampm = h < 12 ? "AM" : "PM";
  return `${hour}:${String(m).padStart(2, "0")} ${ampm}`;
}

/** A 24h "HH:MM" wall time as minutes after midnight, or null when it is not one. */
function parseHhmm(hhmm: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * The valid entries of a callWindow `windows` list, mirroring the runtime
 * rule in supabase/functions/_shared/ai_flows/quiet_hours.ts: an entry
 * needs a parseable start/end that differ, and a day list that is absent,
 * empty (every day), or has at least one valid day (0-6). Anything else is
 * skipped; a list with no valid entry falls back to the legacy pair, like
 * a malformed single window fails open in the runtime.
 */
function validCallWindowEntries(
  windows: unknown
): { start: string; end: string; days: number[] | null }[] {
  if (!Array.isArray(windows)) return [];
  const entries: { start: string; end: string; days: number[] | null }[] = [];
  for (const raw of windows) {
    if (typeof raw !== "object" || raw === null) continue;
    const { start, end, daysOfWeek } = raw as {
      start?: unknown;
      end?: unknown;
      daysOfWeek?: unknown;
    };
    if (typeof start !== "string" || typeof end !== "string") continue;
    // A day list that is present but not an array is malformed: skip the entry.
    if (daysOfWeek !== undefined && !Array.isArray(daysOfWeek)) continue;
    const s = parseHhmm(start);
    const e = parseHhmm(end);
    if (s === null || e === null || s === e) continue;
    const days =
      Array.isArray(daysOfWeek) && daysOfWeek.length > 0
        ? daysOfWeek.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
        : null;
    if (days !== null && days.length === 0) continue;
    entries.push({ start, end, days });
  }
  return entries;
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function renderDayList(daysOfWeek: number[]): string {
  return daysOfWeek.map((day) => DAY_NAMES[day] ?? String(day)).join(", ");
}

/** Plain label for a template var the owner never sees raw. */
function plainLabelForVar(name: string): string {
  if (name === "lead_first_name") return "the lead";
  if (name === "lead_phone") return "the lead's phone";
  const stripped = name.replace(/^(vars|trigger)\./, "");
  return stripped
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .join(" ");
}

/** Replace {{var}} placeholders with plain labels so the owner never sees raw template syntax. */
function withoutPlaceholders(text: string): string {
  return text.replace(/\{\{([^{}]+)\}\}/g, (_match, name: string) => plainLabelForVar(name.trim()));
}

/** Shorten a step body to one line for the summary. */
function snippet(text: string, max = 80): string {
  const oneLine = withoutPlaceholders(text).replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}...` : oneLine;
}

/**
 * Daily / interval wording shared by the schedule channel and the
 * outbound voice arm (an outbound voice trigger carries the same
 * auto-dial schedule shape: daily time + timezone with optional
 * daysOfWeek, or everyMinutes). Interval first, then the daily time
 * with its zone and days.
 */
function describeSchedule(trigger: {
  everyMinutes?: number;
  time?: string;
  timezone?: string;
  daysOfWeek?: number[];
}): string {
  if (trigger.everyMinutes !== undefined) {
    return `Every ${trigger.everyMinutes} minutes.`;
  }
  const time = trigger.time ? formatHhmm(trigger.time) : "";
  const zone = trigger.timezone ?? "";
  const days = trigger.daysOfWeek?.map((d) => DAY_NAMES[d]).join(", ");
  return `Daily at ${time}${zone ? ` ${zone}` : ""}${days ? ` (${days})` : ""}.`;
}

/** A trigger condition list as one parenthetical qualifier, or null. */
type TriggerConditionLike = {
  type: string;
  value?: string;
  ref?: unknown;
};

function describeConditions(conditions: TriggerConditionLike[] | undefined): string | null {
  if (!conditions || conditions.length === 0) return null;
  const parts = conditions.map((condition) => {
    if (condition.type === "contains") return `contains "${condition.value ?? ""}"`;
    if (condition.type === "regex") return `matches "${condition.value ?? ""}"`;
    if (condition.type === "has_url") return "includes a link";
    if (condition.type === "from_matches") {
      if (condition.value) return `is from "${condition.value}"`;
      if (condition.ref) return "is from the saved contact";
      return "is from a contact";
    }
    return condition.type;
  });
  return `only when it ${parts.join(" and ")}`;
}

/** The condition clause of a step `when` guard, without "only when". */
function describeWhenClause(when: StepCondition): string {
  const subject = plainLabelForVar(when.var);
  if (when.equals !== undefined) return `${subject} equals "${when.equals}"`;
  if (when.contains !== undefined) return `${subject} contains "${when.contains}"`;
  if (when.notEquals !== undefined) return `${subject} is not "${when.notEquals}"`;
  if (when.blank) return `${subject} is blank`;
  return subject;
}

/** A step `when` guard as a parenthetical suffix, or "". */
function describeWhenSuffix(when: StepCondition | undefined): string {
  if (!when) return "";
  return ` (only when ${describeWhenClause(when)})`;
}

/** A saved contact ref as its label, or "the saved contact". */
function describeContactRef(ref: { label?: string } | undefined): string {
  if (ref?.label && ref.label.trim() !== "") return ref.label.trim();
  return "the saved contact";
}

function describeTrigger(trigger: AiFlowDefinition["trigger"]): string {
  switch (trigger.channel) {
    case "manual":
      return "Manual only (Run now button).";
    case "schedule": {
      return describeSchedule(trigger);
    }
    case "sms": {
      const qualifiers: string[] = [];
      const conditions = describeConditions(trigger.conditions);
      if (conditions) qualifiers.push(conditions);
      if (trigger.correlationWindowMinutes !== undefined && trigger.conditions?.length) {
        qualifiers.push(
          `conditions checked against the last ${trigger.correlationWindowMinutes} minutes of texts`
        );
      }
      const suffix = qualifiers.length ? ` (${qualifiers.join("; ")})` : "";
      return `When a text message arrives${suffix}.`;
    }
    case "email": {
      const conditions = describeConditions(trigger.conditions);
      return `When an email arrives${conditions ? ` (${conditions})` : ""}.`;
    }
    case "tenant_email": {
      const conditions = describeConditions(trigger.conditions);
      return `When an email arrives in the AI mailbox${conditions ? ` (${conditions})` : ""}.`;
    }
    case "webhook": {
      const conditions = describeConditions(trigger.conditions);
      return `When a webhook POST arrives${conditions ? ` (${conditions})` : ""}.`;
    }
    case "calendar": {
      const conditions = describeConditions(trigger.conditions);
      const suffix = conditions ? ` (${conditions})` : "";
      const calendarPhrase =
        trigger.calendar === "primary"
          ? "on the primary calendar"
          : trigger.calendar === "shared"
            ? "on the shared calendar"
            : "";
      const perGuestPart = trigger.perGuest ? ", once per guest" : "";
      switch (trigger.on) {
        case "event_created":
          return `When a calendar event is created${calendarPhrase ? ` ${calendarPhrase}` : ""}${perGuestPart}${suffix}.`;
        case "event_start":
          return `When a calendar event starts, ${trigger.leadMinutes} minutes before${calendarPhrase ? `, ${calendarPhrase}` : ""}${perGuestPart}${suffix}.`;
        case "event_end":
          if (trigger.followMinutes) {
            return `When a calendar event ends, ${trigger.followMinutes} minutes after${calendarPhrase ? `, ${calendarPhrase}` : ""}${perGuestPart}${suffix}.`;
          }
          return `When a calendar event ends${calendarPhrase ? ` ${calendarPhrase}` : ""}${perGuestPart}${suffix}.`;
        case "event_canceled":
          return `When a calendar event is canceled${calendarPhrase ? ` ${calendarPhrase}` : ""}${perGuestPart}${suffix}.`;
        default:
          return `When a calendar event matches${calendarPhrase ? ` ${calendarPhrase}` : ""}${perGuestPart}${suffix}.`;
      }
    }
    case "voice": {
      if (trigger.direction === "outbound") {
        if (
          trigger.everyMinutes !== undefined ||
          (trigger.time !== undefined && trigger.timezone !== undefined)
        ) {
          return describeSchedule(trigger);
        }
        return "When an outbound call is placed.";
      }
      if (trigger.fromE164) return `When a call comes in from ${trigger.fromE164}.`;
      if (trigger.fromRef) return "When a call comes in from the saved contact.";
      return "When a call comes in.";
    }
    case "contact_created": {
      const conditions = describeConditions(trigger.conditions);
      return `When a new contact is added${conditions ? ` (${conditions})` : ""}.`;
    }
    case "tag_changed": {
      const conditions = describeConditions(trigger.conditions);
      const suffix = conditions ? ` (${conditions})` : "";
      if (trigger.change === "removed") {
        if (trigger.tag) return `When the "${trigger.tag}" tag is removed from a contact${suffix}.`;
        return `When a tag is removed from a contact${suffix}.`;
      }
      if (trigger.tag) return `When a contact is tagged "${trigger.tag}"${suffix}.`;
      return `When a contact is tagged${suffix}.`;
    }
    case "owner_assigned": {
      const conditions = describeConditions(trigger.conditions);
      return `When an owner is assigned${conditions ? ` (${conditions})` : ""}.`;
    }
    case "birthday": {
      const conditions = describeConditions(trigger.conditions);
      const suffix = conditions ? ` (${conditions})` : "";
      const time = formatHhmm(trigger.time ?? "09:00");
      const zone = trigger.timezone ? ` ${trigger.timezone}` : "";
      return `On a contact birthday, at ${time}${zone}${suffix}.`;
    }
    case "inbound_call_completed": {
      const qualifiers: string[] = [];
      const conditions = describeConditions(trigger.conditions);
      if (conditions) qualifiers.push(conditions);
      if (trigger.reenrollAfterDays !== undefined) {
        qualifiers.push(`same contact can trigger again after ${trigger.reenrollAfterDays} days`);
      }
      const suffix = qualifiers.length ? ` (${qualifiers.join("; ")})` : "";
      return `When an inbound call ends${suffix}.`;
    }
    default:
      return `When a ${String((trigger as { channel: string }).channel)} event arrives.`;
  }
}

/**
 * Plain recipient label for a send_sms / send_whatsapp step. "the lead"
 * stays only for the true default (no recipient source set). send_whatsapp
 * has no group-MMS reply path, so groupThread is send_sms only.
 */
function describeRecipient(
  step: Extract<FlowStep, { type: "send_sms" | "send_whatsapp" }>,
  groupThread: boolean
): string {
  if (step.to !== undefined) return withoutPlaceholders(step.to);
  if (step.toAgentName !== undefined) return withoutPlaceholders(step.toAgentName);
  if (step.toAgentNameVar !== undefined) {
    return withoutPlaceholders(`the teammate named in {{${step.toAgentNameVar}}}`);
  }
  if (step.toRef !== undefined) return "the saved contact";
  if (groupThread) return "the group thread";
  return "the lead";
}

function describeStep(step: FlowStep, depth = 0): string {
  const indent = "  ".repeat(depth);
  const guard = describeWhenSuffix(step.when);
  switch (step.type) {
    case "extract_url":
    case "browse_extract":
    case "extract_text":
    case "email_extract":
    case "doc_extract":
    case "email_organize":
    case "http_call":
    case "math":
    case "browse_action":
    case "recall_url":
    case "upsert_customer":
    case "generate_image":
    case "run_agent":
    case "classify":
    case "update_contact":
      return `${indent}Do ${step.type}.${guard}`;
    case "send_sms": {
      return `${indent}Send a text to ${describeRecipient(step, step.replyToGroup === true)}: "${snippet(step.body)}"${guard}`;
    }
    case "send_whatsapp": {
      return `${indent}Send a WhatsApp message to ${describeRecipient(step, false)}: "${snippet(step.body)}"${guard}`;
    }
    case "reply_to_comment": {
      const mode = step.replyMode === "public" ? "publicly" : "privately";
      const commentPart =
        step.commentId && step.commentId !== "{{trigger.comment_id}}"
          ? ` (on ${withoutPlaceholders(step.commentId)})`
          : "";
      return `${indent}Reply to the Instagram comment (${mode}): "${snippet(step.body)}"${commentPart}${guard}`;
    }
    case "send_email": {
      const parts: string[] = [];
      if (step.cc?.length || step.bcc?.length) {
        const ccBcc = [
          step.cc?.length
            ? `cc: ${step.cc.map((address) => withoutPlaceholders(address)).join(", ")}`
            : null,
          step.bcc?.length
            ? `bcc: ${step.bcc.map((address) => withoutPlaceholders(address)).join(", ")}`
            : null
        ]
          .filter(Boolean)
          .join(", ");
        parts.push(`(${ccBcc})`);
      }
      if (step.replyToEmailLogId) {
        parts.push(
          `(as a reply in the same thread${step.replyAll === false ? ", reply-all off" : ""})`
        );
      }
      return `${indent}Send an email to ${withoutPlaceholders(step.to)}: "${snippet(step.subject)}"${
        parts.length ? ` ${parts.join(" ")}` : ""
      }${guard}`;
    }
    case "share_document": {
      const via = step.via === "email" ? "email" : "SMS";
      const messagePart = step.messageTemplate ? `: "${snippet(step.messageTemplate)}"` : "";
      return `${indent}Share "${step.documentTitle ?? "the document"}" with ${withoutPlaceholders(step.to)} via ${via}${messagePart}${guard}`;
    }
    case "approval_gate": {
      const parts: string[] = [];
      if (step.guardsNextSteps !== undefined && step.guardsNextSteps > 1) {
        parts.push(`(covers the next ${step.guardsNextSteps} steps)`);
      }
      if (step.cooldown?.minutes !== undefined) {
        parts.push(`(at most once every ${step.cooldown.minutes} minutes)`);
      }
      return `${indent}Wait for approval: "${snippet(step.prompt)}"${
        parts.length ? ` ${parts.join(" ")}` : ""
      }${guard}`;
    }
    case "notify_owner": {
      const cooldownPart =
        step.cooldown?.minutes !== undefined
          ? ` (at most once every ${step.cooldown.minutes} minutes)`
          : "";
      return `${indent}Notify the owner: "${snippet(step.message)}"${cooldownPart}${guard}`;
    }
    case "notify_lead_owner": {
      const parts: string[] = [];
      if (step.unownedFallback === "team") {
        parts.push("(or the whole team when the lead has no owner)");
      }
      if (step.teamTagTemplate) {
        parts.push(`(only teammates tagged ${withoutPlaceholders(step.teamTagTemplate)})`);
      }
      return `${indent}Notify the lead owner: "${snippet(step.message)}"${
        parts.length ? ` ${parts.join(" ")}` : ""
      }${guard}`;
    }
    case "sleep": {
      const zonePart = step.timezone ? ` ${step.timezone}` : "";
      if (step.untilTime !== undefined) {
        return `${indent}Wait until ${formatHhmm(step.untilTime)}${zonePart}.${guard}`;
      }
      if (step.untilDateTemplate !== undefined) {
        return `${indent}Wait until ${withoutPlaceholders(step.untilDateTemplate)}${zonePart}.${guard}`;
      }
      if (step.relativeToTemplate !== undefined) {
        const offsetPart =
          step.offsetMinutes !== undefined && step.offsetMinutes !== 0
            ? `, ${Math.abs(step.offsetMinutes)} minutes ${step.offsetMinutes < 0 ? "before" : "after"}`
            : "";
        return `${indent}Wait until ${withoutPlaceholders(step.relativeToTemplate)}${offsetPart}${zonePart}.${guard}`;
      }
      if (step.minutes !== undefined) {
        return `${indent}Wait ${step.minutes} minutes.${guard}`;
      }
      return `${indent}Wait.${guard}`;
    }
    case "check_calendar": {
      const identity = step.nameTemplate ?? step.emailTemplate ?? step.phoneTemplate;
      const identityPart = identity ? ` for ${withoutPlaceholders(identity)}` : "";
      const daysPart = step.days !== undefined ? ` (next ${step.days} days)` : "";
      return `${indent}Check the calendar for an existing booking${identityPart}${daysPart}.${guard}`;
    }
    case "wait_for_reply": {
      const timeoutPart = step.timeoutMinutesTemplate
        ? ` (timeout set by ${withoutPlaceholders(step.timeoutMinutesTemplate)})`
        : "";
      return `${indent}Wait up to ${step.timeoutMinutes ?? 1440} minutes for a reply${timeoutPart}.${guard}`;
    }
    case "follow_up_cadence":
      return `${indent}Run the follow-up cadence${step.source === "inline" ? " (inline schedule)" : " (business schedule)"}.${guard}`;
    case "place_ai_call": {
      const parts: string[] = [];
      if (step.notifyOwner) parts.push("(summary to the owner)");
      if (step.notifyE164) parts.push(`(summary to ${step.notifyE164})`);
      if (step.notifyRef) parts.push(`(summary to ${describeContactRef(step.notifyRef)})`);
      if (step.notifyFirstReachTarget) parts.push("(summary to the first teammate reached)");
      if (step.copySummaryToAssignedAgent) parts.push("(copy to the assigned agent)");
      if (step.alsoNotifyRef) parts.push(`(copy to ${describeContactRef(step.alsoNotifyRef)})`);
      if (step.transfer) {
        parts.push(
          `(transfer to ${step.transfer.toE164 ?? describeContactRef(step.transfer.toRef)})`
        );
        if (step.transfer.preSmsTemplate) {
          parts.push(`(pre-alert: "${snippet(step.transfer.preSmsTemplate)}")`);
        }
      }
      if (step.reachTeammate) {
        const reach = step.reachTeammate;
        const refs = reach.refs.map((ref) => describeContactRef(ref)).join(", then ");
        const reachParts = [`reach ${refs}`];
        if (reach.ringSeconds !== undefined) reachParts.push(`${reach.ringSeconds}s each`);
        if (reach.rotateFirst !== undefined) reachParts.push(`rotating the first ${reach.rotateFirst}`);
        if (reach.reachAssignedAgentFirst) reachParts.push("assigned agent first");
        parts.push(`(${reachParts.join(", ")})`);
        // The pre-alert is the SMS each teammate gets as their phone
        // starts ringing: without it the summary reads as if the reach
        // ladder texts nobody.
        if (reach.preSmsTemplate) {
          parts.push(
            `(each teammate is texted as their phone rings: "${snippet(reach.preSmsTemplate)}")`
          );
        }
      }
      if (step.waitMinutes !== undefined) {
        parts.push(`(waits up to ${step.waitMinutes} minutes for the outcome)`);
      }
      return `${indent}Call ${withoutPlaceholders(`{{${step.toVar}}}`)} (AI call)${
        parts.length ? ` ${parts.join(" ")}` : ""
      }.${guard}`;
    }
    case "arm_voice_transfer":
      return `${indent}Arm a live-transfer window to ${
        step.toE164 ?? describeContactRef(step.toRef)
      } for ${step.windowMinutes ?? 20} minutes.${guard}`;
    case "voice_brief": {
      const withinPart =
        step.withinMinutes !== undefined
          ? ` (only calls started within ${step.withinMinutes} minutes)`
          : "";
      return `${indent}Brief the AI on the live call from ${step.fromE164}: "${snippet(step.noteTemplate)}"${withinPart}${guard}`;
    }
    case "wait_for_call": {
      const withinPart =
        step.withinMinutes !== undefined
          ? ` (only calls started within ${step.withinMinutes} minutes)`
          : "";
      const startPart =
        step.awaitStartMinutes !== undefined && step.awaitStartMinutes > 0
          ? ` (wait up to ${step.awaitStartMinutes} minutes for the call to start)`
          : "";
      return `${indent}Wait for the live call from ${step.fromE164} to end (up to ${step.timeoutMinutes ?? 60} minutes)${withinPart}${startPart}.${guard}`;
    }
    case "goal": {
      const events = step.events.map((event) => {
        switch (event.kind) {
          case "replied":
            return "the lead replies";
          case "appointment_booked":
            return "an appointment is booked";
          case "tag_added":
            return `the "${event.tag}" tag is added`;
          case "claimed":
            return "a teammate claims the lead";
          default:
            return event.kind;
        }
      });
      return `${indent}Goal "${step.label}": skip ahead when ${events.join(" or ")}.${guard}`;
    }
    case "route_to_team": {
      const recipient = (() => {
        if (step.agentName) return step.agentName;
        if (step.agentRef) return describeContactRef(step.agentRef);
        if (step.agentNameVar) return `the teammate named in ${plainLabelForVar(step.agentNameVar)}`;
        if (step.agentNames?.length) return step.agentNames.join(", ");
        if (step.broadcastAll) return "the whole team";
        if (step.teamTagTemplate)
          return `teammates tagged ${withoutPlaceholders(step.teamTagTemplate)}`;
        return "the team (rotation)";
      })();
      const parts: string[] = [];
      if (step.responseMinutes !== undefined) {
        parts.push(`(${step.responseMinutes} minutes to reply)`);
      }
      if (step.offerWindow) {
        const window = step.offerWindow;
        const gracePart =
          window.graceMinutes !== undefined
            ? `, claim deadline ${window.graceMinutes} minutes after`
            : "";
        parts.push(
          `(quiet hours ${formatHhmm(window.quietStart)}-${formatHhmm(window.quietEnd)}${
            window.timezone ? ` ${window.timezone}` : ""
          }${gracePart})`
        );
      }
      if (step.unclaimedReminders) {
        parts.push(
          `(remind ${step.unclaimedReminders.rounds} more times, every ${step.unclaimedReminders.intervalMinutes} minutes)`
        );
      }
      if (step.ownerDirectWhen) {
        parts.push(`(kept for the owner when ${describeWhenClause(step.ownerDirectWhen)})`);
      }
      if (step.claimedNotifyEmail) {
        parts.push(`(claim email to ${step.claimedNotifyEmail})`);
      }
      return `${indent}Offer the lead to ${recipient}${
        parts.length ? ` ${parts.join(" ")}` : ""
      }: "${snippet(step.offerTemplate)}"${guard}`;
    }
    case "warm_call": {
      const offerPart = step.offerTemplate ? `: "${snippet(step.offerTemplate)}"` : "";
      const replyPart =
        step.responseMinutes !== undefined ? ` (${step.responseMinutes} minutes to reply)` : "";
      return `${indent}Offer the owner a warm call to ${withoutPlaceholders(`{{${step.phoneVar}}}`)}${offerPart}${replyPart}${guard}`;
    }
    case "ring_handoff": {
      const target =
        step.toE164 ?? (step.toRef ? describeContactRef(step.toRef) : "the transfer target");
      const ringPart = step.ringSeconds !== undefined ? ` for ${step.ringSeconds} seconds` : "";
      return `${indent}Ring ${target}${ringPart}.${guard}`;
    }
    case "voice_ai_intake": {
      const answerPart = step.answerFirst ? "answers first" : "after the ring handoff misses";
      const parts: string[] = [];
      if (step.alsoNotifyE164) parts.push(`(copy to ${step.alsoNotifyE164})`);
      if (step.alsoNotifyRef) parts.push(`(copy to ${describeContactRef(step.alsoNotifyRef)})`);
      if (step.reachTeammate?.refs?.length) {
        const who = step.reachTeammate.refs.map((ref) => describeContactRef(ref)).join(", then ");
        parts.push(`(warm-forwards the caller to ${who})`);
      }
      if (step.acceptDigits?.length) {
        const presses = step.acceptDigits
          .map((press) =>
            press.afterSeconds !== undefined ? `${press.digit} after answering` : press.digit
          )
          .join(" then ");
        parts.push(`(presses ${presses})`);
      }
      if (step.acceptOnPrompt) {
        const prompt = step.acceptOnPrompt;
        const fallbackPart =
          prompt.fallbackSeconds !== undefined ? `, falling back after ${prompt.fallbackSeconds}s` : "";
        parts.push(`(presses ${prompt.digit} when asked${fallbackPart})`);
      }
      if (step.mediaStartSeconds !== undefined) {
        parts.push(`(waits ${step.mediaStartSeconds}s before speaking)`);
      }
      return `${indent}AI takes the call (${answerPart}) and texts the summary to ${
        step.notifyE164 ?? describeContactRef(step.notifyRef)
      }${parts.length ? ` ${parts.join(" ")}` : ""}.${guard}`;
    }
    case "voice_transfer": {
      const whisperPart = step.whisper ? `: "${snippet(step.whisper)}"` : "";
      const tailParts: string[] = [];
      if (step.missedCallback === false) tailParts.push("(no missed callback)");
      const tail = tailParts.length ? ` ${tailParts.join(" ")}` : "";
      if (step.targets?.length) {
        const targets = step.targets
          .map((target) => {
            const targetName =
              target.toE164 ?? (target.toRef ? describeContactRef(target.toRef) : "the saved contact");
            const ringPart = target.ringSeconds !== undefined ? ` (${target.ringSeconds}s)` : "";
            return `${targetName}${ringPart}`;
          })
          .join(", then ");
        return `${indent}Transfer the caller to ${targets}${whisperPart}${tail}.${guard}`;
      }
      const target =
        step.toE164 ?? (step.toRef ? describeContactRef(step.toRef) : "the transfer target");
      const ringPart = step.ringSeconds !== undefined ? ` (ring ${step.ringSeconds}s)` : "";
      return `${indent}Transfer the caller to ${target}${ringPart}${whisperPart}${tail}.${guard}`;
    }
    case "outbound_call": {
      const target =
        step.toE164 ?? (step.toRef ? describeContactRef(step.toRef) : "the number from the Place call entry");
      const notify =
        step.notifyE164 ?? (step.notifyRef ? describeContactRef(step.notifyRef) : undefined);
      const summaryPart = notify ? ` and text the summary to ${notify}` : "";
      return `${indent}Place an outbound AI call to ${target}${summaryPart}.${guard}`;
    }
    case "branch": {
      const lines = [`${indent}Branch on "${snippet(step.question, 60)}":${guard}`];
      for (const arm of step.branches) {
        lines.push(`${indent}  If ${arm.label}:`);
        for (const nested of arm.steps) {
          lines.push(describeStep(nested, depth + 2));
        }
      }
      if (step.else.length > 0) {
        lines.push(`${indent}  Otherwise:`);
        for (const nested of step.else) {
          lines.push(describeStep(nested, depth + 2));
        }
      }
      return lines.join("\n");
    }
    default: {
      // The switch covers every known step type, so an unknown type only
      // arrives on a cast; render it as its type name.
      const unknownStep = step as { type: string };
      return `${indent}Do ${unknownStep.type}.${guard}`;
    }
  }
}

/**
 * One send-window line per step or flow window that carries one: a
 * send_sms quietHours window (texts go out outside it), a place_ai_call
 * callWindow, and the flow-level timeWindow. Branch arms are walked too,
 * so a windowed step nested in an arm is still stated.
 */
function collectSendWindows(definition: AiFlowDefinition): string[] {
  const lines: string[] = [];
  if (definition.timeWindow) {
    const w = definition.timeWindow;
    lines.push(
      `Messages only go out between ${formatHhmm(w.start)} and ${formatHhmm(w.end)} ${w.timezone}${
        w.daysOfWeek?.length ? ` (${renderDayList(w.daysOfWeek)})` : ""
      }.`
    );
  }
  const walk = (steps: FlowStep[]): void => {
    for (const step of steps) {
      if (step.type === "send_sms" && step.quietHours) {
        const q = step.quietHours;
        const fallbackPart = q.emailFallbackVar
          ? ` (outside that window, emailed to ${plainLabelForVar(q.emailFallbackVar)})`
          : "";
        lines.push(
          `Texts only go out between ${formatHhmm(q.resumeAt)} and ${formatHhmm(q.noSendAfter)} ${q.timezone}${fallbackPart}.`
        );
      } else if (step.type === "place_ai_call" && step.callWindow) {
        const w = step.callWindow;
        const outsidePart = w.outside === "skip" ? ", skipped outside the window" : "";
        // A windows list, when it has at least one valid entry, IS the
        // allowed set: describe the list, not the leftover legacy pair.
        // With no valid entry the legacy sentence stands, byte for byte.
        const entries = validCallWindowEntries(w.windows);
        if (entries.length > 0) {
          const parts = entries.map((entry) => {
            const daysPart = entry.days ? ` (${renderDayList(entry.days)})` : "";
            return `between ${formatHhmm(entry.start)} and ${formatHhmm(entry.end)}${daysPart}`;
          });
          lines.push(`Calls only go out ${parts.join(" and ")} ${w.timezone}${outsidePart}.`);
        } else {
          const daysPart = w.daysOfWeek?.length ? ` (${renderDayList(w.daysOfWeek)})` : "";
          lines.push(
            `Calls only go out between ${formatHhmm(w.start)} and ${formatHhmm(w.end)} ${w.timezone}${daysPart}${outsidePart}.`
          );
        }
      } else if (step.type === "branch") {
        for (const arm of step.branches) walk(arm.steps);
        walk(step.else);
      }
    }
  };
  walk(definition.steps);
  return lines;
}

/**
 * Trigger, each step in order, and the send times, from the definition.
 * One line per step; branch arms list their nested steps indented. Any
 * send window (step quietHours, call window, flow window) gets its own
 * line after the steps, in 12-hour times with the zone.
 */
export function describeAiFlowDraft(definition: AiFlowDefinition): string {
  const lines = [`Trigger: ${describeTrigger(definition.trigger)}`];
  for (const extra of definition.triggers ?? []) {
    lines.push(`Or: ${describeTrigger(extra)}`);
  }
  lines.push("Steps:");
  definition.steps.forEach((step, index) => {
    lines.push(`${index + 1}. ${describeStep(step)}`);
  });
  lines.push(...collectSendWindows(definition));
  if (definition.drip) {
    lines.push(`Runs start at least ${definition.drip.intervalMinutes} minutes apart.`);
  }
  if (definition.options?.suppressDefaultReply) {
    lines.push("Inbound texts get no automatic reply.");
  }
  if (definition.options?.stopOnResponse) {
    lines.push("A reply from the lead cancels their pending runs.");
  }
  if (definition.options?.pauseOnResponse) {
    lines.push(
      `A reply pauses their pending runs for ${definition.options.pauseOnResponse.days} days.`
    );
  }
  return lines.join("\n");
}
