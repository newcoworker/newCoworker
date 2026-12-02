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

import type { AiFlowDefinition, FlowStep } from "@/lib/ai-flows/schema";

/** A 24h "HH:MM" wall time as 12-hour ("9:00 AM"). */
function formatHhmm(hhmm: string): string {
  const [h, m] = hhmm.split(":").map(Number);
  const hour = h % 12 === 0 ? 12 : h % 12;
  const ampm = h < 12 ? "AM" : "PM";
  return `${hour}:${String(m).padStart(2, "0")} ${ampm}`;
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Plain label for a template var the owner never sees raw. */
function plainLabelForVar(name: string): string {
  if (name === "lead_first_name") return "the lead";
  if (name === "lead_phone") return "the lead's phone";
  return name.replace(/_/g, " ");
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

function describeTrigger(definition: AiFlowDefinition): string {
  const trigger = definition.trigger;
  switch (trigger.channel) {
    case "manual":
      return "Manual only (Run now button).";
    case "schedule": {
      return describeSchedule(trigger);
    }
    case "sms":
      return "When a text message arrives.";
    case "email":
      return "When an email arrives.";
    case "tenant_email":
      return "When an email arrives in the AI mailbox.";
    case "webhook":
      return "When a webhook POST arrives.";
    case "calendar":
      return "When a calendar event matches.";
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
      return "When a call comes in.";
    }
    case "contact_created":
      return "When a new contact is added.";
    case "tag_changed":
      return "When a contact tag changes.";
    case "owner_assigned":
      return "When an owner is assigned.";
    case "birthday":
      return "On a contact birthday.";
    case "inbound_call_completed":
      return "When an inbound call ends.";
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
  switch (step.type) {
    case "send_sms": {
      return `${indent}Send a text to ${describeRecipient(step, step.replyToGroup === true)}: "${snippet(step.body)}"`;
    }
    case "send_whatsapp": {
      return `${indent}Send a WhatsApp message to ${describeRecipient(step, false)}: "${snippet(step.body)}"`;
    }
    case "send_email":
      return `${indent}Send an email to ${withoutPlaceholders(step.to)}: "${snippet(step.subject)}"`;
    case "notify_owner":
      return `${indent}Notify the owner: "${snippet(step.message)}"`;
    case "notify_lead_owner":
      return `${indent}Notify the lead owner: "${snippet(step.message)}"`;
    case "sleep": {
      if (step.untilTime !== undefined) {
        return `${indent}Wait until ${formatHhmm(step.untilTime)}${step.timezone ? ` ${step.timezone}` : ""}.`;
      }
      if (step.minutes !== undefined) {
        return `${indent}Wait ${step.minutes} minutes.`;
      }
      return `${indent}Wait.`;
    }
    case "wait_for_reply":
      return `${indent}Wait up to ${step.timeoutMinutes ?? 1440} minutes for a reply.`;
    case "follow_up_cadence":
      return `${indent}Run the follow-up cadence${step.source === "inline" ? " (inline schedule)" : " (business schedule)"}.`;
    case "place_ai_call":
      return `${indent}Call ${withoutPlaceholders(`{{${step.toVar}}}`)} (AI call).`;
    case "check_calendar":
      return `${indent}Check the calendar for an existing booking.`;
    case "approval_gate":
      return `${indent}Wait for approval: "${snippet(step.prompt)}"`;
    case "branch": {
      const lines = [`${indent}Branch on "${snippet(step.question, 60)}":`];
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
    default:
      return `${indent}Do ${step.type}.`;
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
      `Messages only go out between ${formatHhmm(w.start)} and ${formatHhmm(w.end)} ${w.timezone}.`
    );
  }
  const walk = (steps: FlowStep[]): void => {
    for (const step of steps) {
      if (step.type === "send_sms" && step.quietHours) {
        const q = step.quietHours;
        lines.push(
          `Texts only go out between ${formatHhmm(q.resumeAt)} and ${formatHhmm(q.noSendAfter)} ${q.timezone}.`
        );
      } else if (step.type === "place_ai_call" && step.callWindow) {
        const w = step.callWindow;
        lines.push(
          `Calls only go out between ${formatHhmm(w.start)} and ${formatHhmm(w.end)} ${w.timezone}.`
        );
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
  const lines = [`Trigger: ${describeTrigger(definition)}`, "Steps:"];
  definition.steps.forEach((step, index) => {
    lines.push(`${index + 1}. ${describeStep(step)}`);
  });
  lines.push(...collectSendWindows(definition));
  return lines.join("\n");
}
