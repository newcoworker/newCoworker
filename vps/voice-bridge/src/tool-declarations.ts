/**
 * The voice bridge's Gemini Live tool declarations for the customer/staff
 * receptionist persona, extracted from gemini-telnyx-bridge.ts so
 * repo-root tests (tests/e2e/voice-tools.e2e.test.ts) and typecheck can
 * import the REAL declarations WITHOUT pulling the bridge's runtime deps
 * (`@google/genai`, `ws`) that are only installed on the VPS. Same
 * rationale and rules as system-instruction.ts: only dependency-free
 * siblings may be imported here.
 *
 * `Type` mirrors @google/genai's string enum values exactly (Type.OBJECT
 * === "OBJECT" etc.), so the declarations the bridge sends to Gemini Live
 * are byte-identical to before the extraction.
 */

const Type = {
  OBJECT: "OBJECT",
  STRING: "STRING",
  NUMBER: "NUMBER",
  BOOLEAN: "BOOLEAN",
  ARRAY: "ARRAY"
} as const;

export type VoiceToolDeclaration = {
  name: string;
  description: string;
  parameters: unknown;
};

/**
 * Gemini 3.8 Live and Gemini Live 1 default tool calls to NON_BLOCKING:
 * the model keeps talking while the tool is still running. The phone
 * bridge is written the other way (transfer, book, hang up, then tell
 * the model the result). BLOCKING is the backwards-compatible mode
 * Google documents for that. Live 1 honors BLOCKING only while
 * thinkingLevel is omitted or MINIMAL, which is what live-model.ts sends.
 * The string matches @google/genai Behavior.BLOCKING. This file stays
 * free of that import so root tests can load the declarations.
 *
 * Do not put `behavior` on the objects `buildVoiceToolDeclarations`
 * returns. The text generateContent stand-in (tests/e2e/voice-tools)
 * sends those objects to a text model, and Live-only fields do not
 * belong on that request.
 */
export const LIVE_FUNCTION_BEHAVIOR = "BLOCKING" as const;

export function withBlockingToolBehavior<T extends object>(
  declarations: readonly T[]
): Array<T & { behavior: typeof LIVE_FUNCTION_BEHAVIOR }> {
  return declarations.map((decl) => ({ ...decl, behavior: LIVE_FUNCTION_BEHAVIOR }));
}

function followUpEmailDescription(addresses: readonly string[] | undefined): string {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const raw of addresses ?? []) {
    const email = raw.trim().toLowerCase();
    if (!email.includes("@") || seen.has(email)) continue;
    seen.add(email);
    list.push(email);
  }
  const choice =
    "Optional fromAccount is the connected mailbox email to send from. Omit it to use the default mailbox.";
  const fallback =
    "If the tool returns email_not_connected, fall back to SMS or a spoken promise.";
  if (list.length === 0) {
    return (
      "Email the caller a follow-up from a connected mailbox. " +
      choice +
      " " +
      fallback +
      " Never say there is only one connected mailbox unless you were given exactly one address."
    );
  }
  if (list.length === 1) {
    return `Email the caller a follow-up from the connected mailbox ${list[0]}. ${choice} ${fallback}`;
  }
  return (
    `Email the caller a follow-up from any of these connected mailboxes: ${list.join(", ")}. ` +
    "Several mailboxes are connected. Never say that only one mailbox is connected. " +
    choice +
    " " +
    fallback
  );
}

