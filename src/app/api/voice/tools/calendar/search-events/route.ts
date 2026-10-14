import { z } from "zod";
import {
  agentToolDisabledResponse,
  gatewayBusinessGuard,
  parseVoiceToolRequest,
  voiceToolResponse,
  voiceToolValidationError
} from "@/lib/voice-tools/common";
import { searchCalendarEventsTool } from "@/lib/calendar-tools/event-search-all";

/**
 * `calendar_search_events`, voice-bridge adapter. Looks up event details
 * (title, start, end, attendees, which calendar) across the calendars this
 * business reads.
 */

const argsSchema = z.object({
  email: z.string().max(320).optional(),
  phone: z.string().max(40).optional(),
  name: z.string().max(200).optional(),
  days: z.number().int().min(1).max(60).optional()
});

export async function POST(request: Request) {
  let envelope;
  try {
    envelope = await parseVoiceToolRequest(request);
  } catch (err) {
    return voiceToolValidationError(
      err instanceof z.ZodError ? err.issues[0]?.message ?? "invalid envelope" : "invalid body"
    );
  }

  const bindGuard = await gatewayBusinessGuard(request, envelope.businessId);
  if (bindGuard) return bindGuard;

  const disabled = await agentToolDisabledResponse(
    envelope.businessId,
    "voice",
    "calendar_search_events"
  );
  if (disabled) return disabled;

  const parsed = argsSchema.safeParse(envelope.args);
  if (!parsed.success) {
    return voiceToolValidationError(parsed.error.issues[0]?.message ?? "invalid args");
  }

  const result = await searchCalendarEventsTool(envelope.businessId, parsed.data, {
    audience: "customer"
  });
  return voiceToolResponse(result);
}
