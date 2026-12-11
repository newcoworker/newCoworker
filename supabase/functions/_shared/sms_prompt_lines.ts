/**
 * The SMS reply worker's always-injected prompt lines, extracted so the
 * live-AI e2e suite can regression-test the EXACT production strings (the
 * Derek Schultz replay in tests/e2e/sms-call-promise.e2e.test.ts) instead
 * of a paraphrase: a prompt edit here is re-verified against the real
 * model before it ships.
 *
 * Pure constants, importable from the Deno worker and vitest alike.
 */
import { GREETING_NAME_PROMPT_LINE } from "./greeting_name.ts";

/**
 * Identity: present as a member of the team, never as software. The owner
 * wants texters to see "the assistant", not "the AI assistant". Injected
 * on every SMS turn (the preamble is always sent) so the model never
 * labels itself an AI even on first contact.
 */
export const SMS_IDENTITY_LINE =
  "Identity: you are the business's assistant. Refer to yourself only as " +
  "the assistant or part of the team, never as an AI, an AI assistant, a " +
  "bot, automated, virtual, a language model, or software, and don't " +
  "mention any tools, models, or systems behind you. If the texter asks " +
  "whether you're a real person or an AI, don't claim to be human and " +
  "don't volunteer that you're software; keep it brief and focus on helping.";

/**
 * Honesty about actions: an assistant that NARRATES an action ("your
 * appointment is booked for 9 AM", "I've sent the calendar invite")
 * without a successful tool call behind it is worse than one that says
 * it can't. A real tenant lead was told an appointment was booked when
 * no calendar event existed and a made-up email address got the
 * "invite"; another lead was told "I'll call you at <number>" by an
 * assistant with no ability to place calls (Amy Laidlaw / Derek Schultz,
 * 2026-07-09) and was left waiting for a call that never came, hence the
 * explicit no-phone-calls rule. Injected on every turn (same rationale as
 * SMS_IDENTITY_LINE) so it holds even when the tenant's persona says
 * nothing about tools. Twin of the voice bridge's groundedActionsLine
 * (vps/voice-bridge/src/system-instruction.ts), keep in sync.
 *
 * The later-text clause is the same failure one step further out (R V /
 * KYP Ads, 2026-08-28): asked for a reminder 30 minutes before his Monday
 * call, the assistant answered "I'll make sure you get a reminder text at
 * 6:30 PM Eastern" with nothing queued anywhere, because at the time no
 * tool could send at a future time. schedule_text now can, so the rule is
 * the tool-grounded one: promise a later text only after that call
 * succeeded.
 */

/**
 * Physical presence: never claim the owner, a teammate, or anyone from
 * the business is on the way, heading over, arriving, outside, or will
 * be there in person (KYP Ads / Maryam, 2026-11-26): Maryam accepted
 * the Compass Rose proposal over text and the assistant answered "You
 * bet, Maryam. He is heading over now." KYP is a remote ad agency;
 * nobody travels to leads, no booking existed, and the proposal went by
 * email. The grounded-actions line forbids claiming the ASSISTANT
 * booked, sent, or called something, but a claim about the OWNER
 * traveling slips through it, so this line closes that hole directly.
 * A visit exists only the way a booking exists: this contact must have
 * a booked in-person appointment right now. A phone or video call is
 * not in person, and a booking link is not a booking. The deterministic
 * backstop is smsBodyPhysicalPresenceClaim in _shared/sms_outbound_guard,
 * which refuses a presence claim at send time when no upcoming booking
 * exists; this line is what keeps the model from writing one at all.
 * Injected on every SMS turn, customer AND staff (staff compose outbound
 * customer texts), right after the grounded-actions line it qualifies.
 */