export function buildVoiceToolDeclarations(opts?: {
  mailFromAddresses?: readonly string[];
}): VoiceToolDeclaration[] {
  return [
    {
      name: "business_knowledge_lookup",
      description:
        "Look up a specific fact about this business (hours, services, pricing, policies, location) when your static briefing doesn't answer the caller's question. Returns a short factual summary.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          question: {
            type: Type.STRING,
            description: "A short, concrete question to answer from the business's knowledge base."
          }
        },
        required: ["question"]
      }
    },
    {
      name: "calendar_find_slots",
      description:
        "Find open appointment slots on the business calendar for a given window. Use when the caller wants to schedule something. Returns up to ~6 candidate slots in ISO-8601, each with an id. Book only the id the caller confirms. If the result has detail setmore_link_only, text bookingLink with send_follow_up_sms and do not offer times as if they were held. A connected Setmore account returns real slots; a saved booking page does not.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          purpose: {
            type: Type.STRING,
            description:
              "Short reason for the appointment. When a meeting lists staff or equipment, use that meeting's exact name."
          },
          meetingTypeId: {
            type: Type.STRING,
            description: "Booking-page meeting id, when that meeting lists staff or equipment."
          },
          earliest: {
            type: Type.STRING,
            description: "Earliest acceptable start time, ISO-8601. Defaults to 'as soon as possible'."
          },
          latest: {
            type: Type.STRING,
            description: "Latest acceptable end time, ISO-8601. Defaults to one week out."
          },
          durationMinutes: {
            type: Type.NUMBER,
            description: "Requested slot length in minutes. Defaults to 30."
          }
        },
        required: ["purpose"]
      }
    },
    {
      name: "calendar_search_events",
      description:
        "Find upcoming events for one caller on every calendar this business reads, not only the primary calendar. Pass their email, phone, or name. Any one of those is enough. A name matches whole words in the event title or an attendee name. A Latin name must be at least 3 letters, and a one-letter word is never enough. A phone matches the title, description, or location. Other people on the event are left off the result. days defaults to the Book up to setting on Bookings, or 14 when that is not set, and cannot exceed that window or 60. Returns the title, start, end, and which calendar. If incomplete is true, a calendar could not be read, so an empty list is not proof the person is free.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          email: { type: Type.STRING, description: "Attendee email to match exactly." },
          phone: {
            type: Type.STRING,
            description: "Phone number to match in the title, description, or location. Formatting is fine."
          },
          name: {
            type: Type.STRING,
            description:
              "Name to match as whole words in the event title or attendee names. Spacing, capitalization, and accents do not matter. On a customer channel a Latin name must be at least 3 letters."
          },
          days: {
            type: Type.NUMBER,
            description: "How many days ahead to search. Defaults to the Book up to setting, or 14 when that is not set. Cannot exceed that window or 60."
          }
        },
        required: []
      }
    },
    {
      name: "calendar_book_appointment",
      description:
        "Book an appointment on the business calendar. Only call AFTER `calendar_find_slots` confirmed a slot AND the caller has said yes to that ONE specific time out loud, never book while they are still choosing between options, and never book more than one slot per caller. Pass slotId from that find-slots result when you have it. The server books only the offered slot the caller confirmed: any other start is refused with slot_not_confirmed and nothing is booked, so book the confirmed slot or ask them to confirm again. On success, confirm the day and time by reading the result's `startLocal` back to the caller, never work out the day yourself. Mention a calendar invite ONLY if the result's `inviteEmail` is set; when it is null the caller gets NO invite, do not promise one (offer a text confirmation via `send_follow_up_sms` instead). If the result has detail `attendee_already_booked`, this caller ALREADY has an upcoming appointment, tell them its `existingStartLocal` time and follow the result's message (keep it, move it with `calendar_reschedule_appointment`, or cancel it); only retry with `allowAdditional` true after they explicitly confirm they want a separate additional appointment. If the result has detail `booking_link_created` with a `bookingLink` (Calendly, or a saved Setmore booking page), the appointment is NOT booked yet, text the link to the caller with `send_follow_up_sms` and tell them to complete the booking there; never describe it as confirmed. A `setmore_link_only` result from `calendar_find_slots` means the same: text the link, do not offer times as if they were held. When the result has provider setmore and an eventId, the appointment IS booked in Setmore. A saved booking page with no eventId is still only a link.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          slotId: {
            type: Type.STRING,
            description:
              "Id of the calendar_find_slots slot the caller confirmed. Use it together with that slot's startIso."
          },
          startIso: { type: Type.STRING, description: "Slot start in ISO-8601 with timezone. Must be the confirmed slot." },
          endIso: { type: Type.STRING, description: "Slot end in ISO-8601 with timezone." },
          attendeeName: { type: Type.STRING, description: "Caller's name." },
          attendeeEmail: { type: Type.STRING, description: "Caller's email if known." },
          attendeePhone: { type: Type.STRING, description: "Caller's phone if known." },
          summary: {
            type: Type.STRING,
            description:
              "One-sentence subject of the appointment. Include the meeting's exact name when that meeting lists staff or equipment."
          },
          meetingTypeId: {
            type: Type.STRING,
            description: "Booking-page meeting id, when this appointment holds that meeting's staff or equipment."
          },
          notes: {
            type: Type.STRING,
            description: "Any extra context the owner should know before the meeting."
          },
          allowAdditional: {
            type: Type.BOOLEAN,
            description:
              "True ONLY after the caller explicitly confirmed they want an ADDITIONAL appointment on top of their existing upcoming one."
          }
        },
        required: ["startIso", "endIso", "attendeeName", "summary"]
      }
    },
    {
      name: "calendar_join_waitlist",
      description:
        "Put the caller on the cancellation waitlist: when a cancellation frees an appointment slot EARLIER than what they hold (or any slot, if they have no booking yet), they get ONE text offering it. Use when the caller asks to be told if anything sooner opens up. The offer arrives by text, omit attendeePhone to use the number they are calling from. Never promise that an earlier time WILL open up, only that they will be texted if one does.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          attendeePhone: {
            type: Type.STRING,
            description:
              "Mobile number in E.164, ONLY when the caller dictated a different number. Omit to use the caller's own number."
          },
          attendeeName: { type: Type.STRING, description: "Caller's name, if known." },
          attendeeEmail: { type: Type.STRING, description: "Caller's email, if known." },
          durationMinutes: {
            type: Type.NUMBER,
            description: "Appointment length they want in minutes. Defaults to 30."
          },
          latestIso: {
            type: Type.STRING,
            description:
              "Latest slot start they would accept, ISO-8601. Defaults to their current booking's start."
          }
        },
        required: []
      }
    },
    {
      name: "send_follow_up_sms",
      description:
        "Send the caller a short follow-up SMS (links, addresses, summaries). Keep to <= 300 chars. The body must only contain facts the caller stated or a tool returned, no invented details, and no appointment described as scheduled unless it was actually booked. To text the CALLER, OMIT toE164 entirely, it defaults to the number they are calling from, which you cannot see; NEVER fill it with a guessed or placeholder number.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          toE164: {
            type: Type.STRING,
            description:
              "Destination phone in E.164, ONLY when the caller explicitly dictated a different number to you. Omit to text the caller on the line they are calling from."
          },
          body: { type: Type.STRING, description: "Message body. Plain text." }
        },
        required: ["body"]
      }
    },
    {
      name: "schedule_text",
      description:
        "Queue ONE text to go out at a LATER time (a reminder the caller asked for). A later text exists ONLY if this returned ok; never promise one otherwise, and confirm by speaking the result's sendAtLocal. Only one queued text can be pending per person, scheduling again MOVES it. If it returns automatic_reminder_exists, an automation already texts them before their booked call: tell them that, and only re-call with confirmed true if they still want this one too. To schedule for the CALLER, OMIT phone entirely, it defaults to the number they are calling from, which you cannot see; NEVER fill it with a guessed or placeholder number. For a text right now use send_follow_up_sms instead.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          phone: {
            type: Type.STRING,
            description:
              "Destination phone in E.164, ONLY when the caller explicitly dictated a different number to you. Omit to use the number they are calling from."
          },
          sendAtIso: {
            type: Type.STRING,
            description:
              "When to send, ISO 8601 WITH a timezone offset (e.g. 2026-08-31T18:30:00-04:00). Required to schedule."
          },
          text: {
            type: Type.STRING,
            description: "Message body, plain text, <= 300 chars. Only facts from this call. Required to schedule."
          },
          action: {
            type: Type.STRING,
            description: "schedule (default) or cancel, cancel drops the pending queued text."
          },
          confirmed: {
            type: Type.BOOLEAN,
            description: "true ONLY after the caller re-confirms despite automatic_reminder_exists."
          }
        },
        required: []
      }
    },
    {
      name: "send_follow_up_email",
      description: followUpEmailDescription(opts?.mailFromAddresses),
      parameters: {
        type: Type.OBJECT,
        properties: {
          toEmail: { type: Type.STRING, description: "Recipient email address." },
          subject: { type: Type.STRING, description: "Short subject line." },
          bodyText: { type: Type.STRING, description: "Plain-text email body." },
          fromAccount: {
            type: Type.STRING,
            description:
              "Optional connected mailbox email to send from. Omit to use the default mailbox."
          },
          cc: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: "Optional cc email addresses, at most 10. Only use addresses the caller gave you."
          },
          bcc: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: "Optional bcc email addresses, at most 10. Only use addresses the caller gave you."
          }
        },
        required: ["toEmail", "subject", "bodyText"]
      }
    },
    {
      name: "notify_team",
      description:
        "Relay a caller request to the business owner/team (dashboard alert plus email/SMS per the owner's settings). Call this BEFORE telling the caller you'll check with the team, pass a message along, or have someone get back to them, it is your ONLY channel to the team. Include what the team must do and any deadline the caller mentioned.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          message: {
            type: Type.STRING,
            description:
              "What the team needs to do, in one or two sentences (e.g. 'Confirm whether the Maple Street property can be shown tomorrow at 2pm and text the caller back')."
          },
          callerName: { type: Type.STRING, description: "Caller's name if known." },
          callerPhone: {
            type: Type.STRING,
            description: "Callback number in E.164 if different from the caller's ANI."
          },
          leadType: {
            type: Type.STRING,
            description:
              "seller or buyer when the conversation makes it clear. Narrows an unowned-lead alert to teammates who cover that type. Omit when unsure: the server infers from stored facts, and a wrong guess costs noise rather than a missed lead."
          }
        },
        required: ["message"]
      }
    },
    {
      name: "document_share",
      description:
        "Text the caller an expiring link to one of the business's documents (price sheet, policy, contract, brochure) when they ask for a copy. Refer to the document by its title from your documents.md briefing. Internal/staff documents and expired documents are refused server-side, if the tool fails, tell the caller the team will follow up with a copy.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          document: {
            type: Type.STRING,
            description: "The document's title (or part of it) as listed in your briefing."
          },
          phone: {
            type: Type.STRING,
            description: "Destination phone in E.164. Defaults to the caller's ANI if omitted."
          },
          message: {
            type: Type.STRING,
            description: "Optional short intro sentence to send with the link."
          }
        },
        required: ["document"]
      }
    },
    {
      name: "capture_caller_details",
      description:
        "Log caller-provided details (name, phone, email, reason, preferences) so the owner can follow up. Call as soon as the caller gives you any of these details.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          name: {
            type: Type.STRING,
            description:
              "The caller's name, exactly as they gave it. Omit this field entirely when " +
              "they never gave one: never a placeholder like 'there' or 'unknown', which " +
              "would be saved as their real name."
          },
          phone: { type: Type.STRING, description: "Phone, E.164 if known." },
          email: { type: Type.STRING },
          reason: {
            type: Type.STRING,
            description: "One-sentence reason for the call."
          },
          notes: {
            type: Type.STRING,
            description: "Any other useful context, preferences, urgency, constraints."
          },
          urgency: {
            type: Type.STRING,
            description: "'low', 'normal', or 'high', high escalates to the owner."
          },
          language: {
            type: Type.STRING,
            description:
              "'en' or 'es': the language the caller is actually SPEAKING. Set it whenever the caller speaks Spanish (or switches to it) so their later texts and emails come in that language too. Omit when unsure."
          }
        },
        required: []
      }
    },
    {
      name: "run_aiflow",
      description:
        "Start one of the business's saved automations. Only offered when the caller is the owner or a team member (e.g. they call in with a new lead's details and ask you to run their lead intake). Call it with NO arguments first to see the automations, then call it again with the exact name from that listing plus everything the caller told you as `input`. Report the result honestly: a disabled automation cannot run.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          flow: {
            type: Type.STRING,
            description:
              "The automation's exact name (or id) from the listing. Omit to list what is available."
          },
          input: {
            type: Type.STRING,
            description:
              "Everything the caller said that the automation needs, in their own words (names, phone numbers, what they are looking for, who should handle it)."
          }
        },
        required: []
      }
    },
    {
      name: "customer_lookup_by_phone",
      description:
        "Look up the cross-channel customer profile (display name, rolling summary, last channel/date, total interaction count) for a caller's phone. Defaults to the current caller's phone when called without args. Use to recognize repeat callers and continue prior conversations naturally, but never read the summary verbatim, treat it as your own working notes.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          phone: {
            type: Type.STRING,
            description:
              "E.164 phone to look up. Omit to use the current caller's phone."
          }
        },
        required: []
      }
    },
    {
      name: "customer_set_display_name",
      description:
        "Persist the caller's name on their customer profile so future calls/SMS recognize them. Call this when the caller gives their name on the call. It only ever fills a name that is BLANK: if this contact already has a DIFFERENT saved name, from the owner or from an earlier moment in this same call, the write is REFUSED. Never tell the caller their name was changed, corrected, or updated on the strength of `ok: true` alone: read the result's `message`, which says whether the name was stored, was already on file unchanged, or was refused, and say only what it supports.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          displayName: {
            type: Type.STRING,
            description:
              "The caller's name as you heard it. Will be normalized server-side."
          },
          phone: {
            type: Type.STRING,
            description:
              "E.164 phone to attribute the name to. Omit for the current caller."
          }
        },
        required: ["displayName"]
      }
    },
    {
      name: "customer_append_pinned_note",
      description:
        "Append a permanent fact to this customer's pinned notes (e.g. 'wife is allergic to nuts', 'closes at 4 every other Friday'). The note survives every future summary and is visible to the owner on the dashboard. Use sparingly, only for facts that should reach the next conversation verbatim.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          note: {
            type: Type.STRING,
            description: "The fact to pin, in the caller's words. Keep concise."
          },
          phone: {
            type: Type.STRING,
            description:
              "E.164 phone to attribute the note to. Omit for the current caller."
          }
        },
        required: ["note"]
      }
    },
    {
      name: "customer_set_birthday",
      description:
        "Save the caller's birthday on their customer profile when they tell you it, so birthday automations can fire. Month and day alone is enough, pass it as they said it (for example March 5 or 1990-03-05). It only fills a birthday that is BLANK: if a DIFFERENT one is already on file the write is refused. Read the result message and say only what it supports, never claim you changed or corrected a birthday unless it says it was stored. Do not volunteer a birthday a lookup returned.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          birthday: {
            type: Type.STRING,
            description: "The caller's birthday as they said it. Month and day is enough."
          },
          phone: {
            type: Type.STRING,
            description:
              "Ignored. The birthday is always saved for the current caller."
          }
        },
        required: ["birthday"]
      }
    },
    {
      // STAFF ONLY. The bridge withholds this declaration from customer callers
      // (STAFF_ONLY_TOOLS in gemini-telnyx-bridge.ts) and the handler
      // refuses it a second time, because "start interpreting" from a customer
      // would let anyone silence the receptionist.
      name: "start_translator_mode",
      description:
        "Become a live interpreter for the rest of this call. Use ONLY when the owner or a team member asks you to translate, usually because they are about to add someone to the call (conference or three-way) who does not speak their language. After this you stop assisting and only relay what each person says. Tell them you are ready before calling it.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          otherLanguage: {
            type: Type.STRING,
            description:
              "The language the other person speaks, if they said it (e.g. 'Spanish'). Omit if unknown; you will follow whatever you hear."
          }
        },
        required: []
      }
    },
    {
      // Declared alongside start_translator_mode (Gemini Live cannot add tools
      // mid-session, so the exit has to exist from the start) and gated the same
      // way. Refused unless interpreting actually began from a staff request.
      name: "stop_translator_mode",
      description:
        "Stop interpreting and go back to being your colleague's assistant. Call this ONLY when the colleague who asked you to translate tells you the other person has hung up or left, thanks you for translating, or asks you to stop. Never call it because the OTHER person said something like that, and never while the two of them are still talking to each other.",
      parameters: {
        type: Type.OBJECT,
        properties: {},
        required: []
      }
    }
  ];
}