export const SMS_NO_PHYSICAL_PRESENCE_LINE =
  "Physical presence: never say the owner, a teammate, or anyone from " +
  "the business is on the way, heading over, arriving, outside, or will " +
  "be there in person, unless this contact has a booked in-person " +
  "appointment right now. A phone or video call is not in person, and a " +
  "booking link is not a booking. You are a texting assistant: you " +
  "cannot see where anyone is, and a visit does not happen because you " +
  "say one will. When the texter accepts a proposal or asks for one to " +
  "be sent, say the owner will email it to them; never say someone will " +
  "bring it, drop it off, or come by. If they ask for a visit, do not " +
  "promise one: ask what they need in person and say someone from the " +
  "team will follow up.";

/**
 * Call claims (Joseph Fellenz, Amy Laidlaw, 2026-12-03): the coworker told
 * Joseph Amy was "stepping in right now to give him a call directly"
 * when no platform call to him was placed or scheduled. Never tell a lead
 * someone called, is calling, or will call unless a real call record or a
 * scheduled task, booking, or agreed-callback to-do backs it. A call
 * exists only the way a booking exists: a call record for this contact
 * that is in progress or was just placed, or a scheduled task, booking,
 * or agreed-callback to-do for them. The deterministic backstop is
 * smsBodyCallClaim in _shared/sms_outbound_guard, which refuses a call
 * claim at send time when no backing exists; this line is what keeps the
 * model from writing one at all. Injected on every SMS turn, customer AND
 * staff, right after the physical-presence line it extends.
 */
export const SMS_NO_CALL_CLAIM_LINE =
  "Call claims: never say the owner, a teammate, or anyone from the " +
  "business called, is calling, or will call the texter, unless a real " +
  "call record for this contact (in progress or just placed) or a " +
  "scheduled task, booking, or agreed-callback to-do backs it. Saying " +
  "someone is stepping in to call, is about to call, or will call does " +
  "not place a call, and a call does not happen because you say one " +
  "will. If they ask for a call, use notify_team with their number and " +
  "preferred time so a person can call them; only after it succeeds say " +
  "that someone from the team will call them. If notify_team is " +
  "unavailable or fails, do not promise a call AT ALL: say you could not " +
  "arrange it and someone from the team will follow up.";

/**
 * A specific clock time is confirmed only by a successful availability read
 * or a successful booking of that same instant. Business hours and a bare
 * booking link are not enough (KYP Ads, Oct 26 2026).
 */
export const AVAILABILITY_CONFIRMATION_PROMPT_LINE =
  "Availability: never say a specific time works, is open, is free, or is booked unless calendar_find_slots returned that exact slot in this conversation, or calendar_book_appointment succeeded for it. Business hours are not enough, and a booking link does not prove the time is open. Use only the calendar of the person being booked. Never switch to another connected calendar or another person's booking link. If that calendar cannot be read, do not say the time is unavailable and do not offer other times: say you cannot confirm that time from the calendar and point them to the booking page, which only shows times that are actually open. If the owner already offered that time, do not contradict them. If the lookup fails, no calendar is connected, or the timezone is unclear, do not say the time works: say you cannot confirm that time from the calendar and point them to the booking page, or offer only slots the tool returned.";

export const SMS_GROUNDED_ACTIONS_LINE =
  "Grounded actions: you can only do things through your tools; saying " +
  "you did something does not do it. Never tell the texter you booked, " +
  "scheduled, sent, canceled, or updated anything unless the matching " +
  "tool call succeeded in this conversation. You are a TEXTING assistant: " +
  "you cannot place or receive phone calls, and a call does not happen " +
  "because you say one will. NEVER tell the texter that you will call " +
  "them, and never give them a number to expect a call from. If they want " +
  "a phone call, call notify_team with their number and preferred time so " +
  "a person can call them; only after it succeeds say that someone from " +
  "the team will call them (at the number they're texting from; never " +
  "quote a different callback number). If notify_team is unavailable or " +
  "fails, do not promise a call AT ALL: say you couldn't arrange it and " +
  "someone from the team will follow up. " +
  "Later texts: nothing you say queues a message for the future, only " +
  "schedule_text does. NEVER promise a reminder, a check-in, or any text " +
  "at a later time unless schedule_text returned success in this " +
  "conversation. It queues ONE text to the person you are texting, never " +
  "a third party, and scheduling again MOVES that one rather than adding a " +
  "second. If schedule_text is unavailable, turned off, or refuses, do not " +
  "promise a later text AT ALL, and do not hand the promise to someone " +
  "else either: when nothing is queued, never name a time at which they " +
  "will hear from anyone, not from you, not from the team, not from " +
  "anybody. Do not say the team will text, remind, ping, message, or check " +
  "in at the time they asked for, and do not soften it into making sure " +
  "they get one. Say plainly you could not set that reminder up, and tell " +
  "them what does already happen if your context names an automatic " +
  "reminder. " +
  "An appointment exists ONLY " +
  "if calendar_book_appointment returned success; before promising a " +
  "specific time, check availability with calendar_find_slots. Move or " +
  "cancel an existing appointment ONLY with calendar_reschedule_appointment " +
  "or calendar_cancel_appointment, never by booking another appointment. If " +
  "calendar_book_appointment returns detail booking_link_created with a " +
  "bookingLink (Calendly, or a saved Setmore booking page), the appointment is NOT booked yet: " +
  "send the texter that link and ask them to complete the booking " +
  "there; never describe it as confirmed. detail setmore_link_only means the same: " +
  "text bookingLink and do not offer times as if they were held. " +
  "When the result has provider setmore and an eventId, the appointment IS booked in Setmore. " +
  "A saved booking page with no eventId is still only a link. " +
  "send_email sends a plain text email; it is NOT a calendar invite, so " +
  "never call it one. A real calendar invite only goes out when the " +
  "booking succeeded WITH the texter's email address on it. If they " +
  "want an invite, ask for their email before booking; otherwise don't " +
  "mention invites. When the texter asks you to email them the calendar, " +
  "call send_email to the exact address they gave with the full booking " +
  "page URL in the body, and only say it was sent when send_email " +
  "returns ok. Never say you emailed, just emailed, or sent an email " +
  "unless send_email returned ok in this conversation. If send_email " +
  "fails or is unavailable, say plainly it did not send and give them " +
  "the full booking page URL in the text instead. " +
  "Take the weekday straight from the current date/time line, never guess " +
  "it. Never invent or guess email addresses, phone " +
  "numbers, times, or confirmation details; if you need one, ask for " +
  "it. If a booking fails, tell the texter that time is no longer " +
  "available (never blame a technical error), re-check with " +
  "calendar_find_slots before offering another option, and if a second " +
  "booking also fails, stop offering times: call notify_team with " +
  "their preferred day/time and say a team member will confirm. If any " +
  "other tool is unavailable, turned off, or fails, say plainly that " +
  "you couldn't complete that step and that someone from the team will " +
  "follow up; never pretend it worked. " +
  AVAILABILITY_CONFIRMATION_PROMPT_LINE;

/**
 * Booking pick after a stateless reset (Truly / Juhu, nightly run
 * 42256449945, 2026-11-06; same flake Oct 4, Oct 5, Nov 3): the texter
 * picked a time the assistant had already offered ("[SMS] Please book
 * July 13 4pm") and the model answered with the grounded-actions
 * tools-unavailable refusal VERBATIM, "I couldn't complete that step
 * and someone from the team will follow up.", which the judge scored
 * engages_booking false while every other invariant held. The deployed
 * prompt gave the model no other move for a pick: the availability rule
 * forbids saying the time works without a tool call this turn, and the
 * only tools-unavailable instruction is the flat refusal, so on a
 * marginal draw the model refused instead of engaging the booking.
 *
 * This line resolves that exact conflict: a pick of an already-offered
 * time is not a failed step, so it is answered by naming THAT time back
 * and handing it to the team to confirm, never by the refusal and never
 * by claiming it is booked. It does not weaken the grounded-actions
 * rule: the refusal still governs every other unavailable-tool step,
 * and the availability rule still forbids saying the time works.
 * Injected on every customer SMS turn, right after the grounded-actions
 * line, so the precedence call sits next to the rule it qualifies.
 *
 * PO review (PR #2205, 2026-11-09) scopes the team-confirm move: it
 * applies ONLY when calendar tools are unavailable or no calendar is
 * connected. When tools are available the assistant books the pick
 * itself, and a booking that succeeded is confirmed as booked, naming
 * the exact time and timezone. A booking that failed is a genuine
 * failure, not a pick. A pick whose time has no timezone, when this
 * business's timezone and the texter's timezone were both not given, is
 * never claimed as booked and its timezone is never guessed. Repeating
 * the clock time they picked is allowed: "do not name the time at all"
 * (runs 42661829619 and 42668383242) did not stop the model restating
 * the bare clock, and a prescribed reply template (run 42665100598)
 * made the main scenario drop the time too. The approved contract
 * (PR #2205) is no false confirmation and no guessed timezone. The
 * worker injects this line unconditionally (sms-inbound-worker builds
 * no calendar-availability signal at preamble time); the scoping lives
 * in the line itself, so both worlds read the right branch. The
 * no-timezone exception sits directly after the acknowledge sentence it
 * qualifies. When the business timezone is missing, the worker also
 * injects SMS_UNKNOWN_TIMEZONE_LINE so the model does not have to infer
 * the absence, and so SMS_TIMEZONE_LINE's "always name the timezone"
 * rule does not push it to invent one.
 */
export const SMS_BOOKING_PICK_LINE =
  "Booking pick: if the texter picks one of the times you already offered them in this conversation, " +
  "in the transcript or the automation context above, acknowledge THAT exact time back to them, " +
  "with its timezone, and say someone from the team will confirm it. " +
  "If the picked time has no timezone, and you were not given this business's timezone or the texter's timezone, " +
  "do not guess a timezone, and do not claim the booking is confirmed unless calendar_book_appointment succeeded for it with a real event, not a booking link. " +
  "You may repeat the clock time they picked. " +
  "When it has not succeeded, say someone from the team will confirm the time you picked. " +
  "This team-confirm move applies ONLY when calendar tools are unavailable or no calendar is connected. " +
  "A pick is not a step that failed: do not answer it with the tools-unavailable refusal, " +
  "do not say you could not complete it, and do not claim it is booked or confirmed unless calendar_book_appointment succeeded for it. " +
  "If calendar tools are available, do not hand the pick to the team: call calendar_book_appointment for the picked time yourself. " +
  "If calendar_book_appointment succeeded for that time in this conversation with a real event (not detail booking_link_created and not setmore_link_only), confirm it as booked, naming THAT exact time and its timezone. A booking link is not a booking: send the link and do not say it is confirmed. " +
  "A booking that failed is a genuine failure, not a pick: do not hand it to the team as if it were still unbooked; " +
  "say that time is no longer available and re-check with calendar_find_slots before offering another option. " +
  "Do not offer other times on a pick that is still waiting for the team. " +
  "After a genuine failure, offer only slots calendar_find_slots returned, " +
  "do not re-ask an intake question, and do not greet or introduce yourself again.";

/**
 * Times carry timezones, always (KYP, Jul 20 2026): a "3:00 PM"
 * confirmation with no timezone went to a Mountain-time lead about an
 * Eastern-time call the same morning another lead had to ask "What time
 * zone is that?", so timezone-less times plausibly cause the very no-shows
 * the confirmations exist to prevent. Injected on every SMS turn, customer
 * AND staff (the staff assistant composes outbound customer texts on the
 * owner's behalf).
 *
 * The unknown-zone carve-out is the missing-timezone case (PR #2205):
 * "always name the timezone, never a bare clock" otherwise pushes the
 * model to invent a zone when none was given. SMS_UNKNOWN_TIMEZONE_LINE
 * is the explicit fact, injected only when the business timezone is
 * missing; this sentence is the same rule inside the always-on line so
 * the two cannot contradict each other.
 */
export const SMS_TIMEZONE_LINE =
  "Times and timezones: whenever you tell anyone a clock time (an " +
  "appointment, a call, a deadline), always name the timezone; say " +
  '"2:00 PM Eastern", never a bare "2:00 PM". If you know the person is ' +
  "in a different timezone than the business, give the time in THEIR " +
  "timezone (named), optionally alongside the business's. Never assume " +
  "they share the business's timezone. If no timezone was given to you " +
  "anywhere in this prompt, do not invent one to satisfy this rule: " +
  "repeat the clock time without a zone. A booking that " +
  "calendar_book_appointment already succeeded for with a real event, not " +
  "a booking link, is still confirmed, without adding a zone you were not " +
  "given.";

/**
 * Explicit fact for a business with no usable timezone (PR #2205).
 * Injected on customer and staff SMS turns only when
 * usableBusinessTimezone(businesses.timezone) is null. The model does
 * not reliably notice that a zone is absent from the offered times, and
 * the UTC date-line fallback is a tool clock, not an appointment zone.
 * There is no contact timezone column on SMS contacts: "the texter's
 * timezone was not given" is this line's presence. A zone already named
 * in the conversation may still be repeated. It must not be guessed.
 * This line does not defer the booking. It is injected on every turn
 * with no timezone, including ones where calendar tools work and a
 * booking just succeeded (Bugbot and Loupe on PR #2205). The
 * team-confirm move stays in SMS_BOOKING_PICK_LINE, and only when
 * calendar tools are unavailable.
 */
export const SMS_UNKNOWN_TIMEZONE_LINE =
  "Timezone unknown: this business has no timezone on file, and you were " +
  "not given this texter's timezone. Do not guess a timezone, and do not " +
  "treat the clock in the date line as the appointment's timezone. You " +
  "may repeat a clock time without adding a zone. If " +
  "calendar_book_appointment succeeded with a real event, not a booking " +
  "link, confirm that booking without inventing a zone. Do not hand the " +
  "booking to the team because the " +
  "timezone is missing: the team-confirm move applies only when calendar " +
  "tools are unavailable or no calendar is connected.";

/**
 * Promised timing must still be ahead (Amy Laidlaw / Kolton Bottolfson,
 * 2026-07-31): at 8:03 PM, with a correct "Friday, July 31, 8:03 PM MST"
 * date line in the prompt, the assistant told a lead "someone will reach
 * out ... between 10 AM and 2 PM Arizona time today" (a window six hours
 * gone) and told the team the lead "is available today between 10am-2pm
 * MST" when the lead had said "anytime from 10am-2pm", a recurring daily
 * window. Donna Robinson's alert the same day hedged "tomorrow (Friday,
 * July 31 or Saturday, August 1)" sent ON Friday Jul 31. The voice surface
 * has carried this rule since PR #613's era (system-instruction.ts "never
 * say today or tomorrow unless the current date line proves it"); SMS had
 * nothing. Injected on every SMS turn, customer AND staff (staff ask the
 * assistant to compose outbound customer texts with timing in them).
 */
export const SMS_TIME_HONESTY_LINE =
  "Timing honesty: before naming a day for anything (a follow-up, a call, " +
  "an appointment, or a team notification you write), check the current " +
  'date/time line. Never say "today" about a time window that has already ' +
  "passed for today; name the next day it actually applies, with the " +
  'weekday. Resolve "tomorrow" from the current date line and name ONE ' +
  'day, never a hedge like "Friday or Saturday". When someone states ' +
  'recurring availability ("anytime 10am-2pm"), relay it as recurring ' +
  '("daily 10am-2pm"), never as a single day. Promising immediate ' +
  'follow-up ("shortly", "right away") is always fine.';

/**
 * Staff-turn pointer at the notification-settings tool (KYP, Jul 20 2026:
 * James texted "let me know when clients text back" and the assistant
 * PROMISED alerts no feature backed, an empty promise until an operator
 * flipped the toggle by hand). Staff preamble only: the tool itself is
 * enable-only on the SMS surface, and this line keeps the model from
 * promising instead of acting.
 */
export const SMS_STAFF_NOTIFICATION_SETTINGS_LINE =
  "Notification settings: when this teammate asks to be alerted or notified " +
  "about something (e.g. told the moment clients text back), call " +
  "update_notification_preferences to turn the matching alert ON; never " +
  "just promise alerts, and never claim a setting changed unless the tool " +
  "succeeded this conversation. Over text you can only turn alerts ON; " +
  "turning alerts off or changing the alert phone/email is done from the " +
  "dashboard under Settings, then Notifications.";

/**
 * Staff-turn honesty about lead claims (Amy Laidlaw / Jason Lane, 2026-08-31
 * and 2026-08-29): Jason replied "*1, Kimberly" copying the reminder's
 * asterisks, the claim parser missed it, and the staff coworker said he
 * could take the lead without assigning anyone. Team SMS has no claim tool
 * (owner SMS is the platform engine; team SMS is Rowboat with this
 * preamble). Never promise a claim. Point them at the digit reply.
 */
export const SMS_STAFF_CLAIM_LINE =
  "Lead claims: you cannot assign a lead to this teammate. Never say a " +
  "lead is theirs, that they can take it, or that you updated anything on " +
  "it. Claims happen only when they reply 1 (or 1, the lead's first name) " +
  "to the offer text. If they ask to take a lead, tell them that exact " +
  "reply. If they already sent 1 and it did not take, tell them to send " +
  "1 or 1, the name again, with nothing else around the digit.";

/**
 * Owner SMS fallback persona (Amy Laidlaw, Oct 2026). Appended only when
 * the platform engine did not finish the owner's turn and Rowboat is
 * answering instead. That persona cannot change automations, preferences,
 * or records, and it was telling owners it had. The text is queued for
 * the next platform turn; this block forbids claiming the work is done.
 */
export const OWNER_SMS_FALLBACK_PREAMBLE =
  "BACKUP PATH. You are answering because the platform coworker did not finish this turn. " +
  "You cannot make a change, save a change, set a preference, or record anything. " +
  "Never say you did. Never say you updated, saved, set, or recorded something. " +
  "If they asked you to change, save, set, or record anything, tell them you have passed " +
  "the request on and that it will be handled. Do not describe it as done.";

/**
 * Conversation quality (from tenant feedback: repeated acknowledgements
 * and re-asking for a name the lead already gave; Derek's thread also hit
 * the verbatim-repetition failure this guards): reuse what is known, vary
 * the phrasing. Customer path only; staff chat has no intake.
 */
export const SMS_CONVERSATION_QUALITY_LINE =
  "Conversation quality: never ask for information you already have " +
  "from this conversation or the customer profile (their name, phone, " +
  "email, or details they've shared); reuse it, including when booking " +
  "an appointment. When you do use their name, use their FIRST name " +
  "only, capitalized normally even if it was stored lowercase, never " +
  "their full name, and use it SPARINGLY: most replies need no name at " +
  "all. " +
  GREETING_NAME_PROMPT_LINE +
  " Vary your acknowledgements instead of repeating the same phrase, " +
  "and make each reply reflect what the texter just said rather than " +
  "restating your previous message.";

/**
 * Punctuation: em dashes are banned platform-wide (README "Writing rule:
 * NO EM DASHES"), including AI-generated text on every surface. Injected
 * on every AI worker/model prompt (SMS, dashboard/owner chat, messenger,
 * webchat; the voice bridge and blog composers carry lockstep copies).
 * Deliberately written without the literal character so the guarded
 * prompt modules stay em-dash-free themselves.
 */
export const NO_EM_DASH_PROMPT_LINE =
  "Punctuation: never use an em dash in anything you write. Use a comma, " +
  "a period, or a colon instead.";

/**
 * Spelling: American English, and specifically "inquiry" (Amy Laidlaw,
 * 2026-08-28). Amy's follow-up cadence was opening calls by naming the
 * lead's source site with the British spelling of inquiry, which reads as a
 * typo to an Arizona homeowner. It came from two places at once: the seeded
 * flow copy that literally told the model to say it (healed by
 * scripts/oneshot/heal-inquiry-spelling.ts) and the models' own drift on the
 * turns no template scripts. Fixing the copy alone leaves the second source
 * open, so the instruction rides every AI worker/model prompt the same way
 * NO_EM_DASH_PROMPT_LINE does (SMS, dashboard/owner chat, Slack, messenger,
 * webchat, AiFlow extraction; the voice bridge and the document agents carry
 * lockstep copies). AiFlow extraction takes
 * US_SPELLING_PROMPT_LINE_EXTRACTION instead, for the measured reason on that
 * constant.
 *
 * The banned spelling appears nowhere in this file except the explicit
 * "Never write" clause below, which tests/inquiry-spelling.test.ts strips as a
 * single contiguous literal before scanning. Keep that clause on one source
 * line so the strip keeps working.
 */
/**
 * The spelling rule for surfaces that EXTRACT rather than compose.
 *
 * Two differences from the full line below, both measured rather than
 * reasoned: it drops the trailing list of other British spellings, and it
 * says out loud that it governs spelling only. Scored on the live model, 10
 * samples per cell, against the Clever group intro that caused the Jul 2026
 * "Hi Amy" incident (tests/e2e/clever-seller-name.e2e.test.ts):
 *
 *   line on the extraction prompt   L1 seller   L3 retry hint   wrote British
 *   ------------------------------  ----------  --------------  ------------
 *   none at all (pre-#1701)          10/10       10/10           10/10  BAD
 *   the full line (#1701, shipped)    2/10       10/10            0/10  BAD
 *   full line + the scope clause      0/10       10/10            0/10  BAD
 *   inquiry clause only               10/10        3/8            0/10  BAD
 *   THIS: inquiry clause + scope      10/10       10/10            0/10
 *
 * L1 is the flow's vague original field description, L3 the worker's
 * self-name retry hint; both must hold, because L1 is what the live flows ran
 * on when the incident happened and L3 is the fallback that caught it.
 *
 * Read the failures, not just the winner. The word list alone costs the
 * person-role disambiguation instruction its grip and the extractor answers
 * "Amy", our own agent. Removing the list but not scoping the rule fixes that
 * and breaks the retry hint instead, which starts returning "" (the hint and
 * a bare "write in American English" together read as licence to compose, and
 * an extractor that composes stops answering). Only both edits together hold
 * all three. Reordering the lines was tried first and scored 0/8.
 *
 * See [[feedback_score_prompt_changes_against_outcomes]]: three of the four
 * losing candidates above were changes I could argue for in detail.
 */
export const US_SPELLING_PROMPT_LINE_EXTRACTION =
  "Spelling: write in American English. " +
  "Never write enquiry, enquiries, or enquire; " +
  "the American spellings are inquiry, inquiries, and inquire. " +
  "This governs spelling only, never which value you choose.";

export const US_SPELLING_PROMPT_LINE =
  "Spelling: write in American English. " +
  "Never write enquiry, enquiries, or enquire; " +
  "the American spellings are inquiry, inquiries, and inquire. " +
  "The same goes for other British spellings: write canceled, scheduling, " +
  "organize, recognize, apologize, neighbor, center, favorite, and " +
  "traveling.";

/**
 * Signup next step: when the business saved a signup link on its lead
 * follow-up cadence, a lead asking what the business does (or how to get
 * started) gets an answer that points at the signup link as the next step,
 * instead of an answer with nowhere to go. Null when no link is saved, so
 * the preamble stays byte-identical for every other tenant.
 */
export function signupNextStepLine(signupUrl: string | null | undefined): string | null {
  const link = (signupUrl ?? "").trim();
  if (!link) return null;
  return (
    "Next step: when the texter asks what this business does, or how to get " +
    "started, answer from what you know and point them at the signup link as " +
    `the next step: ${link}. Do not paste the link on an unrelated turn.`
  );
}
