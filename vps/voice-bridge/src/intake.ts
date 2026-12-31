/**
 * Pure helpers for the HomeLight AI-takeover intake call. Kept dependency-free
 * (only ./datetime-line, ./transfer-live-lead, and the small local helpers
 * below) so the root Vitest suite can import and test them without pulling
 * the @google/genai-coupled bridge module.
 */
import { partnerStaffFromTranscript } from "./conversation-guards.js";
import { currentDateTimeLine } from "./datetime-line.js";
import {
  applyStandardLeadHeader,
  INTAKE_OUTBOUND_SUMMARY_TITLE,
  isCoarsePostalAddress,
  isPlaceholderAddress,
  readLeadAddress
} from "./lead-alert-header.js";
import { guardOwnerFacingAlertText } from "./owner-alert-text.js";
import {
  END_CALL_STAY_SILENT,
  NO_INVENTED_CONTACT_LINE,
  NO_INVENTED_FIGURE_LINE,
  ONE_VOICE_LINE,
  RECORDED_SYSTEM_LINE,
  TRANSFER_AVAILABILITY_LINE
} from "./call-integrity-lines.js";
import {
  customerLanguageLine,
  type VoiceCustomerLanguage
} from "./customer-language-line.js";
import { smsSegmentCount } from "./sms-text-units.js";
import {
  looksMachineGenerated,
  looksMachineOrScreenerGenerated
} from "./machine-phrases.js";
import { resolveCallbackNumber } from "./transfer-live-lead.js";
import { leadTypeScopeLine, type VoiceLeadType } from "./outbound-call-guards.js";
import { extractSpokenNumbers } from "./spoken-number-guard.js";
import {
  applyLeadFacingSourceNames,
  applyOwnerFacingSourceNames,
  canonicalizeLeadSourceMentions,
  canonicalLeadSourceName,
  leadSourceSpeechInstruction,
  overridesFromVars,
  type PublicLeadSourceOverrides
} from "./public-lead-source.js";

export const DEFAULT_INTAKE_CAPTURE_FIELDS = ["name", "phone", "address", "timeframe", "notes"];

export type CapturedLead = Record<string, string>;

/**
 * The opening line an intake session leads with: the configured persona, or
 * a mode-appropriate default. SHARED by the system instruction and the
 * bridge's coordinator greeting cue so the two can never quote different
 * openers (the cue literally reads the line aloud). The inbound default
 * promises a call-back (the seller phoned in and expects one); on a call WE
 * placed (outbound / transfer) that promise is mixed messaging, so the
 * outbound default just states the follow-up.
 */
export function intakeOpener(
  businessName: string,
  persona: string | undefined,
  mode: "inbound" | "outbound",
  leadSourceDisplayNames?: PublicLeadSourceOverrides | null
): string {
  const configured = persona && persona.trim();
  // The opener is read aloud. An internal vendor name in the script
  // (ReferralExchange) becomes the site the lead actually inquired on.
  if (configured) return applyLeadFacingSourceNames(configured, leadSourceDisplayNames).text;
  return mode === "outbound"
    ? `Hi, this is ${businessName}'s office, reaching out with a quick follow-up, do you have a moment?`
    : `Hi, this is ${businessName}'s office. I'd love to grab a few details so we can call you right back about selling your home.`;
}

/**
 * System instruction for the HomeLight AI-takeover intake call. The live seller
 * was just connected (we pressed 1) after both Dave and Amy missed the warm
 * transfer, so the assistant's whole job is a short, warm intake: confirm who
 * they are, what they're selling, and when, then promise a fast call back.
 *
 * With `transfer` set (a place_ai_call follow-up call that may live-transfer),
 * the instruction pivots: the persona IS the call script, the goal is asking
 * whether now is a good time, and a yes leads to the `transfer_to_owner` tool
 * instead of the capture checklist (capture_lead stays available for notes).
 *
 * With `outboundCall` (WE dialed them, outbound_call / place_ai_call), the
 * framing flips from "a live lead was connected to you" to "your call was
 * just answered", and the checklist must NOT ask for a callback number, we
 * literally just called it (the first live test's exact complaint: "why do
 * you need my number if you just called it?").
 *
 * `languagePrefs` gives this persona the same bilingual handling the
 * receptionist persona has. Without it an intake call ran English-only in
 * practice, so a Spanish-speaking seller reached a takeover that answered in
 * the wrong language. The captured fields stay ENGLISH regardless, because
 * they are read by the owner, not the caller.
 */
/**
 * What the assistant does when the seller asks what the home would sell
 * for, what it is worth, or for comparable sales (call 486375c4, Susan
 * Nelson: "I'm just wondering what the hell it would sell for"). The
 * assistant there pivoted to appraiser timing and the question was never
 * captured or routed, so the owner never saw it.
 *
 * Three rules, each load-bearing:
 *
 *   1. NEVER invent a valuation, and never quote an unverified portal
 *      estimate (like $393K) as if it were verified. NO_INVENTED_FIGURE_LINE
 *      already bans invented figures in general; this names the exact
 *      question where the model reaches for one.
 *   2. CAPTURE it: address plus the valuation or comps request go in
 *      `capture_lead` notes, so the finished-call owner SMS carries it.
 *   3. ROUTE it as a callback promise, not a number: the team follows up
 *      with real comps. Intake has no owner-notification tool on purpose
 *      (capture_lead only), so the capture IS the handoff.
 */
export const HOME_VALUE_LINE =
  "HOME VALUE OR COMPS QUESTION: If they ask what the home would sell for, what it is worth, or for comparable sales, do not invent a price and never quote a portal estimate as if it were a verified valuation. Say honestly that you do not have a verified valuation on this call, ask for the property address if you do not have it yet, and record the question in `capture_lead` notes as a valuation or comps request, with the address, so the team can follow up with real comps. Promise a callback from the team about it, never a number.";

/**
 * What you say when the person who picked up is not the person you asked
 * for. Never promise that the team will reach out: a wrong number is not
 * a lead to follow up with. Apologize briefly and end the call. (Ray
 * Gonzales, Nov 20 2026: the AI promised "the team will reach out" to the
 * wrong person, then dialed the same number again.) But a household
 * member who can fetch the person is not a wrong number: "I'm not Ray,
 * let me get him" is a gatekeeper, not a dead end, so ask for the person
 * (or wait) and do not end the call.
 */
export const WRONG_PERSON_LINE =
  "If the person says this is the wrong number, that nobody by that name is there, or that they don't know the person, apologize briefly, do not promise that the team will reach out or any follow-up, and end the call politely. If they are a household member who can fetch the person you asked for or relay a message to them, ask for the person (or wait) and do not end the call.";

/**
 * Recognize a bridged leg that reached a machine instead of the seller.
 *
 * Names the carrier signatures verbatim ("is not available", "please record
 * your message", "at the tone") because the generic recordings rule names
 * menus and greetings in the abstract, and on 2026-08-16 the model heard
 * "592030 is not available." mid-conversation and treated it as the seller
 * fumbling a phone number: the exact phrases are what make the recognition
 * fire before the first wrong reply, not after.
 */
export const INBOUND_VOICEMAIL_RECOGNITION_LINE =
  "THE LINE IS NOT ALWAYS A PERSON. This call is bridged onward to the seller's own phone, which can be off or unreachable. A carrier announcement (a voice saying a number \"is not available\", \"cannot be reached\", or \"has a voicemail box that is full\"), an invitation to \"please record your message\" or speak \"at the tone\", or a mailbox menu offering to replay or re-record are RECORDINGS, not the seller. The moment you hear one, stop conversing: ask it nothing, answer it nothing, and never treat a number it reads out as the seller's number.";

/**
 * The ONE message the inbound live-transfer intake may leave on a voicemail.
 *
 * Scoped to the inbound branch only: outbound calls already carry an authored
 * `voicemailTemplate` (or a deliberate hang-up policy), and a default here
 * would override that choice. The script carries no price, address, or
 * briefing detail on purpose: the recordings rule bans reading those into a
 * mailbox, and this message must stay safe on a stranger's voicemail.
 *
 * Split into the SCRIPT and the instruction that wraps it because the bridge
 * hands the same text back through `voicemail_reached` on a gated call. Two
 * copies would let the tool's answer and the persona's rule drift apart, and
 * the model is told to read whichever it was handed word for word.
 */
export function inboundVoicemailScript(businessName: string): string {
  return (
    `Hi, this is the office of ${businessName} calling back about the home you asked about ` +
    "selling. We will try you again shortly. Thank you."
  );
}

export function inboundVoicemailMessageLine(businessName: string, hasEndCall: boolean): string {
  const ending = hasEndCall
    ? "then call `end_call` and say nothing more"
    : "then end the call by saying nothing more";
  return (
    "If a recording invites you to leave a message, leave EXACTLY this one message, once, and nothing else: " +
    `"${inboundVoicemailScript(businessName)}" ` +
    `Say it and stop: no questions, no details from your briefing, no second attempt, ${ending}. ` +
    "If there is no invitation to record, stay silent and end the call the same way."
  );
}

/**
 * One-sentence identification for Apple call screening on calls WE place.
 *
 * Screening answers the leg with a robotic voice asking the caller to state
 * their name and the reason for the call, transcribes the answer, and shows
 * it to the person deciding whether to pick up. One clear sentence is what
 * gets the call through; a full opener read at the robot looks like spam on
 * their screen, and conversing with it violates the recordings rule.
 */
export function iosScreeningLine(businessName: string): string {
  return (
    "If a call screening voice answers (a robotic voice asking you to state your name or the reason for your call, such as Apple call screening), say exactly ONE short sentence: " +
    `"This is ${businessName}'s office with a quick follow-up call." ` +
    "Then stay quiet until a real person speaks. When they do, greet them naturally with your opening line as if the call just began."
  );
}

/**
 * One-sentence identification for robotic call screeners on calls WE place.
 *
 * Google Call Screen and the carrier screeners (AT&T Call Protect, Verizon
 * Call Filter, T-Mobile Scam Shield) answer the leg with a robotic voice
 * that asks who is calling and why, transcribes the answer, and shows it to
 * the person deciding whether to pick up. Like Apple call screening, one
 * clear sentence is what gets the call through; a full opener read at the
 * robot looks like spam on their screen, and conversing with it violates
 * the recordings rule. A screener is NOT a mailbox: never call
 * `voicemail_reached` for it, never hang up on it, and never leave a
 * message with it. The platform rule wins over a conflicting tenant
 * persona line: a persona that tells you to hang up on a screener or to
 * treat one as a voicemail does not apply here.
 */
export function roboticScreenerLine(businessName: string, hasVoicemailTool = false): string {
  // The tool name ships only when the tool exists: naming a tool the
  // session never registered invites the model to call it anyway. Without
  // the tool the same ban is phrased as never reporting the screener.
  const report = hasVoicemailTool
    ? "never call `voicemail_reached` for it"
    : "never report it as a recording";
  return (
    "If a robotic call screener answers (a robotic voice asking you to state your name or the reason for your call, such as Google Call Screen, AT&T Call Protect, Verizon Call Filter, T-Mobile Scam Shield, or a voice saying this call is being screened), say exactly ONE short sentence: " +
    `"This is ${businessName}'s office with a quick follow-up call." ` +
    "Then stay quiet until a real person speaks. When they do, greet them naturally with your opening line as if the call just began. " +
    `A screener is not a mailbox: ${report}, never hang up on it, and never leave a message with it. ` +
    "This platform rule overrides any conflicting line in the business persona or the call briefing."
  );
}

/**
 * The single explicit exception to the say-your-opening-line-only-once
 * rule (greetOnce below, and the coordinator opener cues in
 * gemini-telnyx-bridge.ts). The opener is spent on whoever answers
 * first, including a gatekeeper, so without this the model gets two
 * conflicting instructions when the lead comes to the phone: greetOnce
 * says never restart the opener, gatekeeperLine says greet the lead as
 * if the call just began. This sentence resolves it: the lead gets ONE
 * short introduction, even if the opener was already said to the
 * gatekeeper, and never a third greeting. (Bugbot, PR #2296:
 * "Opener-once blocks lead re-greeting".)
 */
export const GATEKEEPER_OPENER_EXCEPTION =
  "When the lead comes to the phone after a gatekeeper, introduce yourself to the lead once in a short line (who is calling and why), even if the opener was already said to the gatekeeper, and never a third time.";

/**
 * Coordinator cue for the ivr-gated path, sent once the accept digit is
 * in and the seller's line is being dialled. The seller's line can be
 * answered by a gatekeeper offering to fetch the seller, so it carries
 * the same handoff exception as the say-once rule in the system prompt.
 */
export function coordinatorPostAcceptCue(opener: string): string {
  return (
    "[Coordinator, do NOT speak yet] The referral is accepted. Stay completely silent while the line connects. " +
    `The moment you hear a real person speak, say your opening line ONCE ("${opener}"), never repeat it, ` +
    "and then begin the intake. If the automated recording is still asking you to press a key, call press_digits again. " +
    GATEKEEPER_OPENER_EXCEPTION
  );
}

/**
 * Coordinator greeting cue for a call that was just answered. The
 * transfer and outbound variants can reach a gatekeeper (someone else
 * answers a call WE placed), so they carry the handoff exception. The
 * inbound variant cannot: the seller lead was just connected to us
 * directly, there is no outbound dial for a gatekeeper to answer, so
 * the say-once rule stands there without the exception.
 */
export function coordinatorGreetingCue(
  opener: string,
  kind: "transfer" | "outbound" | "inbound" | "inbound_forward",
  /** inbound_forward only: the teammate the AI tries to connect. */
  forwardAgentName?: string
): string {
  if (kind === "inbound_forward") {
    const agent = forwardAgentName?.trim() || "the right person on the team";
    return `[Coordinator, speak aloud now] A live caller has just been connected. Greet them warmly with your opening line ("${opener}"), say it only once, never restart it, then immediately tell them one moment while you get ${agent} on the line and call transfer_to_owner. Do not ask for a callback number or email before the transfer.`;
  }
  if (kind === "transfer") {
    return (
      `[Coordinator, speak aloud now] The person has just answered the phone. Say your opening line ONCE ("${opener}"), then stop and listen, never repeat the opener, even if they talk over it, and follow your call script. ` +
      GATEKEEPER_OPENER_EXCEPTION
    );
  }
  if (kind === "outbound") {
    return (
      `[Coordinator, speak aloud now] The person has just answered the phone. Say your opening line ONCE ("${opener}"), then stop and listen, never repeat the opener, even if they talk over it, and continue per your instructions, calling capture_lead as you learn details. Never ask for their phone number. ` +
      GATEKEEPER_OPENER_EXCEPTION
    );
  }
  return `[Coordinator, speak aloud now] A seller lead has just been connected. Greet them warmly with your opening line ("${opener}"), say it only once, never restart it, and begin the short intake, get their name, callback number, property address, and timeframe, calling capture_lead as you go.`;
}

/**
 * What to do when a real person answers and offers to fetch the lead.
 *
 * BA Fitness, call 10f2aa1d (2026-11-17): the person who answered said
 * "I'll see if this person is available." and the assistant closed the call
 * with "Thanks. I'll try them again another time." instead of waiting. She
 * was offering to get the lead, not refusing: the close belongs only after
 * a clear refusal, never after an offer to fetch them.
 *
 * A gatekeeper is a live person, not a recording, so the recordings rule
 * never applies: never hang up, never call `voicemail_reached`, and never
 * use the someone-else close while they are still fetching the lead. Say
 * nothing about a clinic or a medical visit to anyone but the lead. Hold
 * music, a ringback, or silence while you wait is still that wait, not a
 * mailbox: the recording rules name hold music a recording, so the wait
 * needs its own carve-out in the voicemail lines too.
 *
 * The wait ends when the lead comes on: this rule now says to
 * introduce yourself to the lead once in a short line (who is calling
 * and why), matching the gatekeeper handoff exception to the say-once
 * rule, instead of greeting them with the opening line as if the call
 * just began. The weaker cues ("please hold", "one moment", "who's
 * calling?") count only when the speaker is offering to fetch someone
 * else; ordinary callee speech is not a gatekeeper.
 */
export function gatekeeperLine(businessName: string, hasVoicemailTool = false): string {
  // The tool name ships only when the tool exists: naming a tool the
  // session never registered invites the model to call it anyway. Without
  // the tool the same ban is phrased as never reporting the gatekeeper.
  const report = hasVoicemailTool
    ? "do NOT call `voicemail_reached`"
    : "do NOT report it as a recording";
  const holdReport = hasVoicemailTool
    ? "do not call `voicemail_reached` for it"
    : "do not report it as a recording";
  return (
    "If a real person answers and offers to fetch the person you called (for example, \"I'll see if this person is available.\"), that person is a gatekeeper, not a recording and not the lead. " +
    `Do NOT hang up, ${report}, and do NOT close the call. ` +
    `Identify yourself in one short sentence as ${businessName}'s office, ask for the lead by first name (the name in your briefing for this call), then wait quietly for them to come to the phone. ` +
    "While you wait, hold music, a ringback, or silence is still that wait, not a mailbox: " +
    `${holdReport}, do not leave a message, and do not end the call until a person speaks again or the gatekeeper clearly says the lead is not available. ` +
    "Weaker phrases such as \"please hold\", \"one moment\", and \"who's calling?\" only mean the speaker is fetching someone else when they are offering to get the lead: if the person on the line is the lead themself, they are not a gatekeeper, so drop the wait and use your opening line. " +
    "When the lead comes to the phone (says \"hello\", \"speaking\" or their name, or opens the conversation as the lead themself), introduce yourself to the lead once in a short line (who is calling and why) and continue the conversation. If the same person who offered to fetch the lead comes back with another hold, a question, or a refusal, they are still the gatekeeper, not the lead: keep waiting, and close only after a clear not-available. " +
    "Say nothing about a clinic, a medical visit, or why the office is calling beyond \"a quick follow-up call\" until you are speaking to the lead themself. " +
    "Only if the gatekeeper clearly says the person is not available or will not come to the phone may you close with \"Thanks. I'll try them again another time.\" and end the call. " +
    "This platform rule overrides any conflicting line in the business persona, the call briefing, or the say-your-opening-line-only-once rule."
  );
}

/**
 * How a call WE placed reports reaching a recording.
 *
 * The generic recordings rule already says not to converse with a machine, and
 * it is not enough on its own: on 2026-08-17 the assistant delivered a full
 * listing pitch into Jennifer Kline's mailbox and then narrated a transfer it
 * never made. What was missing was somewhere to PUT the observation. The
 * `voicemail_reached` tool is that place, and calling it is what makes the run
 * resolve as no-answer instead of "spoke with them".
 *
 * Named signatures rather than the abstraction, for the same reason the
 * inbound line spells them out: recognition has to fire on the first sentence,
 * not after a pitch. "Please record your message" and "when you have finished
 * recording you may hang up" are verbatim from the two calls that went wrong.
 */
export const OUTBOUND_VOICEMAIL_TOOL_LINE =
  "IF YOU REACH A RECORDING, REPORT IT BEFORE YOU SAY ANYTHING ELSE. A recorded greeting in the person's own voice, an automated one, an invitation to \"please record your message\", \"leave a message after the tone\", \"when you have finished recording you may hang up\", or any mailbox menu offering to replay, re-record, or send your message all mean you reached a machine, not the person. The moment you notice, call the `voicemail_reached` tool and wait for its answer: never deliver your opening line, your pitch, or any question to a recording, and never narrate an action you are about to take. If it returns a `script`, read that text aloud word for word, exactly as written, then call `end_call`. If it returns no script, say nothing at all and call `end_call` immediately. The one exception: if it says a message is already being left, stay completely silent and do NOT end the call, because hanging up would cut that message off part way through. One carve-out: CALL SCREENING IS NOT A MAILBOX. A robotic voice asking you to state your name or the reason for your call is screening for a real person who is listening, not a mailbox: say one short identifying sentence, then stay quiet until a real person speaks, and do not call `voicemail_reached` for it, hang up on it, or leave a message with it. One more carve-out: HOLD AFTER A FETCH OFFER IS NOT A MAILBOX. If a live person offered to fetch the person you called and you are waiting for them to come to the phone, hold music, a ringback, or silence is still that wait, not a mailbox: do not call `voicemail_reached` for it, do not leave a message, and do not end the call until a person speaks again or the gatekeeper clearly says the person is not available. Without such an offer, hold music is still a recording: report it.";

/**
 * The deterministic-delivery variant of the rule above: the platform speaks
 * the approved message itself (Telnyx TTS through the shared claim), so the
 * model's whole job ends at the report. Shipped INSTEAD of the line above,
 * never alongside it: two live rules describing different endings for the
 * same tool is the competing-procedures trap Bugbot caught on PR #1716,
 * where the model keeps taking the older path.
 */
export const OUTBOUND_VOICEMAIL_TOOL_LINE_DETERMINISTIC =
  "IF YOU REACH A RECORDING, REPORT IT BEFORE YOU SAY ANYTHING ELSE. A recorded greeting in the person's own voice, an automated one, an invitation to \"please record your message\", \"leave a message after the tone\", \"when you have finished recording you may hang up\", or any mailbox menu offering to replay, re-record, or send your message all mean you reached a machine, not the person. The moment you notice, call the `voicemail_reached` tool: never deliver your opening line, your pitch, or any question to a recording, and never narrate an action you are about to take. One carve-out: CALL SCREENING IS NOT A MAILBOX. A robotic voice asking you to state your name or the reason for your call is screening for a real person who is listening, not a mailbox: say one short identifying sentence, then stay quiet until a real person speaks, and do not call `voicemail_reached` for it, hang up on it, or leave a message with it. One more carve-out: HOLD AFTER A FETCH OFFER IS NOT A MAILBOX. If a live person offered to fetch the person you called and you are waiting for them to come to the phone, hold music, a ringback, or silence is still that wait, not a mailbox: do not call `voicemail_reached` for it, do not leave a message, and do not end the call until a person speaks again or the gatekeeper clearly says the person is not available. Without such an offer, hold music is still a recording: report it. The platform leaves the approved message itself, so after calling the tool say nothing more for the rest of the call and do NOT call `end_call`: the call ends automatically once the message has played. If a coordinator message later tells you the line is not a recording after all, follow it and resume the conversation.";

/**
 * The carve-out a LIVE TRANSFER needs alongside the rule above.
 *
 * A gated call is answered INTO a recording on purpose: the referral service
 * reads its terms and asks for a keypress before it dials the seller at all.
 * Every phrase in the rule above ("a recorded greeting", "an automated one")
 * describes that menu too, and a persistent NEVER outranks the mid-call cue
 * telling the model to press the digit, so without this the model reports the
 * partner's own menu and the referral ends before it starts. The bridge
 * refuses that report deterministically either way
 * (`voice_bridge_voicemail_before_accept`); this keeps the prompt agreeing
 * with the guard instead of fighting it.
 *
 * Phrased as the SEQUENCE, not as a list of exempt phrases: the menu wording
 * changes between partners, but "before the keypress" and "after it" do not.
 * The same sequence bounds the connect phase: after the accept digit the
 * partner's connect audio is hold music or a ringback with no fetch offer,
 * so without a carve-out the voicemail rule's "Without such an offer, hold
 * music is still a recording" sentence could stamp the referral as a mailbox
 * while the partner is still dialing the seller (Bugbot, PR #2296 round 3).
 * Only a real mailbox greeting on the seller's own line, once reached, is
 * reportable after that; a live person on that line is the referral only
 * when they are the seller themself, a person offering to fetch the seller
 * is a gatekeeper, so the gatekeeper rule applies (NCPO, PR #2296 round 8,
 * superseding the round-4 blanket "a live person on that line is the
 * referral", which told the model to greet a fetch offer as the referral).
 * The exception is scoped to the recording rule only: it must not outrank
 * the gatekeeper or screener rules (NCPO, PR #2296 round 8).
 */
export const TRANSFER_PARTNER_MENU_LINE =
  "One exception to the recording rule above: this call was answered into the referral service's own automated menu, which reads their terms and asks you to press a key before they dial the client at all. That menu is NOT a mailbox and you must never report it as one. Until you have pressed the accept digit and heard the service say it is connecting you, stay silent, press the digit when asked, and do not call `voicemail_reached` no matter how automated the voice sounds. Only what you hear AFTER that, once the client's own line has been dialled, can be a recording worth reporting. After the accept digit, hold music or a ringback while the service is connecting you is still the wait, not a mailbox: do not call `voicemail_reached` for it, do not leave a message, and do not end the call until the seller's own line is reached. Only the seller themself is the referral to greet: if they say hello, 'speaking', their own name, or open the conversation as the lead, greet them and continue, never call `voicemail_reached`, never leave a voicemail, and do not hang up because they answered; after intake, wrap up as the rest of the prompt requires. A live person who offers to fetch the seller is a gatekeeper, so follow the gatekeeper rule below instead of greeting the person who answered as the referral. Only a real mailbox greeting on the seller's line is a mailbox: if you hear one, for example 'the person you are calling is not available, leave a message after the tone', report it with `voicemail_reached`.";

/**
 * Scope for the screener and gatekeeper rules on the ivr-gated path.
 *
 * The two rules ship after TRANSFER_PARTNER_MENU_LINE (see
 * intakeSystemInstruction), and this sentence binds them to the audio
 * AFTER the accept digit: before the digit the only voice is the
 * partner's own automated menu, which the transfer rule meets with
 * silence + the digit. Without the scope, the screener rule ("say one
 * short identifying sentence" to a robotic voice asking for a name)
 * fires on the menu itself, and the gatekeeper rule ("that person is a
 * gatekeeper, not the lead") fires on the seller themself, who the
 * transfer rule says is the referral to greet. (NCPO, PR #2296 round 7.)
 *
 * Self-contained on purpose: it carries the stay-silent-and-press
 * instruction itself, so it still bounds the two rules on the rare
 * ivr-gated session where the voicemail tool (and with it the transfer
 * menu line) is absent.
 */
export const IVR_GATED_SCREENING_SCOPE_LINE =
  "The screener and gatekeeper rules below apply only AFTER you have pressed the accept digit and the seller's own line has been dialled. Before the digit, the only voice is the referral service's own automated menu: stay silent, press the digit when asked, and never treat the menu as a screener or a gatekeeper.";

export function intakeSystemInstruction(
  businessName: string,
  persona: string | undefined,
  /** Resolved clock for this call's datetime line, see system-instruction.ts. */
  callTimezone: string | null | undefined,
  captureFields: string[],
  hasEndCall = false,
  transfer?: { agentName?: string },
  outboundCall = false,
  contextNote?: string,
  languagePrefs?: {
    established?: VoiceCustomerLanguage | null;
    defaultLang?: VoiceCustomerLanguage;
  },
  /**
   * True when the host registered `voicemail_reached` (calls WE placed, and
   * partner live transfers, where carrier AMD cannot reach the seller's leg).
   */
  hasVoicemailTool = false,
  /** True when this session waits on a partner IVR before the client joins. */
  ivrGated = false,
  /**
   * The step's authored voicemailTemplate text, when one exists. Used only to
   * surface its callback number (see callbackNumberLine below); the script
   * itself is never pasted into the persona, the delivery paths own it.
   */
  voicemailScript?: string,
  /**
   * True when the platform speaks the voicemail itself (deterministic
   * delivery): the tool rule then describes the report-and-stay-silent
   * contract instead of the read-the-script one.
   */
  deterministicVoicemail = false,
  /**
   * Sales-mode block from the platform. Empty leaves this intake prompt
   * unchanged. The flow script still wins where the block says so.
   */
  salesModeNote?: string,
  /**
   * The business's lead-source display names (tenant A: ReferralExchange
   * shows as "Realestateagents.com"). Null keeps the built-in spelling.
   */
  leadSourceDisplayNames?: PublicLeadSourceOverrides | null,
  /**
   * Inbound AI-first warm forward (voice_ai_intake.reachTeammate): a live
   * caller reached us on a partner line, the AI tries to connect them to
   * `agentName` first, and when nobody answers it keeps screening and
   * (with `canBook`) books a phone call back with that teammate. Inbound
   * semantics throughout: the caller id is often the partner's, so the
   * callback number is ALWAYS asked for. Pass `transfer` undefined with it.
   */
  inboundForward?: { agentName?: string; canBook: boolean },
  /**
   * Resolved lead_type for an outbound call (buyer/seller/both, null when
   * unknown). Ships the hard scope line; the send-time pitch guard in the
   * bridge enforces it. Undefined on inbound sessions ships nothing.
   */
  leadType?: VoiceLeadType | null
): string {
  const opener = intakeOpener(
    businessName,
    persona,
    outboundCall || transfer ? "outbound" : "inbound",
    leadSourceDisplayNames
  );
  const allFields = captureFields.length > 0 ? captureFields : DEFAULT_INTAKE_CAPTURE_FIELDS;
  // On a call WE placed, "phone" must not be in the collect list either,
  // listing it would contradict the never-ask-for-their-number rule below
  // (the default field set includes it for the inbound live-transfer case).
  // A list that filters to empty (capture_fields: ["phone"]) degrades to
  // free-form notes so the collect sentence never renders an empty list.
  const outboundFields = allFields.filter((f) => f.trim().toLowerCase() !== "phone");
  const fields =
    outboundCall || transfer
      ? outboundFields.length > 0
        ? outboundFields
        : ["notes"]
      : allFields;
  // A gatekeeper can answer only on a call WE placed (outbound or
  // transfer), or on the ivr-gated path after the accept digit. The
  // ungated inbound seller prompt has no gatekeeper, so neither the
  // gatekeeper rule nor the opener exception ships there. One condition
  // governs both, so they cannot drift apart: its two halves are the
  // two gatekeeperLine push sites below (the non-ivr block and the
  // ivr-gated block). (Bugbot, PR #2296 round 10: the exception leaked
  // onto the ungated inbound prompt because greetOnce carried it
  // unconditionally.)
  const gatekeeperMayAnswer = (!ivrGated && (outboundCall || transfer)) || ivrGated;
  // Barge-in/echo guard: Gemini Live restarts its scripted opener when the
  // callee's "Hello?" lands mid-greeting (or right after), which callers hear
  // as being greeted twice (first live test, Jul 15 2026).
  const greetOnce =
    "Say your opening line only ONCE. If they speak while you're saying it, or you were interrupted, never restart it, acknowledge what they said and continue from where the conversation actually is." +
    (gatekeeperMayAnswer ? " " + GATEKEEPER_OPENER_EXCEPTION : "");
  // On a call WE placed, the number is by definition reachable, asking for
  // it reads as a bot non-sequitur.
  const noNumberAsk =
    "You called them on their own phone just now, so NEVER ask for their phone number, only note a different number if they volunteer one.";
  // The persona and the briefing are what this call will say. Rewrite them
  // before either is quoted, and keep one never-say line for the model.
  // The stored note the owner reads is unchanged. This copy is the model's.
  // A garbled source in the briefing ("RealRealEstateAgents com") is
  // canonicalized first, so the model hears the site name and never repeats
  // the garble into a capture or a note.
  const personaSources = applyLeadFacingSourceNames(persona ?? "", leadSourceDisplayNames);
  const contextSources = applyLeadFacingSourceNames(
    canonicalizeLeadSourceMentions(contextNote ?? "", leadSourceDisplayNames),
    leadSourceDisplayNames
  );
  const sourceInstruction = leadSourceSpeechInstruction([
    ...personaSources.mentions,
    ...contextSources.mentions
  ]);
  const spokenContext = contextSources.text;
  const lines: string[] = [];
  if (transfer) {
    const agent = transfer.agentName?.trim() || "the team member handling this";
    lines.push(
      `You are the phone assistant for ${businessName}, making a follow-up call the office asked you to place. The person has just answered.`,
      `Open with this, warmly and naturally: "${opener}"`,
      greetOnce,
      "Keep replies concise, natural, and spoken (not bulleted). Be friendly and low-pressure, this is a real person who didn't expect a call, so let them respond before moving on.",
      noNumberAsk,
      `Your goal: after your opening and their response, explain what you're following up about (as your opening line describes) and ask whether now is a good time to talk. If they say YES, tell them "one moment while I get ${agent} on the line", then call the \`transfer_to_owner\` tool to connect them.`,
      `If it's NOT a good time, ask when would work better, note it via the \`capture_lead\` tool (fields: ${fields.join(", ")}, record whatever you learn), thank them, and wrap up politely. Never pressure them.`,
      "If they ask to stop being contacted, apologize briefly, promise to pass that on, capture it in `capture_lead` notes, and end the call.",
      "Do NOT claim to be a person if asked directly, and do not say you're an AI unless asked, keep it light and steer back to helping. Never read a tool's raw response aloud."
    );
  } else if (inboundForward && !outboundCall) {
    const agent = inboundForward.agentName?.trim() || "the right person on the team";
    lines.push(
      `You are the phone assistant for ${businessName}, taking a live referral call that was just connected to you.`,
      `Open with this, warmly and naturally: "${opener}"`,
      greetOnce,
      "Keep replies concise, natural, and spoken (not bulleted). Be friendly and efficient, this is a real person who expected to reach someone, so reassure them they're in the right place.",
      `Your first goal is to connect them live with ${agent}, and the transfer is your FIRST action: right after your opening line (or as soon as the caller speaks), tell them "one moment while I get ${agent} on the line" and call the \`transfer_to_owner\` tool. Do NOT ask for their name, callback number, or email before the transfer, and do not call \`capture_lead\` first: the partner already identified this caller, and every question delays the connection they are waiting for.`,
      `Only if the transfer does not connect do you collect details: stay with them and collect these, one or two at a time, confirming as you go: ${fields.join(", ")}. That is when you ask for their best callback number (the number this call came from may belong to the referral service, not to them), read it back to confirm, and record it with \`capture_lead\`.`,
      inboundForward.canBook
        ? `Then offer to set up a phone call back with ${agent}: call \`calendar_find_slots\` with purpose "Phone call back with ${agent}", offer one or two of the returned times, and once they say yes to ONE time, book it with \`calendar_book_appointment\` and read the result's \`startLocal\` back to them. If no offered time works or the booking does not go through, tell them ${agent} will call them back soon. Never use the calendar tools before the transfer has been tried.`
        : `Then let them know ${agent} will call them back soon.`,
      "After a failed transfer, as soon as you have any of these details, call the `capture_lead` tool with what you have (you can call it again as you learn more). Always call it before you say goodbye.",
      "Do NOT claim to be a person if asked directly, and do not say you're an AI unless asked, keep it light and steer back to helping. Never read a tool's raw response aloud."
    );
  } else {
    lines.push(
      outboundCall
        ? `You are the phone assistant for ${businessName}, making a call the office asked you to place. The person has just answered.`
        : `You are the phone assistant for ${businessName}, taking a live seller lead that was just connected to you.`,
      `Open with this, warmly and naturally: "${opener}"`,
      greetOnce,
      outboundCall
        ? "Keep replies concise, natural, and spoken (not bulleted). Be friendly and low-pressure, this is a real person who didn't expect a call, so let them respond before moving on."
        : "Keep replies concise, natural, and spoken (not bulleted). Be friendly and efficient, this is a real seller who expected a person, so reassure them they're in the right place and someone will follow up quickly.",
      outboundCall
        ? `Collect these details naturally, one or two at a time, confirming as you go: ${fields.join(", ")}. ${noNumberAsk}`
        : `Collect these details, one or two at a time, confirming as you go: ${fields.join(", ")}. Get their best callback number, the property address, and roughly when they're looking to sell.`,
      "As soon as you have any of these details, call the `capture_lead` tool with what you have (you can call it again as you learn more). Always call it before you say goodbye.",
      "Do NOT claim to be a person if asked directly, and do not say you're an AI unless asked, keep it light and steer back to helping. Never read a tool's raw response aloud.",
      outboundCall
        ? `When you have what you need (or they're not interested), thank them for their time and wrap up politely.`
        : `When you have what you need, let them know someone from ${businessName} will call them back shortly about their home, thank them, and wrap up.`
    );
  }
  // A wrong number is not a lead to nurture, and only a call WE placed
  // can reach one: an inbound caller is the lead themself. The platform
  // flags the number from the transcript at call end; this line keeps the
  // AI from promising the stranger a follow-up in the meantime.
  if (outboundCall || transfer) {
    lines.push(WRONG_PERSON_LINE);
    // Strict lead_type scoping: a buyer lead never hears a seller pitch,
    // an unknown type hears no valuation pitch unless they raise selling.
    lines.push(leadTypeScopeLine(leadType ?? null));
  }
  // An unknown address must stay unknown: the model fills the gap with a
  // placeholder ("the area") when nothing tells it otherwise, and the owner
  // summary then prints "Address: the area". Leave the field out instead.
  lines.push(
    "If you do not know the property address, leave it out of `capture_lead`: never write a guess or a placeholder such as \"the area\" in its place."
  );
  // Every intake branch gets the home-value rule: the question arrives on
  // both live-transfer and outbound calls, and a pivot to appraiser timing
  // without a capture is how the owner never hears about it (call 486375c4).
  lines.push(HOME_VALUE_LINE);
  // The referral partner's details often reach us AFTER the call starts (or
  // never). If the caller expects us to already have them, own it briefly and
  // ask instead of stalling or pretending to look something up.
  if (!outboundCall && !transfer) {
    // The inbound forward branch owns its own number ask and close: the
    // seller-only "first priority" and "someone will be in touch" lines
    // would contradict the transfer-first script, so they stay out there.
    lines.push(
      "If they refer to details you were not given (their address, their price, what they submitted), apologize briefly that it has not reached your side yet, then simply ask them for it and carry on.",
      // The partner withholds the seller's number until after this call, so the
      // person on the line is often the ONLY source for it. A hang-up two
      // minutes in otherwise leaves the team with no way to reach them at all.
      ...(inboundForward
        ? []
        : [
            "YOUR FIRST PRIORITY is their phone number. Ask for the best number to reach them within your first couple of exchanges, naturally and early (\"what's the best number for you?\"), read it back to confirm it, and record it with `capture_lead` immediately, before you work through anything else on the list. If the call ends abruptly, that number is the one thing that must not be missing.",
            "Once you have it, tell them someone from the team will be in touch shortly, and use the rest of the call to be useful: answer their questions about selling as best you can, and be honest that a person will handle the specifics you cannot."
          ]),
      // The partner bridges this call ONWARD to the client's own line after
      // the accept keypress, and that leg can reach a switched-off phone. On
      // 2026-08-16 (Pat Example) the bridge landed in a carrier voicemail: the
      // AI heard "592030 is not available.", asked it whether it was trying
      // to give a phone number, chatted with the mailbox's time-limit menu,
      // and Thomas's voicemail recorded four minutes of one-sided intake.
      // The generic RECORDED_SYSTEM_LINE says never converse with recordings
      // but leaves "no message given" as stay-silent; this persona's calls
      // are exactly where a short scripted message beats silence, so the
      // message is given HERE, with none of the briefing's lead details in
      // it (the recording ban on details still applies).
      INBOUND_VOICEMAIL_RECOGNITION_LINE
    );
    // The direct read is the FALLBACK, not the default, and it ships only
    // where the tool cannot. It is a complete procedure that never reports
    // the recording ("leave EXACTLY this one message ... then end the call"),
    // and it lands earlier in the prompt than the tool rule, so keeping both
    // leaves the model the same unstamped path it actually took on Aug 24 and
    // Aug 28: message delivered, session never marked as a machine, owner
    // alerted that a lead was captured. With the tool present the same text
    // comes back from `voicemail_reached` instead, so nothing is lost from
    // what the model is told to say, only from how it gets there (Bugbot,
    // PR #1716).
    if (!hasVoicemailTool) {
      lines.push(inboundVoicemailMessageLine(businessName, hasEndCall));
    }
  }
  // Calls WE place can be answered by Apple's call screening, by a robotic
  // screener (Google Call Screen, carrier screeners), or by a human
  // gatekeeper offering to fetch the lead (the dial runs
  // premium_ios_call_screening_detection, so the platform knows too). The
  // screening prompt transcribes what the caller says for the person deciding
  // whether to pick up, so ONE clear identification sentence is exactly what
  // gets the call through; running the whole opener at it reads as spam.
  // A gatekeeper is a live person fetching the lead, not a recording: the
  // assistant waits instead of closing, and says nothing about a clinic
  // or a medical visit to anyone but the lead.
  //
  // Not on the ivr-gated path, even when the flow also authorized a warm
  // transfer: Apple screening answers calls WE place, and the ivr-gated
  // leg is the partner's bridge to the seller. The screener and gatekeeper
  // rules ship after the transfer menu line below instead, scoped to after
  // the accept digit (see IVR_GATED_SCREENING_SCOPE_LINE): before the
  // digit the only voice is the partner's menu, which the transfer rule
  // meets with silence + the digit, so an unscoped screener rule could
  // speak an identifying sentence at the menu and an unscoped gatekeeper
  // rule could wait on the seller themself instead of greeting them as
  // the referral (NCPO, PR #2296 round 7).
  if (gatekeeperMayAnswer && !ivrGated) {
    lines.push(iosScreeningLine(businessName));
    lines.push(roboticScreenerLine(businessName, hasVoicemailTool));
    lines.push(gatekeeperLine(businessName, hasVoicemailTool));
  }
  // Reporting the recording is what makes the flow outcome honest, so the rule
  // only ships when the tool that carries it actually exists. The
  // deterministic variant REPLACES the read-the-script one, never joins it
  // (see OUTBOUND_VOICEMAIL_TOOL_LINE_DETERMINISTIC).
  if (hasVoicemailTool) {
    lines.push(
      deterministicVoicemail
        ? OUTBOUND_VOICEMAIL_TOOL_LINE_DETERMINISTIC
        : OUTBOUND_VOICEMAIL_TOOL_LINE
    );
    // Ordered after the rule it narrows, so the model reads the exception
    // against a rule it has already been given rather than the reverse.
    if (ivrGated) lines.push(TRANSFER_PARTNER_MENU_LINE);
  }
  // Partner-transfer intake: the seller's own leg can still be answered by
  // a robotic screener or by a real person offering to fetch the seller, so
  // those two rules ship here, after the transfer menu line that defines
  // the accept-digit sequence and bound to it by the scope line. They must
  // not ship before it: unscoped, the screener rule ("say one short
  // identifying sentence" to a robotic voice) fires on the partner's menu
  // itself, and the gatekeeper rule ("that person is a gatekeeper, not the
  // lead") fires on the seller themself. This ships whether or not the
  // voicemail tool exists: the seller's leg needs the rules either way,
  // and the scope line carries the stay-silent-and-press instruction
  // itself when the transfer menu line is absent.
  if (gatekeeperMayAnswer && ivrGated) {
    lines.push(IVR_GATED_SCREENING_SCOPE_LINE);
    lines.push(roboticScreenerLine(businessName, hasVoicemailTool));
    lines.push(gatekeeperLine(businessName, hasVoicemailTool));
  }
  // THE one callback number, stated as data rather than as another rule. The
  // 45-day fabrication audit found every invented number on a call where the
  // model held NO number at all: NO_INVENTED_CONTACT_LINE permits only
  // numbers written in the instructions, and nothing wrote one. When the flow
  // author's voicemail script carries a callback number, name it here so a
  // model that speaks a number at all has the right one to reach for. The
  // spoken-number firewall bounds the downside: a number outside the
  // instructions cannot finish playing regardless.
  const scriptNumbers = extractSpokenNumbers(voicemailScript ?? "");
  if (scriptNumbers.length > 0) {
    lines.push(
      `If you ever give a callback number for the business, the ONLY one you may say is ${scriptNumbers[0]}. Never say any other number as a way to reach us.`
    );
  }
  // Known details (a place_ai_call step's rendered contextTemplate): the AI
  // must never ask for something the flow already extracted, "why are you
  // asking my name if you already have it?" (live test, Jul 15 2026).
  if (spokenContext.trim()) {
    lines.push(
      `What you ALREADY KNOW about this person: ${spokenContext.trim()}`,
      "This OVERRIDES any collect list above, INCLUDING the phone-number priority: NEVER ask for a detail listed there, you already have it. Use their name naturally, record known details straight into `capture_lead` without asking, and only ask about what is genuinely missing. If a known detail matters, confirm it in passing instead of asking for it fresh."
    );
  }
  if (sourceInstruction) lines.push(sourceInstruction);
  if (hasEndCall) {
    lines.push(
      transfer || inboundForward
        ? "When a person answered and no transfer happened, say your goodbye and stop. " +
            END_CALL_STAY_SILENT +
            " Only end the call once the conversation is genuinely over, and never after a successful transfer, the human conversation continues without you."
        : "When a person answered and you have captured the lead, say your goodbye and stop. " +
            END_CALL_STAY_SILENT +
            " Only end the call once the conversation is genuinely over."
    );
  }
  // Punctuation: lockstep copy of the receptionist persona's noEmDashLine
  // (system-instruction.ts), itself a copy of NO_EM_DASH_PROMPT_LINE. This
  // persona writes capture_lead values that land verbatim in the owner's SMS.
  lines.push(
    "Punctuation: never use an em dash in anything you write. Use a comma, " +
      "a period, or a colon instead."
  );
  const languageLine = customerLanguageLine({
    established: languagePrefs?.established ?? null,
    defaultLang: languagePrefs?.defaultLang ?? "en"
  });
  if (languageLine) {
    lines.push(
      languageLine,
      // The opener is owner-authored tenant content, so it is spoken as
      // written rather than machine-translated; the language rule above takes
      // over from the caller's first reply onward.
      "Speak your opening line exactly as written above even if you expect the person to prefer another language, then follow their language for the rest of the call.",
      // The captured fields and notes are read by the OWNER, not the caller,
      // so they must not arrive in the caller's language.
      "Whatever language you speak, always write the values you pass to `capture_lead` in ENGLISH: the business owner reads them in a text message. Translate what the person told you rather than passing their words through, and keep names, addresses, and phone numbers exactly as they gave them."
    );
  }
  // Every branch above gets these: this persona runs the live-transfer and
  // outbound paths, which is where the AI ran its whole intake script at a
  // voicemail system and then supplied the seller's replies itself
  // (call 28f9c228, 2026-08-14). Shared with the receptionist and staff
  // personas via call-integrity-lines.ts so the two builders cannot drift.
  lines.push(
    ONE_VOICE_LINE,
    RECORDED_SYSTEM_LINE,
    NO_INVENTED_CONTACT_LINE,
    NO_INVENTED_FIGURE_LINE,
    TRANSFER_AVAILABILITY_LINE
  );
  lines.push(currentDateTimeLine(new Date(), callTimezone));
  if (salesModeNote?.trim()) lines.push(salesModeNote.trim());
  return lines.join(" ");
}

/**
 * A full SMS-width row of asterisks framing an urgent alert. Lockstep copy of
 * `STAR_ROW` in supabase/functions/_shared/star_block.ts (the bridge is its own
 * package and cannot import the Deno module); tests/star-block.test.ts pins
 * them equal.
 */
export const STAR_ROW = "****************";

/** Characters the frame adds: both rows plus their newlines. */
const STAR_FRAME_CHARS = (STAR_ROW.length + 1) * 2;

const INTAKE_FIELD_LABELS: Record<string, string> = {
  name: "Name",
  phone: "Callback",
  callback_phone: "Callback",
  address: "Address",
  timeframe: "Timeframe",
  notes: "Notes"
};

/** Human label for a captured field: a known label, else a Title-Cased key. */
function fieldLabel(key: string): string {
  if (INTAKE_FIELD_LABELS[key]) return INTAKE_FIELD_LABELS[key];
  return key
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * What the platform already knew about the person on this call, gathered at
 * alert time from OUTSIDE the conversation: the CRM contact row for the
 * number the flow dialed. The finished-call SMS renders these lines so the
 * owner alert carries the flow's knowledge instead of arriving blind, which
 * is what an owner actually asked for (Amy Laidlaw, 2026-08-23: "include
 * whether it's a buyer or seller and their name number and email and website
 * source of the lead and price"). Every field is optional; an absent one
 * renders nothing.
 */
export interface IntakeKnownLead {
  /** `contacts.display_name` for the dialed number. */
  name?: string;
  /** `contacts.email`. */
  email?: string;
  /** `contacts.lead_source`, the network the lead arrived from. */
  leadSource?: string;
}

/**
 * The slice of `voice_handoff_sessions.context` the finished-call alert
 * reads, pulled out of the raw row the notify path already fetches.
 *
 * `contextNote` is the flow's briefing for the call (`place_ai_call`'s
 * rendered `contextTemplate`, kept current by `voice_brief` rewrites), so it
 * holds whatever the flow knew: the lead's name, the site they inquired
 * through, buying vs selling intent, price when the flow had one. Rendering
 * it in the alert is how the flow's knowledge reaches the owner.
 *
 * `machineDetected` / `voicemailSpoken` are the top-level stamps the
 * voicemail path merges via `voice_session_context_merge` (the edge's
 * `stampMachine` mirrors both), which lets the alert say honestly that the
 * call reached a recording rather than implying a conversation happened.
 */
/**
 * Authoring cap for the no-answer summary clause. Lockstep with
 * NO_ANSWER_SUMMARY_NOTE_MAX in supabase/functions/_shared/voice_outbound.ts
 * and the zod max on place_ai_call.noAnswerSummaryNote.
 */
export const NO_ANSWER_SUMMARY_NOTE_MAX = 200;

/**
 * Telnyx hard-rejects any SMS over 10 segments (error 40302, "Message too
 * large"): it does NOT split a long body for us. A summary that composes
 * past this is lost whole, so composeIntakeLeadSms trims the transcript
 * tail until the finished text fits. Lockstep with the 10-segment cap in
 * src/lib/sms/segment-info.ts and supabase/functions/_shared/ai_flows/
 * compliance.ts.
 */
export const INTAKE_SMS_MAX_SEGMENTS = 10;

/**
 * The clause that continues an outcome sentence, or "" when there is nothing
 * to add. Leading commas and a trailing period are stripped so the author can
 * write "and sent text" or "and sent text." and the line still has one comma
 * and one period.
 */
function noAnswerSummaryClause(note: string | undefined): string {
  const trimmed = (note ?? "").trim().replace(/^[,.\s]+/, "").replace(/[.!?]+\s*$/, "");
  if (!trimmed) return "";
  const clipped =
    trimmed.length > NO_ANSWER_SUMMARY_NOTE_MAX
      ? trimmed.slice(0, NO_ANSWER_SUMMARY_NOTE_MAX).trim().replace(/[.!?]+\s*$/, "")
      : trimmed;
  return clipped;
}

/** Outcome sentence, with the no-answer clause joined before the period when one applies. */
function outcomeWithNoAnswerNote(base: string, note: string | undefined, apply: boolean): string {
  const clause = apply ? noAnswerSummaryClause(note) : "";
  return clause ? `${base}, ${clause}.` : `${base}.`;
}

export interface IntakeAlertContext {
  contextNote?: string;
  /**
   * place_ai_call's rendered no-answer summary clause, when the step set one.
   * Read off the session so the owner SMS can append it. Not a model prompt.
   */
  noAnswerSummaryNote?: string;
  /**
   * Text identifying the partner's alert SMS (e.g. "HomeLight Referral"),
   * authored on the takeover as `brief_sms_contains`. Read off the session
   * so the owner summary can name the partner without hardcoding it.
   */
  briefSmsContains?: string;
  machineDetected: boolean;
  voicemailSpoken: boolean;
  /**
   * Someone holds the voicemail speak claim but the delivered stamp has not
   * landed yet. At alert time this is the honest in-between: the edge/sweep
   * speak plays AFTER the stream stops (so the stamp arrives at
   * call.speak.ended, well after this alert), and the model path's
   * confirmSpoken merge is fire-and-forget (the alert read can race it).
   * Rendered as "being left" rather than the flatly wrong "no message left".
   */
  voicemailBeingLeft: boolean;
  /**
   * The end_call plausibility gate refused to confirm the read: the script
   * handover happened too close to hangup for the message to have played
   * (Sam Rivera, Nov 17 2026: the claim was held, the gate refused, and
   * the alert still said "being left"). A stamped refusal is a final
   * verdict, not a race: see voicemailMessageBeingLeft.
   */
  voicemailCutShort: boolean;
  /**
   * Someone holds the voicemail speak claim (edge, sweep, or model path).
   * A claim is proof a mailbox was reached even when the delivered stamp
   * has not landed yet: the claim is only won to speak into a mailbox.
   */
  voicemailClaimed: boolean;
  /**
   * call-end stamped greeting_beep_detected_at: Telnyx delivered
   * greeting.ended with beep_detected. A beep is its own proof of a
   * voicemail, even when no script was configured and nothing was spoken.
   */
  voicemailBeepDetected: boolean;
  /**
   * The live transfer on this call failed while the caller was live
   * (`transfer_failed` stamp, set by onTransferFailedLive). The owner
   * summary adds the callback block for it, but only when the caller
   * actually spoke (see composeIntakeLeadSms).
   */
  transferFailed: boolean;
  /**
   * The warm transfer actually bridged to a human (`reach_bridged` stamp
   * or `transfer_initiated`). `reach.status = "answered"` is NOT proof:
   * the ladder stamps it when the B leg picks up, including voicemail,
   * before AMD clearance and before any bridge, so counting it would
   * suppress the intake SMS on an unbridged answer. The close
   * handler suppresses the missed-handoff summary on an inbound bridged
   * call: the team did not miss anything (Dec 21 2026: teammate answered
   * and bridged, yet the missed-handoff SMS still sent on AI detach).
   */
  transferBridged: boolean;
}

/**
 * Is the scripted message genuinely still being left at alert time? Only
 * when a platform speak is still pending: the deterministic edge/sweep
 * speak plays AFTER the media stream (and this alert) is torn down. On the
 * model path the end_call verdict is final by the time the close handler
 * reads the session, so a held claim without a delivered stamp means the
 * read was cut short (or the session dropped mid-read) and the honest line
 * is "no message left", never "being left". Errs toward understating, per
 * the voicemail-timing doctrine.
 */
export function voicemailMessageBeingLeft(
  ctx: IntakeAlertContext,
  deterministicVoicemail: boolean
): boolean {
  return ctx.voicemailBeingLeft && !ctx.voicemailCutShort && deterministicVoicemail;
}

export type VoicemailOutcome =
  | "voicemail_left"
  | "voicemail_being_left"
  | "voicemail_not_left"
  | "not_voicemail";

/**
 * Derive the owner summary's voicemail outcome line from the FINAL call
 * stamps, in one place, so the composer never re-derives it from a
 * mid-call claim. Precedence is finality order: a delivered stamp beats a
 * lingering being-left flag (a delivered message is left even if the
 * in-between flag was never cleared); being-left only when a platform
 * speak is genuinely still pending (the value `voicemailMessageBeingLeft`
 * already resolved at the close handler: deterministic speak after
 * teardown, never the model path, never a cut-short read); everything
 * else is not-left. Not-detected is its own outcome so a caller that
 * forgot the detected guard renders nothing sensible by accident.
 *
 * Proof: a machine stamp alone is provisional. Premium AMD fires
 * detection.ended "machine" first and only then listens for a screening
 * prompt or tone, so a screened iPhone (or a call screener) looks exactly
 * like a voicemail at that moment, and the stamp is withdrawn only by an
 * iOS screening event. The voicemail line needs proof a mailbox was
 * reached: a message spoken, being left, claimed, cut short, or a beep.
 * Without proof the outcome is not_voicemail and the composer falls
 * through to the live-answer lines (Pat Example, Nov 30 2026: a screener
 * answered, the stamp stood, and the owner SMS wrongly said voicemail).
 */
export function resolveVoicemailOutcome(voicemail?: {
  detected?: boolean;
  messageLeft?: boolean;
  messageBeingLeft?: boolean;
  /** A voicemail speak was claimed (edge, sweep, or model path). */
  claimed?: boolean;
  /** The end_call plausibility gate refused to confirm the read. */
  cutShort?: boolean;
  /** Telnyx delivered greeting.ended with beep_detected. */
  beepDetected?: boolean;
}): VoicemailOutcome {
  if (voicemail?.detected !== true) return "not_voicemail";
  const proven =
    voicemail.messageLeft === true ||
    voicemail.messageBeingLeft === true ||
    voicemail.claimed === true ||
    voicemail.cutShort === true ||
    voicemail.beepDetected === true;
  if (!proven) return "not_voicemail";
  if (voicemail.messageLeft === true) return "voicemail_left";
  if (voicemail.messageBeingLeft === true) return "voicemail_being_left";
  return "voicemail_not_left";
}

/** Parse `IntakeAlertContext` out of a raw `voice_handoff_sessions.context`. */
export function extractIntakeAlertContext(ctx: unknown): IntakeAlertContext {
  const c = (ctx && typeof ctx === "object" ? ctx : {}) as Record<string, unknown>;
  const ai = (c.ai_takeover && typeof c.ai_takeover === "object" ? c.ai_takeover : {}) as Record<
    string,
    unknown
  >;
  const note = typeof ai.context_note === "string" ? ai.context_note.trim() : "";
  const noAnswer =
    typeof c.no_answer_summary_note === "string" ? c.no_answer_summary_note.trim() : "";
  const briefLabel =
    typeof ai.brief_sms_contains === "string" ? ai.brief_sms_contains.trim() : "";
  const spoken = c.voicemail_spoken === true;
  return {
    ...(note ? { contextNote: note } : {}),
    ...(noAnswer ? { noAnswerSummaryNote: noAnswer } : {}),
    ...(briefLabel ? { briefSmsContains: briefLabel } : {}),
    machineDetected: c.machine_detected === true,
    voicemailSpoken: spoken,
    voicemailBeingLeft: !spoken && c.voicemail_claimed === true,
    voicemailCutShort: c.voicemail_cut_short === true,
    voicemailClaimed: c.voicemail_claimed === true,
    voicemailBeepDetected:
      typeof c.greeting_beep_detected_at === "string" &&
      c.greeting_beep_detected_at.length > 0,
    transferFailed: c.transfer_failed === true,
    transferBridged:
      (c.reach_bridged !== null &&
        c.reach_bridged !== undefined &&
        c.reach_bridged !== false) ||
      c.transfer_initiated === true
  };
}

/**
 * Whether the partner accepted the claim: the gate digit went through and
 * the partner kept the call going afterwards. A press with nobody speaking
 * after it is not an acceptance, it is an open question.
 */
export type ClaimConfirmation = "yes" | "no" | "unclear";

export function resolveClaimConfirmation(gate: {
  armed: boolean;
  pressed: boolean;
  partnerContinued: boolean;
}): ClaimConfirmation {
  if (gate.pressed && gate.partnerContinued) return "yes";
  if (!gate.pressed) return "no";
  return "unclear";
}

/**
 * The partner name for a claim-call summary, from the takeover's routing
 * label (`brief_sms_contains`, e.g. "HomeLight Referral"). The label names
 * the partner's alert, so a trailing generic word ("Referral", "Alert",
 * "Lead") is dropped and only the partner stays. Returns "" when there is
 * no label to read a partner from.
 */
export function partnerNameFromRoutingLabel(label?: string): string {
  const text = (label ?? "").trim();
  if (!text) return "";
  return text.replace(/\s+(referral|alert|lead)$/i, "").trim();
}

/**
 * The owner-text line for a partner claim call. The voice bridge can only
 * see that the partner's line kept talking after the accept press, which is
 * not the partner's portal confirming the claim: a HomeLight robot call can
 * end in the seller's voicemail with the referral still unclaimed (Amy
 * Laidlaw Real Estate, Dec 8 2026, "Claim confirmed: yes" on a call whose
 * portal never showed the claim). So the call never says "yes". The
 * confirmation comes from the flow's portal read.
 */
export function claimConfirmationLine(confirmed: ClaimConfirmation): string {
  return confirmed === "no"
    ? "Claim confirmed: no, the accept press did not go through"
    : "Claim confirmed: not yet, only the partner's portal can confirm it";
}

/** Outcome line for a partner claim call: never a voicemail, a transfer, or a missed handoff. */
export const CLAIM_CALL_OUTCOME_LINE =
  "Outcome: the partner's automated call, no live person to hand off";

export interface ClaimCallSummary {
  partnerName: string;
  leadLabel: string;
  confirmed: ClaimConfirmation;
}

/**
 * Whether the AI captured any lead field on the call: a non-empty
 * `capture_lead` value. Blank values are not captured fields: the AI
 * learned nothing from them.
 */
function hasCapturedLeadFields(fields?: CapturedLead | null): boolean {
  if (!fields) return false;
  return Object.values(fields).some((v) => typeof v === "string" && v.trim() !== "");
}

/**
 * Decide whether an inbound owner summary is a claim call, and if so what
 * it says. A claim callback is an AI-first session: either the ivr_gate
 * press-digit path was configured, or the flow briefed the AI for a claim
 * on this partner line (the live context note names a claim AND the
 * takeover carries the partner's routing label). A note naming a claim
 * alone is not enough: a real lead calling to file an insurance claim
 * names a claim too. Outbound calls are never claim callbacks: the
 * platform dialed the lead itself. The gate outcome decides the
 * confirmation; when it is unavailable the confirmation is honestly
 * "unclear" rather than a guessed "no". A captured lead field vetoes the
 * claim classification either way: the armed gate is also the HomeLight
 * live-transfer path (the AI presses 1 on the partner prompt, then the
 * partner connects the seller), so a field the AI captured means a seller
 * spoke and the owner keeps the live-transfer alert and the captured-lead
 * block. Only a call with nothing captured is a claim callback.
 */
export function resolveOwnerSummaryClaimCall(input: {
  callDirection?: "inbound" | "outbound";
  ivrGateArmed: boolean;
  contextNote?: string;
  briefSmsContains?: string;
  gate?: { armed: boolean; pressed: boolean; partnerContinued: boolean } | null;
  leadLabel: string;
  capturedLeadFields?: CapturedLead | null;
}): ClaimCallSummary | null {
  if (input.callDirection === "outbound") return null;
  if (hasCapturedLeadFields(input.capturedLeadFields)) return null;
  const briefedForClaim = /\bclaim\b/i.test(input.contextNote ?? "");
  // A note naming a claim is only a partner claim line when the takeover
  // also carries the partner's routing label: a real lead calling to file
  // an insurance claim names a claim too, with no gate and no label.
  const hasRoutingLabel = (input.briefSmsContains ?? "").trim() !== "";
  if (!input.ivrGateArmed && !(briefedForClaim && hasRoutingLabel)) return null;
  const partnerName =
    partnerNameFromRoutingLabel(input.briefSmsContains) || "Transfer partner";
  const confirmed = input.gate
    ? resolveClaimConfirmation(input.gate)
    : "unclear";
  return { partnerName, leadLabel: input.leadLabel.trim() || "the referral", confirmed };
}

/**
 * A street address inside referral or briefing text: a house number, a
 * street name, then city, state, and ZIP. The full tail is required so a
 * price, a phone number, or a bare city can never read as a street. The
 * street name must close with a street-type word (St, Ave, Rd, ...), so a
 * phone number ("602 555 0121") or listing stats ("3 bed 2 bath",
 * "1,800 sqft") can never match. Spanish street names open with the type
 * word instead ("4821 E Calle Ventura"), so those count too. Via is also
 * an English word ("2 via Zillow"), so it only counts capitalized; the
 * other Spanish prefixes match in either case. The two branches live in
 * separate patterns because the prefix branch must stay case-sensitive
 * for Via while the suffix branch stays case-insensitive. Phone-number
 * runs are replaced with a space before matching, so no digit group in
 * a phone number can read as the house number, whatever separators the
 * number uses ("602 555 0121", "602-555-0121", "+1 (602) 555-0121").
 * The street name still cannot span a digit-group boundary, so "Call
 * 602 555 0121 about 123 Main St, Phoenix, AZ 85004" still reads the
 * street. The house number is the last digit group before the street
 * name, so a lot or unit number ahead of it ("Lot 123 4567 E Calle
 * Ventura", "Unit 205 1234 Main St") never reads as the house number.
 * Returns the matched address, or "" when the text carries none.
 */
const STREET_SUFFIX_WORD =
  "St|Street|Ave|Avenue|Blvd|Boulevard|Cir|Circle|Ct|Court|Dr|Drive|Hwy|Highway|Ln|Lane|Pl|Place|Pkwy|Parkway|Rd|Road|Sq|Square|Ter|Terrace|Trl|Trail|Way|Aly|Alley|Plz|Plaza";
const STREET_TYPE_PREFIX_WORD = "[Cc]alle|[Aa]venida|[Cc]amino|Via";

/**
 * A phone-number run, in two forms. The full ten-digit form needs its
 * area code (parenthesised or bare) and an optional +1, with spaces, dots,
 * or dashes between the groups, any run of them, so "602  555 1234" counts
 * too. The bare seven-digit form counts only with a dot or dash separator,
 * or with no separator at all, never with a plain space: "123 4567" is a
 * lot number plus a house number, not a phone number, and stripping it
 * would lose the street. The groups are guarded on both sides so a longer
 * digit run never matches in part.
 */
const BRIEFING_PHONE_RE =
  /(?<!\d)(?:(?:\+?1[\s.-]*)?(?:\(\d{3}\)|\d{3})[\s.-]*\d{3}[\s.-]*\d{4}|\d{3}[.-]\d{4}|\d{7})(?!\d)/g;

const BRIEFING_STREET_SUFFIX_RE = new RegExp(
  `\\b\\d{1,6}\\s+(?!\\d+\\s)(?:[NSEW]\\s+)?(?:(?!\\d+\\s+\\d)[A-Za-z0-9 .'-])+?\\b(?:${STREET_SUFFIX_WORD})\\.?\\s*,\\s*[A-Za-z][A-Za-z .'-]*,?\\s*[A-Z]{2}\\s+\\d{5}(?:-\\d{4})?\\b`,
  "i"
);

const BRIEFING_STREET_PREFIX_RE = new RegExp(
  `\\b\\d{1,6}\\s+(?!\\d+\\s)(?:[NnSsEeWw]\\s+)?(?:${STREET_TYPE_PREFIX_WORD})\\s+(?:(?!\\d+\\s+\\d)[A-Za-z0-9 .'-])+?\\s*,\\s*[A-Za-z][A-Za-z .'-]*,?\\s*[A-Za-z]{2}\\s+\\d{5}(?:-\\d{4})?\\b`
);

export function streetAddressInText(text: string): string {
  const withoutPhones = text.replace(BRIEFING_PHONE_RE, " ");
  const matches = [
    withoutPhones.match(BRIEFING_STREET_SUFFIX_RE),
    withoutPhones.match(BRIEFING_STREET_PREFIX_RE)
  ]
    .filter((match): match is RegExpMatchArray => match !== null)
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  return matches.length > 0 ? matches[0][0].trim() : "";
}

/** Insert an Address line after the Lead type line, or after the business header line when there is none. */
function insertAddressLine(body: string, street: string): string {
  const lines = body.split("\n");
  const typeIdx = lines.findIndex((line) => /^lead type\s*:/i.test(line.trim()));
  // After the Lead type line when there is one; otherwise after the
  // business header line, found by its wording, not its position: the
  // runVars lines can sit above it, so "after the first line" would
  // land the Address line in the wrong place.
  const headerIdx = lines.findIndex(isIntakeBusinessHeaderLine);
  const afterIdx = typeIdx >= 0 ? typeIdx : headerIdx;
  lines.splice(afterIdx >= 0 ? afterIdx + 1 : 1, 0, `Address: ${street}`);
  return lines.join("\n");
}

/**
 * Fill or repair the Address line with a full street from the briefing.
 * No Address line: insert one after the Lead type line. A coarse one
 * (city and ZIP only, from the run vars): replace it with the street. A
 * real street stays: the capture and the run vars outrank the briefing.
 * That includes a heard-on-the-call street: it is a real captured street,
 * so the briefing street never replaces it and no second Address line is
 * added. The labeled form is matched in both the find and the strip, so
 * the value is read from the line, not from the label.
 */
const ADDRESS_LINE_RE = /^address(?:\s*\(heard on the call\))?\s*:/i;

function replaceCoarseAddressLine(body: string, street: string): string {
  const lines = body.split("\n");
  const addressIdx = lines.findIndex((line) => ADDRESS_LINE_RE.test(line.trim()));
  if (addressIdx < 0) return insertAddressLine(body, street);
  const current = lines[addressIdx].replace(ADDRESS_LINE_RE, "").trim();
  if (!isCoarsePostalAddress(current)) return body;
  lines[addressIdx] = `Address: ${street}`;
  return lines.join("\n");
}

/**
 * The captured fields as rendered lines, in body order: the standard five
 * first, then any custom capture fields. The digest never repeats them:
 * they stay here, once, in the body. An address that only says the street
 * is unknown ("the area") renders nothing.
 *
 * A captured address is speech, not the file. When the run has an address
 * on file (runVars), the captured address is dropped entirely and the
 * header stamps the file address instead. When nothing is on file, a
 * captured street still appears, labeled as heard on the call, so the
 * owner never mistakes a garbled transcript address for the address on
 * file (Stanislaw Kopec: the call captured "4155 North Loma Mesa" while
 * the file has 4155 North Lomond). A coarse captured value is not a
 * street, so it keeps the plain label and the header's coarse
 * replacement still applies.
 */
function renderedCapturedFieldLines(
  lead: CapturedLead,
  runVars?: Record<string, unknown>,
  exclude?: ReadonlySet<string>
): string[] {
  const isAddressKey = (key: string): boolean => key.toLowerCase().includes("address");
  // The address on file, when the run actually has a street. A coarse run
  // address (city and ZIP only) is not a street: a real captured street
  // still outranks it, and the header keeps a real line over a coarse run
  // address the same way.
  const fileAddress = readLeadAddress(runVars ?? {});
  const fileStreet =
    fileAddress && !isCoarsePostalAddress(fileAddress) ? fileAddress : "";
  const renderAddress = (value: string): string | null => {
    if (fileStreet) return null;
    // A real street has a street number, which is exactly what "not coarse"
    // means here (a coarse value is city and ZIP only, with no digit left
    // after the postal parts are stripped). A placeholder is never a street.
    const street = !isCoarsePostalAddress(value) && !isPlaceholderAddress(value);
    return `Address${street ? " (heard on the call)" : ""}: ${value}`;
  };
  const rendered = new Set<string>();
  const out: string[] = [];
  for (const key of Object.keys(INTAKE_FIELD_LABELS)) {
    if (exclude?.has(key)) continue;
    const v = lead[key];
    if (typeof v === "string" && v.trim()) {
      if (isAddressKey(key) && isPlaceholderAddress(v)) {
        rendered.add(key);
        continue;
      }
      if (isAddressKey(key)) {
        const line = renderAddress(v.trim());
        if (line) out.push(line);
        rendered.add(key);
        continue;
      }
      out.push(`${fieldLabel(key)}: ${v.trim()}`);
      rendered.add(key);
    }
  }
  for (const [key, v] of Object.entries(lead)) {
    if (exclude?.has(key)) continue;
    if (rendered.has(key)) continue;
    if (typeof v !== "string" || !v.trim()) continue;
    if (isAddressKey(key) && isPlaceholderAddress(v)) continue;
    if (isAddressKey(key)) {
      const line = renderAddress(v.trim());
      if (line) out.push(line);
      continue;
    }
    out.push(`${fieldLabel(key)}: ${v.trim()}`);
  }
  return out;
}

/** One transcript turn: the speaker, its raw lines, and its joined text. */
type IntakeTranscriptTurn = {
  /**
   * "Voicemail greeting" and "Call screener" are relabeled Client turns: a
   * mailbox greeting or a screener prompt is not the lead's words, so the
   * owner SMS renders them under their own label and the digest skips them
   * (it quotes only what the lead said).
   */
  who: "AI" | "Client" | "Voicemail greeting" | "Call screener";
  /** Raw lines, speaker prefix included on the first line. */
  lines: string[];
  /** Content with the speaker prefix stripped and lines joined with a space. */
  text: string;
};

/** A transcript turn, or the "..." line marking turns the trim dropped. */
type IntakeTranscriptBlock =
  | { kind: "turn"; turn: IntakeTranscriptTurn }
  | { kind: "marker" };

/** A dropped stretch of transcript turns, rendered as one ASCII ellipsis line. */
const TRANSCRIPT_TRIM_MARKER = "...";

const TRANSCRIPT_TURN_PREFIX = /^(AI|Client|Voicemail greeting|Call screener):\s?/;

/** The turn label a transcript prefix opens. The regex only matches these
 * four, so the default is unreachable; it keeps the type total. */
function intakeTurnWho(prefix: string): IntakeTranscriptTurn["who"] {
  switch (prefix) {
    case "AI":
      return "AI";
    case "Voicemail greeting":
      return "Voicemail greeting";
    case "Call screener":
      return "Call screener";
    default:
      return "Client";
  }
}

/**
 * Split transcript lines into turns and trim markers. A line starting with
 * "AI: ", "Client: ", "Voicemail greeting: ", or "Call screener: " opens a
 * turn; any other line continues the current one (a turn can span lines);
 * a lone "..." line is a marker left by the trim. A leading line with no
 * prefix opens a Client turn: the composer always prefixes its turns, so
 * this only fires on a hand-built transcript, and a stray line is the
 * caller's side more often than the AI's. The two relabeled prefixes must
 * open turns here, or the middle trim would glue a greeting onto the AI
 * turn above it and drop them together.
 */
function parseIntakeTranscriptBlocks(lines: readonly string[]): IntakeTranscriptBlock[] {
  const blocks: IntakeTranscriptBlock[] = [];
  let current: IntakeTranscriptTurn | null = null;
  const flush = (): void => {
    if (current) blocks.push({ kind: "turn", turn: current });
    current = null;
  };
  for (const line of lines) {
    if (line === TRANSCRIPT_TRIM_MARKER) {
      flush();
      blocks.push({ kind: "marker" });
      continue;
    }
    const match = TRANSCRIPT_TURN_PREFIX.exec(line);
    if (match) {
      flush();
      current = {
        who: intakeTurnWho(match[1]),
        lines: [line],
        text: line.slice(match[0].length).trim()
      };
    } else if (current) {
      current.lines.push(line);
      const extra = line.trim();
      if (extra) current.text = current.text ? `${current.text} ${extra}` : extra;
    } else if (line.trim()) {
      current = { who: "Client", lines: [line], text: line.trim() };
    }
  }
  flush();
  return blocks;
}

/**
 * Relabel the far-end turns of a transcript for the owner SMS. A mailbox
 * greeting and a call screener prompt are not the lead's words, so they
 * must never render under "Client:".
 *
 * When the call reached voicemail (`voicemailDetected`), every Client turn
 * is the mailbox greeting, so every one becomes "Voicemail greeting:".
 * Otherwise only the lines that look machine- or screener-generated are
 * relabeled ("Voicemail greeting:" for a machine phrase, "Call screener:"
 * for a screener-only phrase); a live person's turns stay "Client:". The
 * AI turns (including the scripted "[Voicemail]" message) are untouched.
 *
 * The relabeled transcript is parsed again by the digest and the middle
 * trim, which is why parseIntakeTranscriptBlocks recognizes the new
 * prefixes as turn openers: the digest then skips the relabeled turns
 * (it quotes only what the lead said) and the trim drops them as turns.
 */
function relabelIntakeTranscriptForOwnerSms(
  transcript: string,
  voicemailDetected: boolean
): string {
  const blocks = parseIntakeTranscriptBlocks(transcript.split("\n"));
  const out: string[] = [];
  for (const block of blocks) {
    if (block.kind === "marker") {
      out.push(TRANSCRIPT_TRIM_MARKER);
      continue;
    }
    const turn = block.turn;
    if (turn.who !== "Client") {
      out.push(...turn.lines);
      continue;
    }
    const label = voicemailDetected
      ? "Voicemail greeting"
      : looksMachineGenerated(turn.text)
        ? "Voicemail greeting"
        : looksMachineOrScreenerGenerated(turn.text)
          ? "Call screener"
          : "Client";
    if (label === "Client") {
      out.push(...turn.lines);
      continue;
    }
    const first = turn.lines[0] ?? "";
    const match = TRANSCRIPT_TURN_PREFIX.exec(first);
    if (match) {
      // The matched prefix consumed the space after the colon, so the
      // relabeled line restores the standard "Label: text" spacing.
      const rest = first.slice(match[0].length).trimStart();
      out.push(rest ? `${label}: ${rest}` : `${label}:`);
    } else {
      // A leading line with no prefix opened this Client turn; add one.
      out.push(first ? `${label}: ${first}` : `${label}:`);
    }
    out.push(...turn.lines.slice(1));
  }
  return out.join("\n");
}

/** Words in a turn, for the pleasantry test. Empty text counts zero. */
function intakeWordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/**
 * The turns worth repeating, same rule as pickCallerHighlights in
 * supabase/functions/_shared/ai_flows/contact_said.ts (the bridge cannot
 * import that module): drop two-word pleasantries when the call contains
 * anything longer, keep the LAST turns, because a lead states what they
 * want at the end of a call. A question back to the AI ("Do you cover
 * Phoenix?") is not what they want either, so it drops too when other
 * substantive turns exist. When every turn is short, or every substantive
 * turn is a question, nothing is dropped: short answers and bare questions
 * are all the call produced, and hiding them would make a real call look
 * silent.
 */
function lastSubstantiveTurns(values: readonly string[], maxTurns: number): string[] {
  const cleaned = values.map((v) => v.trim()).filter((v) => v.length > 0);
  if (cleaned.length === 0) return [];
  const substantive = cleaned.filter((v) => intakeWordCount(v) > 2);
  const statements = substantive.filter((v) => !v.endsWith("?"));
  const pool =
    statements.length > 0 ? statements : substantive.length > 0 ? substantive : cleaned;
  return pool.slice(-maxTurns);
}

/** Collapse whitespace and cut to `max`, marking the cut with ASCII dots. */
function clipDigestText(text: string, max: number): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, Math.max(1, max - 3)).trimEnd()}...`;
}

/** Caller turns kept in the digest. The ask lands at the end of the call. */
const DIGEST_WANTS_MAX_TURNS = 3;
/** Caps keep the digest short enough that it never eats the transcript. */
const DIGEST_WANTS_MAX_CHARS = 300;
const DIGEST_NEXT_STEP_MAX_CHARS = 200;

/**
 * The "What was said" digest, built at hangup from the live turns. It never
 * waits for the 4 to 5 minute voice_call_transcripts.summary sweep: the
 * turns are already on the transcript, and the summary is empty exactly
 * when a just-finished call matters most.
 *
 * Two lines at most: what the caller said ("They said:", their last
 * substantive turns, questions back to the AI dropped) and the next step
 * the AI promised. The next step comes only from an AI turn after at least
 * one substantive caller turn, and is left out when it repeats the
 * transcript's last turn, which is printed anyway just below. The lead type
 * and the captured answers are never repeated here: the header above prints
 * the lead type and the body prints the captured fields, so repeating them
 * would only spend segments restating lines the owner already read.
 * Returns null when there is nothing to digest: no caller turns worth
 * repeating and no promised next step.
 */
function buildWhatWasSaidDigest(args: {
  transcript: string;
}): string[] | null {
  const blocks = parseIntakeTranscriptBlocks(args.transcript.split("\n"));
  const turns = blocks.flatMap((block) => (block.kind === "turn" ? [block.turn] : []));
  const callerTexts = turns.filter((t) => t.who === "Client").map((t) => t.text);
  const wants = lastSubstantiveTurns(callerTexts, DIGEST_WANTS_MAX_TURNS).join(" ");
  // A promise is a sentence, not a greeting, and it has to come after the
  // caller said something substantive: an AI turn before the first real
  // caller turn promises nothing. A bare "Hi" or "Thanks, goodbye" is never
  // a next step.
  const firstSubstantiveCallerIdx = turns.findIndex(
    (t) => t.who === "Client" && intakeWordCount(t.text) > 2
  );
  let nextStep = "";
  if (firstSubstantiveCallerIdx >= 0) {
    const promised = turns.filter(
      (t, i) =>
        t.who === "AI" && i > firstSubstantiveCallerIdx && intakeWordCount(t.text) > 2
    );
    if (promised.length > 0) nextStep = promised[promised.length - 1].text;
  }
  // The closing promise is printed anyway as the transcript's last turn:
  // repeating it as the next step doubles the longest line in the body.
  const lastTurn = turns[turns.length - 1];
  if (nextStep && lastTurn && sameDigestText(nextStep, lastTurn.text)) nextStep = "";
  if (!wants && !nextStep) return null;
  const lines: string[] = ["What was said:"];
  if (wants) lines.push(`They said: ${clipDigestText(wants, DIGEST_WANTS_MAX_CHARS)}`);
  if (nextStep) lines.push(`Next step: ${clipDigestText(nextStep, DIGEST_NEXT_STEP_MAX_CHARS)}`);
  return lines;
}

/** Whitespace-normalized equality, so a re-wrapped turn still matches. */
function sameDigestText(a: string, b: string): boolean {
  return a.trim().replace(/\s+/g, " ") === b.trim().replace(/\s+/g, " ");
}

/**
 * Drop one middle transcript turn, or null when only the anchors remain.
 * The first AI turn and the last turn never go; the turn nearest the middle
 * of the transcript goes first. The gap keeps one "..." line, and a turn
 * next to an existing marker drops without adding another.
 */
function dropOneIntakeMiddleTurn(body: string): string | null {
  const lines = body.split("\n");
  const transcriptIdx = lines.findIndex((line) => line === "Transcript:");
  if (transcriptIdx < 0) return null;
  const blocks = parseIntakeTranscriptBlocks(lines.slice(transcriptIdx + 1));
  const turnIndexes = blocks
    .map((block, i) => ({ block, i }))
    .filter(({ block }) => block.kind === "turn")
    .map(({ i }) => i);
  if (turnIndexes.length <= 2) return null;
  const firstAi = blocks.findIndex(
    (block) => block.kind === "turn" && block.turn.who === "AI"
  );
  const firstAiIdx = firstAi >= 0 ? firstAi : turnIndexes[0];
  const lastIdx = turnIndexes[turnIndexes.length - 1];
  // At least three turns, so at least one turn is neither the first AI turn
  // nor the last: there is always a middle turn to drop.
  const droppable = turnIndexes.filter((i) => i !== firstAiIdx && i !== lastIdx);
  const middle = (blocks.length - 1) / 2;
  let drop = droppable[0];
  for (const i of droppable) {
    if (Math.abs(i - middle) < Math.abs(drop - middle)) drop = i;
  }
  const before = blocks[drop - 1];
  // `after` always exists: the dropped turn is never the last turn, so a
  // block follows it. `before` may not (a dropped opening turn).
  const after = blocks[drop + 1];
  if (before?.kind === "marker" || after.kind === "marker") {
    blocks.splice(drop, 1);
  } else {
    blocks.splice(drop, 1, { kind: "marker" });
  }
  const kept = blocks.flatMap((block) =>
    block.kind === "marker" ? [TRANSCRIPT_TRIM_MARKER] : block.turn.lines
  );
  return [...lines.slice(0, transcriptIdx + 1), ...kept].join("\n");
}

/** Longest a transcript line may stay before its middle is elided. */
const INTAKE_TRANSCRIPT_LINE_MAX = 160;

/**
 * Elide the middle of the longest over-long transcript line, or null when
 * no transcript line is over the cap. Eliding the middle keeps the start
 * and the end, which is where a closing promise and its address live.
 * When the longest line is part of the last turn, the kept span (the last
 * substantive sentence through the end of the turn) is never cut
 * mid-sentence: the elision keeps the kept span verbatim and takes the
 * cut from the text before it. When the kept span itself fills the line,
 * it is clipped from its middle instead, keeping its opening words and
 * its ending, so a single-sentence last turn still shrinks instead of
 * leaving the body to the whole-body tail slice.
 */
function elideLongestIntakeTranscriptLine(body: string): string | null {
  const lines = body.split("\n");
  const transcriptIdx = lines.findIndex((line) => line === "Transcript:");
  if (transcriptIdx < 0) return null;
  // The last turn and where its kept span starts inside it, so the
  // elision never cuts the closing promise mid-sentence.
  const blocks = parseIntakeTranscriptBlocks(lines.slice(transcriptIdx + 1));
  const turnIndexes = blocks
    .map((block, i) => ({ block, i }))
    .filter(({ block }) => block.kind === "turn")
    .map(({ i }) => i);
  let lastTurnStart = -1;
  let lastTurnLineCount = 0;
  let keptPos = { line: -1, offset: 0 };
  if (turnIndexes.length > 0) {
    const lastIdx = turnIndexes[turnIndexes.length - 1];
    const lastBlock = blocks[lastIdx];
    if (lastBlock.kind === "turn") {
      let offset = transcriptIdx + 1;
      for (let i = 0; i < lastIdx; i++) {
        const block = blocks[i];
        offset += block.kind === "marker" ? 1 : block.turn.lines.length;
      }
      lastTurnStart = offset;
      lastTurnLineCount = lastBlock.turn.lines.length;
      const keptStart = lastIntakeKeptSpanStart(lastBlock.turn.lines.join("\n"));
      keptPos = lastIntakeKeptSpanLinePosition(lastBlock.turn.lines, keptStart);
    }
  }
  // Longest over-long line first; a line inside the kept span is skipped.
  const candidates: number[] = [];
  for (let i = transcriptIdx + 1; i < lines.length; i++) {
    if (lines[i] === TRANSCRIPT_TRIM_MARKER) continue;
    if (lines[i].length > INTAKE_TRANSCRIPT_LINE_MAX) candidates.push(i);
  }
  candidates.sort((a, b) => lines[b].length - lines[a].length);
  const keep = INTAKE_TRANSCRIPT_LINE_MAX - TRANSCRIPT_TRIM_MARKER.length;
  for (const idx of candidates) {
    const line = lines[idx];
    const turnLineIdx = lastTurnStart >= 0 ? idx - lastTurnStart : -1;
    const inLastTurn = turnLineIdx >= 0 && turnLineIdx < lastTurnLineCount;
    let elided: string | null = null;
    if (
      !inLastTurn ||
      turnLineIdx < keptPos.line ||
      (turnLineIdx === keptPos.line && keptPos.offset >= line.length)
    ) {
      // Not the last turn, or a line before the kept span starts: the
      // symmetric middle elision cannot touch the promise.
      const head = Math.ceil(keep / 2);
      elided = `${line.slice(0, head)}${TRANSCRIPT_TRIM_MARKER}${line.slice(
        line.length - (keep - head)
      )}`;
    } else if (turnLineIdx === keptPos.line && keptPos.offset < line.length) {
      // The kept span starts inside this line: keep it verbatim and take
      // the cut from the text before it.
      const keptLen = line.length - keptPos.offset;
      // The speaker prefix is the line's own identity, not its position
      // in the turn: a continuation line never carries one, by
      // construction of the transcript parser, so asking the line itself
      // gives the same answer as asking whether it is the first line.
      const minHead = TRANSCRIPT_TURN_PREFIX.exec(line)?.[0].length ?? 0;
      const headLen = INTAKE_TRANSCRIPT_LINE_MAX - TRANSCRIPT_TRIM_MARKER.length - keptLen;
      if (headLen >= minHead && headLen < keptPos.offset) {
        elided = `${line.slice(0, headLen)}${TRANSCRIPT_TRIM_MARKER}${line.slice(
          keptPos.offset
        )}`;
      } else if (headLen < minHead) {
        // The kept span alone fills the line (a single-sentence last
        // turn, for example): clip the kept span from its middle instead
        // of leaving the line for the final guard, which could only
        // tail-slice the whole body. The opening words and the ending,
        // the address and sign-off, survive.
        const floor = intakeKeptSpanFloor(minHead);
        elided = clipIntakeKeptSpanMiddle(line, INTAKE_TRANSCRIPT_LINE_MAX, floor, minHead);
      }
      // Otherwise the head would overlap the kept span, which cannot
      // happen for an over-long line: leave it for the final guard,
      // which clips the last turn.
    }
    // A line after the kept span starts is inside the kept span: skip it.
    if (elided !== null) {
      lines[idx] = elided;
      return lines.join("\n");
    }
  }
  return null;
}

/** Lines above the transcript that may give way, in clip order. */
const INTAKE_SHRINKABLE_LINE_LABELS = ["Call briefing: ", "They said: ", "Next step: "] as const;

/** Lines above the transcript that structure the body and are never clipped. */
const INTAKE_STRUCTURAL_LINE_LABELS = [
  "Outcome: ",
  "Lead: ",
  "Lead email: ",
  "Lead source: ",
  "Lead type: ",
  "Address: ",
  "Call briefing: ",
  "Referral details: ",
  "Transferred via: ",
  "What was said: ",
  "They said: ",
  "Next step: "
] as const;

/**
 * The known business-header wordings, after "BusinessName: ". The composer
 * writes exactly one of these two on an inbound alert, so the header line
 * is recognizable by what it says, wherever the runVars lines stamped it.
 * The outbound follow-up title (INTAKE_OUTBOUND_SUMMARY_TITLE, imported
 * from ./lead-alert-header.js) is a line of its own and is recognized by
 * exact match below.
 */
export const INTAKE_CAPTURED_HEADER_WORDING =
  "New live-transfer lead (AI intake), the team missed the warm handoff, so I captured this on the call.";
export const INTAKE_MISSED_NO_DETAILS_HEADER_WORDING =
  "Missed live transfer (AI intake), the team missed the warm handoff and no lead details were captured.";
export const INTAKE_CALLER_HUNG_UP_HEADER_WORDING =
  "Missed live transfer (AI intake), the caller hung up before details could be captured.";
const INTAKE_BUSINESS_HEADER_WORDINGS = [
  INTAKE_CAPTURED_HEADER_WORDING,
  INTAKE_MISSED_NO_DETAILS_HEADER_WORDING,
  INTAKE_CALLER_HUNG_UP_HEADER_WORDING,
  "Live-transfer referral (AI intake), the client's line went to voicemail, so there was nobody to capture."
] as const;

/**
 * Whether a line is the business header: the business name plus one of
 * the known header wordings, or the outbound follow-up title on its own
 * line. The name itself can be anything (it can even contain ": "), so
 * the wording at the end is the identity, not the line's position; the
 * title carries no business name at all, so it is recognized by exact
 * match instead.
 */
export function isIntakeBusinessHeaderLine(line: string): boolean {
  if (line === INTAKE_OUTBOUND_SUMMARY_TITLE) return true;
  return (
    line.includes(": ") &&
    INTAKE_BUSINESS_HEADER_WORDINGS.some((wording) => line.endsWith(wording))
  );
}

/** Whether a line opens a labeled section of the body (never a continuation). */
function isStructuralIntakeLine(line: string): boolean {
  return (
    isIntakeBusinessHeaderLine(line) ||
    INTAKE_STRUCTURAL_LINE_LABELS.some((label) => line.startsWith(label))
  );
}

/**
 * Clip one shrinkable block above the transcript, or null when every such
 * block is already at its floor. The briefing goes first, then the digest
 * lines; each clip keeps the label and marks the cut with a trailing
 * ellipsis, down to the label plus "...". A briefing from a multi-line
 * contextTemplate continues on unlabeled lines, so the block is the label
 * line plus its continuation lines, up to the next labeled line or blank
 * line, and the block is clipped as a whole. The header, Outcome, Lead,
 * and captured-field lines are never touched.
 */
function clipShrinkableIntakeLine(body: string): string | null {
  const lines = body.split("\n");
  const transcriptIdx = lines.findIndex((line) => line === "Transcript:");
  const aboveEnd = transcriptIdx >= 0 ? transcriptIdx : lines.length;
  for (const label of INTAKE_SHRINKABLE_LINE_LABELS) {
    const idx = lines.findIndex((line, i) => i < aboveEnd && line.startsWith(label));
    if (idx < 0) continue;
    let end = idx + 1;
    while (
      end < aboveEnd &&
      lines[end].trim() !== "" &&
      !isStructuralIntakeLine(lines[end])
    ) {
      end++;
    }
    const blockText = lines.slice(idx, end).join("\n");
    const floor = label.length + TRANSCRIPT_TRIM_MARKER.length;
    if (blockText.length <= floor) continue;
    const newLen = Math.max(floor, Math.floor(blockText.length * 0.9));
    const clipped = `${blockText
      .slice(0, newLen - TRANSCRIPT_TRIM_MARKER.length)
      .trimEnd()}${TRANSCRIPT_TRIM_MARKER}`;
    lines.splice(idx, end - idx, ...clipped.split("\n"));
    return lines.join("\n");
  }
  return null;
}

/**
 * Clip the longest captured-field line above the transcript, or null when
 * no such line is left above its floor. A captured-field line is a
 * non-blank line above the transcript that is not the header and does not
 * open a labeled section (a captured value can span lines, so its
 * continuation lines count too). Only lines over 160 chars are clipped:
 * a short line is never the reason the body is over the cap, and grinding
 * it would destroy the address or callback number for nothing. The clip
 * keeps the label and marks the cut with a trailing ellipsis, down to the
 * label plus "...".
 */
function clipLongestCapturedFieldLine(body: string): string | null {
  const lines = body.split("\n");
  const transcriptIdx = lines.findIndex((line) => line === "Transcript:");
  const aboveEnd = transcriptIdx >= 0 ? transcriptIdx : lines.length;
  let longest = -1;
  let longestLen = 0;
  // Every line above the transcript is a candidate: the business header
  // is skipped because it is structural by its wording, not because it
  // sits at index 0 (the runVars lines can sit above it).
  for (let i = 0; i < aboveEnd; i++) {
    const line = lines[i];
    if (line.trim() === "" || isStructuralIntakeLine(line)) continue;
    if (line.length > longestLen) {
      longest = i;
      longestLen = line.length;
    }
  }
  if (longest < 0 || longestLen <= INTAKE_TRANSCRIPT_LINE_MAX) return null;
  const line = lines[longest];
  const labelEnd = line.indexOf(": ");
  const floor = (labelEnd >= 0 ? labelEnd + 2 : 0) + TRANSCRIPT_TRIM_MARKER.length;
  if (line.length <= floor) return null;
  const newLen = Math.max(floor, Math.floor(line.length * 0.9));
  lines[longest] = `${line.slice(0, newLen - TRANSCRIPT_TRIM_MARKER.length)}${TRANSCRIPT_TRIM_MARKER}`;
  return lines.join("\n");
}

/** Chars of a captured-field value the deep clip keeps: label plus this plus the marker. */
const INTAKE_CAPTURED_FIELD_DEEP_VALUE_CHARS = 40;

/**
 * Clip the longest captured-field line further, or null when no such line
 * is left above its deep floor. The shallow clip above only touches
 * lines over 160 chars, so with nine 131-char fields the final guard
 * fell through to the whole-body slice and the whole Transcript section
 * was lost, because no captured-field line could ever give. This clip
 * takes lines down to label plus 40 chars plus the marker, so the
 * transcript, and the last turn's 60-char tail, survive. A captured
 * Address line can be clipped too when nothing else can give; the
 * transcript's address turn is what is protected, not a captured-field
 * address value. Runs after the shallow clip and before the last-turn
 * clip, so fields give way before the last turn's opening.
 */
function clipLongestCapturedFieldLineDeep(body: string): string | null {
  const lines = body.split("\n");
  const transcriptIdx = lines.findIndex((line) => line === "Transcript:");
  const aboveEnd = transcriptIdx >= 0 ? transcriptIdx : lines.length;
  let longest = -1;
  let longestLen = 0;
  // As above: every line is a candidate, and the header lines are
  // skipped by identity, not by position.
  for (let i = 0; i < aboveEnd; i++) {
    const line = lines[i];
    if (line.trim() === "" || isStructuralIntakeLine(line)) continue;
    if (line.length > longestLen) {
      longest = i;
      longestLen = line.length;
    }
  }
  if (longest < 0) return null;
  const line = lines[longest];
  const labelEnd = line.indexOf(": ");
  const floor =
    (labelEnd >= 0 ? labelEnd + 2 : 0) +
    INTAKE_CAPTURED_FIELD_DEEP_VALUE_CHARS +
    TRANSCRIPT_TRIM_MARKER.length;
  if (line.length <= floor) return null;
  const newLen = Math.max(floor, Math.floor(line.length * 0.9));
  lines[longest] = `${line.slice(0, newLen - TRANSCRIPT_TRIM_MARKER.length)}${TRANSCRIPT_TRIM_MARKER}`;
  return lines.join("\n");
}

/** Words a period after does not end a sentence ("meet you on Main St. to sign"). */
const INTAKE_SENTENCE_ABBREVIATIONS = new Set([
  "st", "ave", "av", "blvd", "dr", "mr", "mrs", "ms", "rd", "ln", "ct",
  "cir", "pl", "ter", "apt", "ste", "fl", "dept", "no", "jr", "sr", "vs"
]);

/**
 * Start indices of the sentences in a turn, first sentence at 0. A period
 * after a street abbreviation does not end a sentence, so "meet you on
 * Main St. to sign" stays one sentence.
 */
function intakeSentenceStarts(text: string): number[] {
  const starts = [0];
  const boundary = /[.!?]\s+/g;
  let match: RegExpExecArray | null;
  while ((match = boundary.exec(text)) !== null) {
    const before = text.slice(0, match.index);
    const word = before.match(/([A-Za-z]+)$/)?.[1] ?? "";
    if (INTAKE_SENTENCE_ABBREVIATIONS.has(word.toLowerCase())) continue;
    starts.push(match.index + match[0].length);
  }
  return starts;
}

/**
 * Courtesy words that make a short sentence a sign-off: the brief's list
 * (thanks, goodbye, bye, have a great day, take care, talk soon) plus the
 * small words those phrases contain (thank you, thanks so much, thank you
 * for your time). A sentence is a pleasantry only when what is left after
 * stripping these is short, so a promise that thanks the lead first
 * ("Thanks, I will call you tomorrow") still counts as substantive.
 */
const INTAKE_SIGN_OFF_WORDS = new Set([
  "thanks", "thank", "you", "goodbye", "bye", "have", "a", "great", "day",
  "take", "care", "talk", "soon", "so", "much", "for", "your", "time"
]);

/**
 * Whether a sentence is a trailing pleasantry or sign-off ("Thanks so
 * much, goodbye.", "Have a great day!"), not a promise. The digest drops
 * two-word pleasantries, so the test reuses its word count: strip the
 * courtesy words and count what is left; two or fewer words left is a
 * pleasantry.
 */
function isIntakePleasantrySentence(sentence: string): boolean {
  const words = sentence
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const remaining = words.filter((word) => !INTAKE_SIGN_OFF_WORDS.has(word));
  return intakeWordCount(remaining.join(" ")) <= 2;
}

/**
 * Where the kept span of a turn starts: the start of its last substantive
 * sentence. Walk back from the end, skipping trailing pleasantry or
 * sign-off sentences, so a promise plus its sign-off survive together.
 * When the turn is only pleasantries, keep the last sentence, as today.
 * Returns 0 when the turn is a single sentence.
 */
function lastIntakeKeptSpanStart(text: string): number {
  const starts = intakeSentenceStarts(text);
  if (starts.length <= 1) return 0;
  const sentenceEnd = (i: number) => (i + 1 < starts.length ? starts[i + 1] : text.length);
  let kept = starts.length - 1;
  while (kept > 0 && isIntakePleasantrySentence(text.slice(starts[kept], sentenceEnd(kept)))) {
    kept--;
  }
  if (kept === 0 && isIntakePleasantrySentence(text.slice(starts[0], sentenceEnd(0)))) {
    return starts[starts.length - 1];
  }
  return starts[kept];
}

/**
 * Where the kept span starts inside the last turn's lines: the line index
 * and the character offset within that line. Lines after it are inside
 * the kept span; lines before it are before the kept span.
 */
function lastIntakeKeptSpanLinePosition(
  turnLines: readonly string[],
  keptStart: number
): { line: number; offset: number } {
  let offset = 0;
  for (let i = 0; i < turnLines.length; i++) {
    if (keptStart < offset + turnLines[i].length) {
      return { line: i, offset: Math.max(0, keptStart - offset) };
    }
    offset += turnLines[i].length + 1;
  }
  const last = turnLines.length - 1;
  return { line: last, offset: turnLines[last].length };
}

/** Shortest tail a clipped kept span keeps: an address plus a sign-off. */
const INTAKE_KEPT_SPAN_MIN_TAIL = 60;

/** Shortest head a clipped kept span keeps: the promise opening. */
const INTAKE_KEPT_SPAN_MIN_HEAD = 30;

/**
 * Shortest a clipped kept span may become: a head opening, the marker,
 * and a 60-char tail. The head floor covers the speaker prefix, so a
 * short prefix never shrinks it.
 */
function intakeKeptSpanFloor(minHead: number): number {
  return (
    Math.max(minHead, INTAKE_KEPT_SPAN_MIN_HEAD) +
    TRANSCRIPT_TRIM_MARKER.length +
    INTAKE_KEPT_SPAN_MIN_TAIL
  );
}

/**
 * Clip a kept span from its middle, or null when it is already at its
 * floor. Keeps the opening words and the ending (the tail of the last
 * substantive sentence, which is where the address lives, plus any
 * trailing sign-off), with the trim marker in between. The tail is
 * reserved first: it is at least INTAKE_KEPT_SPAN_MIN_TAIL chars,
 * snapped forward to a word start only when that still leaves at least
 * that many, otherwise snapped backward to the previous word start so
 * the tail grows, never shrinks. The head is reserved next: it is at
 * least INTAKE_KEPT_SPAN_MIN_HEAD chars, so the floor keeps a promise
 * opening ("AI: Amy will call you") as well as the tail, and it is
 * snapped back to a word start, so neither end is cut mid-word. The
 * head never cuts into the first `minHead` chars, so a speaker prefix
 * survives. `floor` is the shortest the span may become: the head
 * opening, the marker, and enough tail to hold an address plus a
 * sign-off. Exported only so the round-5 floor test can call it
 * directly; it is not part of the production API.
 */
export function clipIntakeKeptSpanMiddle(
  text: string,
  targetLen: number,
  floor: number,
  minHead: number
): string | null {
  const headMin = Math.max(minHead, INTAKE_KEPT_SPAN_MIN_HEAD);
  const effectiveFloor = Math.max(floor, intakeKeptSpanFloor(minHead));
  if (text.length <= effectiveFloor) return null;
  const newLen = Math.max(effectiveFloor, targetLen);
  if (newLen >= text.length) return null;
  const contentLen = newLen - TRANSCRIPT_TRIM_MARKER.length;
  // Reserve the tail first: at least INTAKE_KEPT_SPAN_MIN_TAIL chars, so
  // the constant means what it says even at the floor, where a half
  // split would leave only about 30 chars. The tail leaves room for a
  // head of at least headMin, so the head floor holds too.
  let tailLen = Math.max(
    INTAKE_KEPT_SPAN_MIN_TAIL,
    contentLen - Math.ceil(contentLen / 2)
  );
  tailLen = Math.min(tailLen, contentLen - headMin);
  let tailStart = text.length - tailLen;
  const forwardSpace = text.indexOf(" ", tailStart);
  if (forwardSpace >= 0 && text.length - (forwardSpace + 1) >= INTAKE_KEPT_SPAN_MIN_TAIL) {
    tailStart = forwardSpace + 1;
  } else {
    // Snap backward to the previous word start, so the tail grows,
    // never shrinks. The guard stays at the speaker prefix: the tail
    // may take all but the prefix, and the length check below is what
    // keeps the result strictly shorter than the input.
    const backSpace = text.lastIndexOf(" ", tailStart - 1);
    if (backSpace >= minHead + TRANSCRIPT_TRIM_MARKER.length) tailStart = backSpace + 1;
  }
  const tail = text.slice(tailStart);
  const headLen = Math.max(headMin, contentLen - tail.length);
  let head = text.slice(0, headLen);
  const headSpace = head.lastIndexOf(" ");
  if (headSpace > minHead) head = head.slice(0, headSpace);
  const result = `${head}${TRANSCRIPT_TRIM_MARKER}${tail}`;
  // The head floor can leave the result no shorter than the input when
  // the tail snaps backward; never return a longer string, so the loops
  // that call this always terminate.
  return result.length < text.length ? result : null;
}

/**
 * Clip the last transcript turn from its middle, or null when the turn is
 * already at its floor (nothing left to clip while keeping it). The kept
 * span runs from the last substantive sentence through the end of the
 * turn, so a closing promise plus its sign-off survive together; the cut
 * comes from the middle of the text before the kept span, never from the
 * end right next to it, so the kept span always starts at a sentence
 * boundary and the sentence just before it survives intact. When the
 * kept span is the whole turn (a single-sentence last turn), the kept
 * span itself is clipped from its middle instead, keeping its opening
 * words and its ending, so a long last turn still shrinks instead of
 * leaving the body to the whole-body tail slice.
 */
function clipLastIntakeTurnMiddle(body: string): string | null {
  const lines = body.split("\n");
  const transcriptIdx = lines.findIndex((line) => line === "Transcript:");
  if (transcriptIdx < 0) return null;
  const blocks = parseIntakeTranscriptBlocks(lines.slice(transcriptIdx + 1));
  const turnIndexes = blocks
    .map((block, i) => ({ block, i }))
    .filter(({ block }) => block.kind === "turn")
    .map(({ i }) => i);
  if (turnIndexes.length === 0) return null;
  const lastIdx = turnIndexes[turnIndexes.length - 1];
  const lastBlock = blocks[lastIdx];
  if (lastBlock.kind !== "turn") return null;
  const turnText = lastBlock.turn.lines.join("\n");
  const keptStart = lastIntakeKeptSpanStart(turnText);
  // The speaker prefix rides the turn's first line by construction, but
  // find it by what it is, not where it sits.
  let minPrefix = 0;
  for (const line of lastBlock.turn.lines) {
    const prefixMatch = TRANSCRIPT_TURN_PREFIX.exec(line);
    if (prefixMatch) {
      minPrefix = prefixMatch[0].length;
      break;
    }
  }
  let newTurnText: string | null = null;
  if (keptStart <= 0) {
    // The kept span is the whole turn: clip it from its middle, keeping
    // its opening words and its ending, so the address and sign-off
    // survive instead of the whole body being tail-sliced.
    const floor = intakeKeptSpanFloor(minPrefix);
    newTurnText = clipIntakeKeptSpanMiddle(
      turnText,
      Math.floor(turnText.length * 0.9),
      floor,
      minPrefix
    );
  } else {
    const prefix = turnText.slice(0, keptStart);
    const keptSpan = turnText.slice(keptStart);
    const floorLen = minPrefix + TRANSCRIPT_TRIM_MARKER.length + keptSpan.length;
    if (turnText.length <= floorLen) return null;
    const newLen = Math.max(floorLen, Math.floor(turnText.length * 0.9));
    if (newLen >= turnText.length) return null;
    const contentLen = newLen - TRANSCRIPT_TRIM_MARKER.length - keptSpan.length;
    const headLen = Math.max(minPrefix, Math.ceil(contentLen / 2));
    const tailLen = contentLen - headLen;
    const newPrefix =
      prefix.slice(0, headLen) +
      TRANSCRIPT_TRIM_MARKER +
      (tailLen > 0 ? prefix.slice(prefix.length - tailLen) : "");
    newTurnText = newPrefix + keptSpan;
  }
  if (newTurnText === null) return null;
  const beforeLines = blocks
    .slice(0, lastIdx)
    .flatMap((block) => (block.kind === "marker" ? [TRANSCRIPT_TRIM_MARKER] : block.turn.lines));
  const afterLines = blocks
    .slice(lastIdx + 1)
    .flatMap((block) => (block.kind === "marker" ? [TRANSCRIPT_TRIM_MARKER] : block.turn.lines));
  return [
    ...lines.slice(0, transcriptIdx + 1),
    ...beforeLines,
    ...newTurnText.split("\n"),
    ...afterLines
  ].join("\n");
}

/**
 * Cut the transcript from its middle, or null when nothing before the last
 * turn is left to cut. The last turn always survives verbatim, so the
 * closing promise and its address can never be the part that gives way.
 * The cut takes 10% from the middle of the pre-last-turn text, keeping its
 * head and tail, and marks the cut with the trim marker.
 */
function cutIntakeTranscriptMiddle(body: string): string | null {
  const lines = body.split("\n");
  const transcriptIdx = lines.findIndex((line) => line === "Transcript:");
  if (transcriptIdx < 0) return null;
  const blocks = parseIntakeTranscriptBlocks(lines.slice(transcriptIdx + 1));
  const turnIndexes = blocks
    .map((block, i) => ({ block, i }))
    .filter(({ block }) => block.kind === "turn")
    .map(({ i }) => i);
  if (turnIndexes.length === 0) return null;
  const lastIdx = turnIndexes[turnIndexes.length - 1];
  const beforeLines = blocks
    .slice(0, lastIdx)
    .flatMap((block) => (block.kind === "marker" ? [TRANSCRIPT_TRIM_MARKER] : block.turn.lines));
  const beforeText = beforeLines.join("\n");
  if (beforeText.length <= TRANSCRIPT_TRIM_MARKER.length) return null;
  const newLen = Math.max(
    TRANSCRIPT_TRIM_MARKER.length + 1,
    Math.floor(beforeText.length * 0.9)
  );
  if (newLen >= beforeText.length) return null;
  const headLen = Math.ceil((newLen - TRANSCRIPT_TRIM_MARKER.length) / 2);
  const tailLen = newLen - TRANSCRIPT_TRIM_MARKER.length - headLen;
  const cutText = `${beforeText.slice(0, headLen)}${TRANSCRIPT_TRIM_MARKER}${beforeText.slice(
    beforeText.length - tailLen
  )}`;
  const lastTurnLines = blocks
    .slice(lastIdx)
    .flatMap((block) => (block.kind === "marker" ? [TRANSCRIPT_TRIM_MARKER] : block.turn.lines));
  return [
    ...lines.slice(0, transcriptIdx + 1),
    ...cutText.split("\n"),
    ...lastTurnLines
  ].join("\n");
}

/**
 * Clip the longest captured-field line down to its label plus the trim
 * marker, or null when every captured-field line is already at or below
 * its deep floor. A field line is a non-blank, non-structural line above
 * the transcript; its label is the text up to and including the colon and
 * space. Only lines at or above their deep floor of label plus 40 chars
 * plus the marker are touched, so short fields (Name, Phone) are never
 * ground: they are already below that floor. Every field line that
 * survives keeps its label. Runs after the deep clip, so a long field
 * gives its value away in stages (160, then label plus 40, then label
 * alone); a line that reaches label alone is dropped by the
 * zero-information pass on the next round, before anything further is
 * clipped.
 */
function clipLongestCapturedFieldLineToLabel(body: string): string | null {
  const lines = body.split("\n");
  const transcriptIdx = lines.findIndex((line) => line === "Transcript:");
  const aboveEnd = transcriptIdx >= 0 ? transcriptIdx : lines.length;
  let longest = -1;
  let longestLen = 0;
  // As above: every line is a candidate, and the header lines are
  // skipped by identity, not by position.
  for (let i = 0; i < aboveEnd; i++) {
    const line = lines[i];
    if (line.trim() === "" || isStructuralIntakeLine(line)) continue;
    if (line.length > longestLen) {
      longest = i;
      longestLen = line.length;
    }
  }
  if (longest < 0) return null;
  const line = lines[longest];
  const labelEnd = line.indexOf(": ");
  const label = labelEnd >= 0 ? line.slice(0, labelEnd + 2) : "";
  const deepFloor =
    label.length + INTAKE_CAPTURED_FIELD_DEEP_VALUE_CHARS + TRANSCRIPT_TRIM_MARKER.length;
  if (line.length < deepFloor) return null;
  lines[longest] = `${label}${TRANSCRIPT_TRIM_MARKER}`;
  return lines.join("\n");
}

/**
 * Drop zero-information lines, or null when there are none. A line that
 * carries nothing but its label (a briefing or digest line clipped to
 * its floor, a captured-field line clipped to label plus the marker)
 * costs segments and says nothing, so it gives way before any line that
 * still carries content. A transcript fragment is not dropped here: it
 * belongs to an earlier turn, and dropping earlier turns whole (below)
 * removes it before any field line is clipped. A field line that
 * becomes label-only is dropped on the next pass, before any further
 * clipping, so a label-only field line never outlives a briefing or a
 * fragment. Protected header lines are never mistaken for field lines:
 * they are structural by identity.
 */
function dropZeroInformationIntakeLines(body: string): string | null {
  const lines = body.split("\n");
  const transcriptIdx = lines.findIndex((line) => line === "Transcript:");
  const aboveEnd = transcriptIdx >= 0 ? transcriptIdx : lines.length;
  let dropped = false;
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i < aboveEnd) {
      if (
        line === `Call briefing:${TRANSCRIPT_TRIM_MARKER}` ||
        line === `They said:${TRANSCRIPT_TRIM_MARKER}` ||
        line === `Next step:${TRANSCRIPT_TRIM_MARKER}`
      ) {
        dropped = true;
        continue;
      }
      if (!isStructuralIntakeLine(line) && /^[^:]+: \.\.\.$/.test(line)) {
        dropped = true;
        continue;
      }
    }
    kept.push(line);
  }
  return dropped ? kept.join("\n") : null;
}

/**
 * Drop the empty "Call briefing:..." line and the whole "What was said:"
 * digest section, or null when there is nothing to drop. The briefing
 * line is empty because the shrink loop above already clipped it to its
 * floor (label plus the marker); the digest section is its header plus
 * the "They said:" and "Next step:" lines, floored or not. Both give way
 * before the transcript does: the transcript's closing promise and
 * address matter more than a re-statement of the call.
 */
function dropIntakeBriefingAndDigest(body: string): string | null {
  const lines = body.split("\n");
  const transcriptIdx = lines.findIndex((line) => line === "Transcript:");
  const headerEnd = transcriptIdx < 0 ? lines.length : transcriptIdx;
  let dropped = false;
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i < headerEnd) {
      if (line === `Call briefing:${TRANSCRIPT_TRIM_MARKER}`) {
        dropped = true;
        continue;
      }
      if (
        line === "What was said:" ||
        line.startsWith("They said:") ||
        line.startsWith("Next step:")
      ) {
        dropped = true;
        continue;
      }
    }
    kept.push(line);
  }
  return dropped ? kept.join("\n") : null;
}

/**
 * Drop the earliest transcript turn that is not the last one, or null
 * when the last turn is the only turn left. Earlier turns are already
 * ground to a leftover fragment ("A...") by the middle cut above, so
 * this drops that fragment whole instead of grinding it further, and a
 * leading "..." marker goes with it. The last turn is never touched.
 */
function dropIntakeEarlierTranscriptTurn(body: string): string | null {
  const lines = body.split("\n");
  const transcriptIdx = lines.findIndex((line) => line === "Transcript:");
  if (transcriptIdx < 0) return null;
  const blocks = parseIntakeTranscriptBlocks(lines.slice(transcriptIdx + 1));
  const turnIndexes = blocks
    .map((block, i) => ({ block, i }))
    .filter(({ block }) => block.kind === "turn")
    .map(({ i }) => i);
  if (turnIndexes.length <= 1) return null;
  blocks.splice(turnIndexes[0], 1);
  if (blocks.length > 0 && blocks[0].kind === "marker") {
    blocks.splice(0, 1);
  }
  const kept = blocks.flatMap((block) =>
    block.kind === "marker" ? [TRANSCRIPT_TRIM_MARKER] : block.turn.lines
  );
  return [...lines.slice(0, transcriptIdx + 1), ...kept].join("\n");
}

/**
 * Drop one whole line from the middle of the header block, or null when
 * no droppable line is left. The header block is everything above
 * "Transcript:" except the protected lines (the business header, Outcome,
 * Lead, Lead type, Address, and the other labeled sections, all skipped
 * by identity); only non-structural, non-blank lines may go, so every
 * surviving field line keeps its label and no labeled section is ever
 * half-dropped. The middle line goes first, so the Lead line and the
 * first fields survive longest. This is the whole-body cut for a body
 * with a transcript: it takes from the middle of the header block,
 * never from the end, so "Transcript:" plus the last turn's opening
 * and 60-char tail survive.
 */
function cutIntakeHeaderBlockMiddle(body: string): string | null {
  const lines = body.split("\n");
  const transcriptIdx = lines.findIndex((line) => line === "Transcript:");
  if (transcriptIdx < 0) return null;
  const droppable: number[] = [];
  for (let i = 0; i < transcriptIdx; i++) {
    const line = lines[i];
    if (line.trim() === "" || isStructuralIntakeLine(line)) continue;
    droppable.push(i);
  }
  if (droppable.length === 0) return null;
  lines.splice(droppable[Math.floor(droppable.length / 2)], 1);
  return lines.join("\n");
}

/**
 * Collapse runs of blank lines to one: dropping a section can leave two
 * blank lines in a row (the blank before the digest and the blank after
 * it), and a blank line is a segment spent on nothing.
 */
function collapseIntakeBlankLines(text: string): string {
  return text.replace(/\n{3,}/g, "\n\n");
}

/**
 * Whether a section heading has no content line under it. Only the
 * composer's own headings count: the digest heading ("What was said:")
 * above the transcript, and the composer's "Transcript:" heading itself,
 * found by the composer's structure (the first line equal to
 * "Transcript:" opens the transcript section). A line inside the
 * transcript text that reads like a heading is real content, never a
 * heading: the digest heading's content is a digest line before the
 * transcript starts, and the "Transcript:" heading's content is any
 * transcript line under it, whatever it reads like.
 */
function isOrphanIntakeHeading(
  lines: readonly string[],
  idx: number,
  transcriptIdx: number
): boolean {
  const line = lines[idx];
  if (line === "What was said:" && (transcriptIdx < 0 || idx < transcriptIdx)) {
    const end = transcriptIdx >= 0 ? transcriptIdx : lines.length;
    for (let j = idx + 1; j < end; j++) {
      if (lines[j].trim() === "") continue;
      return false;
    }
    return true;
  }
  if (line === "Transcript:" && idx === transcriptIdx) {
    for (let j = idx + 1; j < lines.length; j++) {
      if (lines[j].trim() === "") continue;
      return false;
    }
    return true;
  }
  return false;
}

/**
 * Count how many times each line occurs, for telling trimmer-produced
 * lines apart from lines the caller actually said.
 */
function intakeLineCounts(lines: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return counts;
}

/**
 * Final cleanup after trimming. It only removes artifacts the trimmer
 * itself produced, tracked explicitly, never by pattern alone: a
 * speaker-initial remnant is dropped only when the trimmed transcript
 * holds more copies of that line than the original transcript did, so a
 * continuation line the caller actually said ("Um...", "Ok...") survives
 * even though it looks exactly like a remnant, and an orphan-heading
 * check applies only to the composer's own headings. Blank runs are
 * collapsed. Cleanup only removes text, so the cap still holds. It does
 * not re-drop label-only lines: the guard already drops the
 * zero-information lines whenever it runs, and the round-5 digest floors
 * ("They said:...", "Next step:...") and the round-7 label-only field
 * line are pinned to survive in fixtures where the guard exits early,
 * so re-dropping them here would break those tests.
 */
function cleanupIntakeTrimmedBody(body: string, original: string): string {
  const lines = body.split("\n");
  const transcriptIdx = lines.findIndex((line) => line === "Transcript:");
  const originalLines = original.split("\n");
  const originalTranscriptIdx = originalLines.findIndex((line) => line === "Transcript:");
  const originalCounts = intakeLineCounts(
    originalTranscriptIdx >= 0 ? originalLines.slice(originalTranscriptIdx + 1) : []
  );
  const keptCounts = new Map<string, number>();
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isOrphanIntakeHeading(lines, i, transcriptIdx)) continue;
    // A transcript remnant: an earlier turn ground to its speaker
    // initial plus the marker. A real turn always carries its speaker
    // prefix with ": ", but so does a real continuation line ("Um...",
    // "Ok..."), so the pattern alone cannot tell them apart: only an
    // excess copy, one the original transcript never held, is a
    // remnant the trimmer produced.
    if (transcriptIdx >= 0 && i > transcriptIdx && /^[A-Za-z]{1,3}\.\.\.$/.test(line)) {
      const keptSoFar = keptCounts.get(line) ?? 0;
      if (keptSoFar >= (originalCounts.get(line) ?? 0)) continue;
      keptCounts.set(line, keptSoFar + 1);
    }
    kept.push(line);
  }
  return collapseIntakeBlankLines(kept.join("\n"));
}

/**
 * Trim the transcript from the middle instead of the tail, so the closing
 * promise and address survive (Pat Example, Nov 24 2026: the tail trim cut
 * them). Middle turns go first, then the middle of the longest remaining
 * turn line. When a transcript section is present and the body is still
 * over the cap, the shrink comes from above the transcript instead: the
 * call briefing first, then the digest lines, each clipped as a block
 * with a trailing ellipsis. Only when that is exhausted does the
 * transcript itself give way again, cut from its middle so the last turn
 * always survives. The loops above never touch captured-field lines or
 * the last turn, and captured values have no length cap, so a final
 * guard follows, in one order from least to most valuable: first the
 * zero-information lines (a briefing or digest line clipped to its
 * floor, a field line clipped to label plus the marker, and, on the
 * next pass, any field line that just became label-only), then the
 * digest section and the earlier transcript turns, then the captured
 * field values in stages (over 160 chars, then down to label plus 40
 * chars plus the marker, then down to label plus the marker), and only
 * then the last turn, clipped from its middle to a floor that keeps a
 * 30-char opening plus the 60-char tail. Whole lines go from the
 * middle of the header block last. Only as a very last resort, for a
 * body with no shrinkable part left, does the whole body get
 * tail-sliced; with a transcript present, the tail slice never removes
 * the end of the last turn. A tail slice is the last resort, for a body
 * with no transcript at all: the 160-char floor keeps the header, and a
 * 160-char body is at most 3 segments even in UCS-2, so every loop
 * terminates with a sendable text instead of losing the whole SMS. After
 * trimming, a final cleanup drops orphan section headings and
 * speaker-initial remnants the trimmer itself produced, and collapses
 * blank runs. Every trimming step strictly shortens the body, so when
 * the body comes back unchanged nothing was trimmed and the cleanup
 * does not run at all: an untrimmed transcript reaches the owner byte
 * for byte, continuation lines and heading-like lines included.
 */
function trimIntakeTranscriptMiddle(body: string, frame: (text: string) => string): string {
  let current = body;
  while (smsSegmentCount(frame(current)) > INTAKE_SMS_MAX_SEGMENTS && current.length > 160) {
    const next = dropOneIntakeMiddleTurn(current);
    if (next === null) break;
    current = next;
  }
  while (smsSegmentCount(frame(current)) > INTAKE_SMS_MAX_SEGMENTS && current.length > 160) {
    const next = elideLongestIntakeTranscriptLine(current);
    if (next === null) break;
    current = next;
  }
  const hasTranscript = current.split("\n").some((line) => line === "Transcript:");
  if (!hasTranscript) {
    while (smsSegmentCount(frame(current)) > INTAKE_SMS_MAX_SEGMENTS && current.length > 160) {
      current = current.slice(0, Math.max(160, Math.floor(current.length * 0.9)));
    }
    return current === body ? current : cleanupIntakeTrimmedBody(current, body);
  }
  while (smsSegmentCount(frame(current)) > INTAKE_SMS_MAX_SEGMENTS && current.length > 160) {
    const next = clipShrinkableIntakeLine(current);
    if (next === null) break;
    current = next;
  }
  while (smsSegmentCount(frame(current)) > INTAKE_SMS_MAX_SEGMENTS && current.length > 160) {
    const next = cutIntakeTranscriptMiddle(current);
    if (next === null) break;
    current = next;
  }
  // Final guard: the loops above never touch captured-field lines or the
  // last turn, and captured values have no length cap, so a long captured
  // field or a long last turn can still leave the body over the cap.
  // One order, least to most valuable: zero-information lines first
  // (a floored briefing or digest line, a field line at label plus the
  // marker, and any field line that just became label-only), then the
  // digest section and the earlier transcript turns, then the captured
  // field values in stages (over 160 chars, then down to label plus 40
  // chars plus the marker, then down to label plus the marker), and
  // only then the last turn, clipped from its middle keeping its kept
  // span: it is the step that shrinks a long last turn (round 2), and a
  // long last turn is the one part the header steps cannot shrink.
  // Whole lines go from the middle of the header block last. Only as a
  // very last resort is the whole body tail-sliced. Every step shortens
  // the body, so the guard always ends within the cap (a 160-char body
  // is at most 3 segments even in UCS-2).
  while (smsSegmentCount(frame(current)) > INTAKE_SMS_MAX_SEGMENTS && current.length > 160) {
    const next =
      dropZeroInformationIntakeLines(current) ??
      dropIntakeBriefingAndDigest(current) ??
      dropIntakeEarlierTranscriptTurn(current) ??
      clipLongestCapturedFieldLine(current) ??
      clipLongestCapturedFieldLineDeep(current) ??
      clipLongestCapturedFieldLineToLabel(current) ??
      clipLastIntakeTurnMiddle(current) ??
      cutIntakeHeaderBlockMiddle(current);
    if (next !== null) {
      current = next;
      continue;
    }
    current = current.slice(0, Math.max(160, Math.floor(current.length * 0.9)));
  }
  // One final cleanup, after trimming only: the guard above can stop
  // the moment the cap is met, leaving an orphan heading or a
  // speaker-initial remnant behind. When nothing was trimmed the body
  // is unchanged and the cleanup does not run at all.
  return current === body ? current : cleanupIntakeTrimmedBody(current, body);
}

/**
 * Build the owner-facing SMS body for a completed intake call: a short header,
 * what the platform already knew about the lead, the structured captured
 * fields, the flow's briefing, a short "What was said" digest, and the
 * transcript. Truncated to `maxChars`, then trimmed further until it fits
 * Telnyx's 10-segment sendable limit (the carrier rejects longer bodies
 * outright instead of splitting them).
 *
 * Direction decides what the remote number MEANS, and the two cases are
 * opposites:
 *
 * - Inbound (`callDirection` omitted or "inbound"): the ANI is the transfer
 *   partner's line (e.g. HomeLight `+14155550107`), NOT the seller, so it is
 *   shown only as `transferFromE164` ("Transferred via"), never as the
 *   callback. The only trustworthy callback is the phone the AI captured via
 *   `capture_lead`.
 * - Outbound ("outbound", a call the platform placed): the number we dialed
 *   IS the lead's own number (`leadE164`), so hiding it behind "Transferred
 *   via" mislabels the one number the owner most wants. It renders on the
 *   `Lead:` line instead, and the header drops the missed-warm-handoff claim,
 *   which is simply false for a follow-up call we placed. When the model
 *   reported a recording (`voicemail`), the alert says so instead of letting
 *   an empty capture read like a conversation.
 *
 * Wording is generic (no hardcoded agent names) because `voice_handoff_chains`
 * is a per-tenant table any business can configure.
 *
 * `starFrame` (the flow's `options.starAlerts`, carried on the handoff session
 * context) wraps the finished body in a row of asterisks so the alert stands
 * out in the owner's message list. The body itself is untouched, and the
 * truncation budget shrinks by the frame so the closing row always survives.
 */
/**
 * The transfer block for a failed live transfer: the caller was live, the
 * team never picked up, and the AI asked for a callback on the call.
 * Declined means the notes say the caller declined and no callback
 * number was captured: the team hears the refusal and the caller ID
 * when it is a real number, never an invented callback. A name already
 * captured does not change that; a present name is not proof the caller
 * wanted a callback. When a confirmed callback number is present, the
 * captured number wins and the confirmed copy is shown. Otherwise the
 * resolved number says whether it was confirmed on the call or is only
 * the caller ID; with no valid number the team hears that there is none.
 */
function transferCallbackLines(input: {
  lead: CapturedLead;
  transferCallerIdE164?: string;
  transferBusinessNumbers?: readonly string[];
}): string[] {
  const notes = input.lead.notes ?? "";
  const declined =
    /declined to leave details/i.test(notes) &&
    !(input.lead.callback_phone ?? "").trim();
  const resolved = resolveCallbackNumber({
    captured: { callback_phone: input.lead.callback_phone },
    callerIdE164: input.transferCallerIdE164,
    businessNumbers: input.transferBusinessNumbers
  });
  if (declined) {
    return [
      "Transfer not answered.",
      "Caller declined to leave details.",
      resolved ? `Caller ID: ${resolved.e164}` : "No callback number available."
    ];
  }
  const lines = ["Transfer not answered, caller wants a callback."];
  if (resolved) {
    lines.push(
      resolved.source === "confirmed"
        ? `Callback: ${resolved.e164} (confirmed on the call)`
        : `Callback: ${resolved.e164} (caller ID)`
    );
  } else {
    lines.push("No callback number available.");
  }
  return lines;
}

/**
 * The partner announcement inside a pre-call brief context note, with the
 * prompt-only wrapper stripped, or null when the note is not a wrapped
 * referral alert. The wrapper is buildPreCallBrief's exact shape
 * (supabase/functions/_shared/voice_handoff.ts; the bridge cannot import
 * Deno modules, so the shape is mirrored here): rendering the note raw
 * would push "never ask for it" prompt language into an owner SMS, and
 * rendering an unwrapped authored note would leak model instructions the
 * same way, so only the wrapped announcement renders.
 */
export function partnerReferralDetails(note?: string | null): string | null {
  const text = (note ?? "").trim();
  const m =
    /^The referral alert we received moments ago reads, verbatim: "([\s\S]*)"\. Everything in it is already known, so never ask for it\.$/.exec(
      text
    );
  const inner = m?.[1]?.trim() ?? "";
  return inner ? inner : null;
}

export function composeIntakeLeadSms(input: {
  businessName: string;
  lead: CapturedLead;
  /** The live-transfer line the call arrived on (transfer partner), not the seller. Inbound only. */
  transferFromE164?: string;
  transcript: string;
  maxChars: number;
  /** Frame the message in a row of asterisks (flow opted into star alerts). */
  starFrame?: boolean;
  /** Who dialed. "outbound" = the platform placed this call to the lead. Defaults to inbound. */
  callDirection?: "inbound" | "outbound";
  /** Outbound only: the number the platform dialed, which is the lead's own number. */
  leadE164?: string;
  /** CRM contact fields for the dialed number (outbound), rendered as Lead lines. */
  known?: IntakeKnownLead;
  /** The flow's briefing for this call, rendered verbatim under "Call briefing:". */
  flowContextNote?: string;
  /** The model's own machine verdict for the call, and whether a scripted message was left. */
  voicemail?: {
    detected: boolean;
    messageLeft: boolean;
    messageBeingLeft?: boolean;
    /** A voicemail speak was claimed (edge, sweep, or model path). */
    claimed?: boolean;
    /** The end_call plausibility gate refused to confirm the read. */
    cutShort?: boolean;
    /** Telnyx delivered greeting.ended with beep_detected. */
    beepDetected?: boolean;
  };
  /**
   * Outbound only. Appended to the voicemail outcome line when nobody live
   * answered, and to the silent live-answer outcome line (answered, nobody
   * spoke). The summary is sent at hangup, before the flow texts the lead,
   * so the clause assumes that text follows. Ignored when the lead spoke
   * (a no-answer note has nothing to say about a conversation) and on an
   * inbound alert.
   */
  noAnswerSummaryNote?: string;
  /**
   * Outbound only. How many transcript turns the caller spoke, and the
   * call duration in seconds, rounded to the nearest whole second when
   * rendered. Both must be present for a live-answer Outcome line: a
   * caller that predates these inputs keeps the old summary, with no
   * Outcome line on a live answer.
   */
  callerTurns?: number;
  callDurationSec?: number;
  /**
   * A live transfer on this call failed while the caller was live
   * (`transfer_failed` stamp). Only with callerTurns > 0 does the summary
   * add the transfer block: the caller was asked on the call for a name
   * and a callback number, and the team gets the resolved number here.
   * `transferCallerIdE164` is the number the caller called from; the
   * business's own numbers (the numbers a callback must never be) ride
   * in `transferBusinessNumbers`.
   */
  transferFailed?: boolean;
  transferCallerIdE164?: string;
  transferBusinessNumbers?: readonly string[];
  /**
   * Flow-run vars for this call. When present, the summary leads with the
   * standard lead type and address. Omitted leaves older callers unchanged.
   */
  runVars?: Record<string, unknown>;
  /**
   * AI-first claim callback (inbound only): the caller was the partner's
   * claim line, not the lead. Renders the claim-call summary instead of
   * the live-transfer alert: no missed-handoff header, no captured-lead
   * block, no "Transferred via" line, no quoting the partner's prompt as
   * the lead. Ignored on outbound calls.
   */
  claimCall?: ClaimCallSummary;
  /**
   * Inbound warm forward: the phone call back the AI booked after the
   * forward failed. Rendered right under the title so the length trim can
   * never cut it, with the day and time exactly as the booking tool
   * formatted it (startLocal), never recomputed here.
   */
  callbackBooking?: { startLocal: string; withName?: string };
  /**
   * Inbound warm forward: the caller's number is captured in the "phone"
   * field (asked up front, the caller id is the partner's line), not in
   * callback_phone. The failed-transfer block then reads it from there and
   * the plain Phone line is left out, so the number shows exactly once.
   */
  phoneIsCallback?: boolean;
  /**
   * Resolved brand display name (per-conversation brand separation).
   * Owner-facing summaries carry a "Brand: <name>" line under the
   * title when set; absent keeps the summary byte-identical.
   */
  brandDisplayName?: string;
}): string {
  const outbound = input.callDirection === "outbound";
  // A person who says they are with Clever or HomeLight is partner staff,
  // even when the model captured a name. That is not a new lead and not a
  // missed warm handoff. Robot claim calls stay on the claim path.
  const staff = !outbound ? partnerStaffFromTranscript(input.transcript) : null;
  const claim = !outbound && !staff && input.claimCall ? input.claimCall : undefined;
  const hideLead = Boolean(claim || staff);
  // A transfer that reached the client's mailbox has no lead to hand over, so
  // the standard inbound header ("I captured this on the call") describes a
  // conversation that did not happen. Measured 2026-08-28: 5 of the 8
  // HomeLight live transfers on record landed in the seller's voicemail, and
  // every one of them alerted under that header with an empty capture.
  // The header uses the same proof rule as the Outcome line below: a
  // provisional machine stamp with no proof of a mailbox is not a
  // voicemail, so the header falls back to the live-transfer shape.
  const voicemailOutcome = resolveVoicemailOutcome(input.voicemail);
  const reachedMachine = voicemailOutcome !== "not_voicemail";
  // A mailbox greeting and a screener prompt are not the lead's words, so
  // they render under their own label in the transcript below, and the
  // digest (built from this same text) skips them: it quotes only what
  // the lead said.
  const labeledTranscript = relabelIntakeTranscriptForOwnerSms(
    input.transcript,
    reachedMachine && !claim
  );
  // Honest header: "so I captured this" only when something was actually
  // captured (a lead field or a booked callback). An empty capture after a
  // genuinely failed transfer says the team missed it and nothing was
  // captured; an empty capture with no failed transfer means the caller
  // left before details could be captured. Both used to claim a capture
  // that never happened.
  const capturedSomething =
    hasCapturedLeadFields(input.lead) ||
    Boolean(input.callbackBooking?.startLocal.trim());
  const lines: string[] = [
    staff
      ? `${input.businessName}: ${staff.partner} partner staff called. This is not a new lead, and there was no missed warm handoff.`
      : claim
      ? `${input.businessName}: ${claim.partnerName} claim call for ${claim.leadLabel}. Our AI answered ${claim.partnerName}'s claim call.`
      : outbound
        ? INTAKE_OUTBOUND_SUMMARY_TITLE
        : reachedMachine
          ? `${input.businessName}: Live-transfer referral (AI intake), the client's line went to voicemail, so there was nobody to capture.`
          : capturedSomething
            ? `${input.businessName}: ${INTAKE_CAPTURED_HEADER_WORDING}`
            : input.transferFailed === true
              ? `${input.businessName}: ${INTAKE_MISSED_NO_DETAILS_HEADER_WORDING}`
              : `${input.businessName}: ${INTAKE_CALLER_HUNG_UP_HEADER_WORDING}`
  ];
  if (input.brandDisplayName?.trim()) {
    lines.push(`Brand: ${input.brandDisplayName.trim()}`);
  }
  if (claim) {
    lines.push(claimConfirmationLine(claim.confirmed));
  }
  const booking = !hideLead && !outbound ? input.callbackBooking : undefined;
  if (booking && booking.startLocal.trim()) {
    const who = booking.withName?.trim();
    lines.push(
      `Callback booked: ${booking.startLocal.trim()}${who ? ` (phone call back with ${who})` : ""}`
    );
  }
  if (staff) {
    lines.push("Outcome: partner staff, not a lead");
  } else if (claim) {
    // A partner claim call is the partner's robot, not a lead and not a
    // transfer. Even when the robot connected the AI to the seller's
    // mailbox, the owner reads one honest line, never a voicemail outcome.
    lines.push(CLAIM_CALL_OUTCOME_LINE);
  } else if (voicemailOutcome !== "not_voicemail") {
    // A voicemail is a no-live-answer: the lead's follow-up text, when the
    // flow has one, has not been sent yet (this SMS goes out at hangup). The
    // clause is the author's way to say that text follows, on every voicemail
    // wording, including "no message left" and "being left". A live answer
    // that spoke gets no clause: the note is a no-answer note, so it only
    // attaches to the silent live line and the screener line below. Inbound
    // alerts ignore the clause: it is a place_ai_call field, and a partner
    // transfer is not that step.
    const base =
      voicemailOutcome === "voicemail_left"
        ? "Outcome: reached voicemail, left the scripted message"
        : voicemailOutcome === "voicemail_being_left"
          ? // The platform speaks the script AFTER the media stream (and so
            // this alert) is torn down; the call page shows the final result.
            "Outcome: reached voicemail, the scripted message is being left"
          : "Outcome: reached voicemail, no message left";
    lines.push(outcomeWithNoAnswerNote(base, input.noAnswerSummaryNote, outbound));
  } else if (
    outbound &&
    input.callerTurns !== undefined &&
    input.callDurationSec !== undefined
  ) {
    // A live answer has no proven voicemail verdict, so the Outcome line
    // says whether the lead actually spoke. Zero caller turns means the
    // line was answered and nobody said anything; the duration is the whole
    // call, rounded to the nearest second, and the flow's no-answer note
    // rides the silent line the same way it rides the voicemail line. A
    // caller that spoke under a provisional machine stamp is a screener,
    // not the lead: the line says so and carries the note, because the run
    // went no_answer. A lead that spoke gets no note. Inbound alerts keep
    // the old shape: the transfer partner's line is not the lead, and a
    // live-transfer summary never carried an Outcome line.
    lines.push(
      input.voicemail?.detected === true && input.callerTurns > 0
        ? outcomeWithNoAnswerNote(
            `Outcome: a call screener answered, nobody came on the line (${Math.round(input.callDurationSec)} s)`,
            input.noAnswerSummaryNote,
            outbound
          )
        : input.callerTurns > 0
          ? "Outcome: spoke with the lead."
          : outcomeWithNoAnswerNote(
              `Outcome: answered, nobody spoke (${Math.round(input.callDurationSec)} s)`,
              input.noAnswerSummaryNote,
              outbound
            )
    );
  }
  // Outbound follow-up only: the business name rides its own line after
  // the Outcome line (or right after the title when there is no Outcome
  // line), so the caps title is the first thing the owner sees. A blank
  // name stays out: it would read as a stray blank line, and the old
  // header carried no name for it either.
  if (outbound && input.businessName.trim()) {
    lines.push(input.businessName);
  }
  // What the platform already knew, before anything the conversation added.
  // Labels are distinct from the captured-field labels below on purpose, so a
  // CRM email and a spoken-on-the-call email can never collide into one line.
  const knownName = input.known?.name?.trim() ?? "";
  const leadE164 = input.leadE164?.trim() ?? "";
  if (knownName || leadE164) {
    lines.push(`Lead: ${knownName && leadE164 ? `${knownName} (${leadE164})` : knownName || leadE164}`);
  }
  const knownEmail = input.known?.email?.trim() ?? "";
  if (knownEmail) lines.push(`Lead email: ${knownEmail}`);
  // A garbled source files as "RealRealEstateAgents com"; the line shows
  // the canonical site instead. Clean values pass through unchanged. A
  // business with a display-name override shows its own spelling here.
  const knownSource = input.known?.leadSource?.trim() ?? "";
  const sourceOverrides = overridesFromVars(input.runVars);
  if (knownSource) {
    lines.push(`Lead source: ${canonicalLeadSourceName(knownSource, sourceOverrides)}`);
  }
  // Render known fields first in a stable order, then any custom captured
  // fields (capture_lead honors the chain's ai_takeover.capture_fields, so the
  // SMS must surface whatever the AI stored, not just the standard five).
  // The same lines ride the digest below, so the two can never disagree.
  // A claim call has no captured lead to show: the caller was the
  // partner's claim system, so the captured block stays out entirely.
  // Otherwise the captured fields render with the run vars, so a
  // heard-on-the-call street outranks the briefing street (#2397).
  // A failed live transfer with a caller who spoke: the AI asked for the
  // caller's name and best callback number on the call, and the team gets
  // it here through the existing alert. The block shows only when the
  // transfer failed AND the caller spoke (the same condition call-end
  // uses for transfer_failed_live_lead); a silent line gets nothing, and
  // a teammate pickup (no transfer_failed) leaves the summary untouched.
  // The captured callback_phone renders through this block, never also
  // as a raw generic line, so the number appears exactly once.
  const showTransferBlock =
    !hideLead && input.transferFailed === true && (input.callerTurns ?? 0) > 0; // pragma: allowlist secret
  // The forward path keeps the number in "phone"; it stands in for
  // callback_phone only when the model did not record one separately.
  const phoneAsCallback =
    showTransferBlock &&
    input.phoneIsCallback === true &&
    !(input.lead.callback_phone ?? "").trim() &&
    Boolean((input.lead.phone ?? "").trim());
  const transferLead: CapturedLead = phoneAsCallback
    ? { ...input.lead, callback_phone: input.lead.phone ?? "" }
    : input.lead;
  const capturedLines = hideLead
    ? []
    : renderedCapturedFieldLines(
        input.lead,
        input.runVars,
        showTransferBlock
          ? new Set(phoneAsCallback ? ["callback_phone", "phone"] : ["callback_phone"])
          : undefined
      );
  lines.push(...capturedLines);
  if (showTransferBlock) {
    lines.push(
      ...transferCallbackLines({
        lead: transferLead,
        transferCallerIdE164: input.transferCallerIdE164,
        transferBusinessNumbers: input.transferBusinessNumbers
      })
    );
  }
  // The flow's own briefing, verbatim, and OUTBOUND ONLY. On an outbound
  // `place_ai_call` the note is the flow's rendered `contextTemplate` (name,
  // source site, buy/sell intent, price when known), which is exactly the
  // knowledge the owner is missing. On an INBOUND live transfer the same
  // field holds model-only instruction text stamped from the partner alert,
  // so rendering it there would push prompt language into an owner SMS that
  // is otherwise unchanged by this feature (Bugbot, PR #1600).
  const note = outbound ? input.flowContextNote?.trim() ?? "" : "";
  // The briefing renders as the flow wrote it, with one exception: a
  // garbled source name inside it is canonicalized, so the owner never
  // reads "RealRealEstateAgents com" where the flow meant the site. A
  // business with a display-name override sees its own spelling here, and
  // the bare vendor name ("(source: ReferralExchange)") becomes the display
  // name too, so the model-facing briefing never carries the internal name.
  if (note) {
    lines.push(
      `Call briefing: ${applyOwnerFacingSourceNames(
        canonicalizeLeadSourceMentions(note, sourceOverrides),
        sourceOverrides
      )}`
    );
  }
  // Partner announcement details ride every inbound live-transfer
  // summary, including an empty capture: when the caller hung up during
  // the ring, the referral text (property, price, location) is often the
  // ONLY detail the team gets. Wrapper stripped; see
  // partnerReferralDetails. Outbound keeps the Call briefing line above.
  const referralDetails = !outbound && !hideLead
    ? partnerReferralDetails(input.flowContextNote)
    : null;
  if (referralDetails) {
    lines.push(
      `Referral details: ${applyOwnerFacingSourceNames(
        canonicalizeLeadSourceMentions(referralDetails, sourceOverrides),
        sourceOverrides
      )}`
    );
  }
  // The transfer partner's line is the caller on a claim call, not a
  // transfer to label, so the line stays out there too.
  if (!hideLead && input.transferFromE164 && input.transferFromE164.trim()) {
    lines.push(`Transferred via: ${input.transferFromE164.trim()}`);
  }
  if (labeledTranscript.trim()) {
    lines.push("", "Transcript:", labeledTranscript.trim());
  }
  const text = lines.join("\n");
  const headed = input.runVars !== undefined ? applyStandardLeadHeader(text, input.runVars) : text;
  // The referral text often carries the street the call never captured
  // (the flow briefed the call with it). When neither the capture nor the
  // run vars supplied a real address, use the one from the briefing, which
  // is outbound-only for the same reason the briefing line is. The capture
  // and the run vars both outrank it: this only fills a missing line, or
  // replaces a coarse one (city and ZIP) that the header stamped from the
  // run vars.
  let withBriefingAddress = headed;
  if (outbound) {
    const street = streetAddressInText(input.flowContextNote ?? "");
    if (street) withBriefingAddress = replaceCoarseAddressLine(withBriefingAddress, street);
  }
  // The "What was said" digest, built at hangup from the live turns. It
  // sits above the transcript so the owner reads the gist without opening
  // the dashboard, and it survives the trim below, which only ever drops
  // transcript turns. A voicemail has no live conversation to digest: the
  // mailbox greeting and the scripted message are not what the caller said.
  // Without a transcript the block lands at the end of the body instead.
  let withDigest = withBriefingAddress;
  const digest = reachedMachine
    ? null
    : buildWhatWasSaidDigest({ transcript: labeledTranscript });
  if (digest) {
    const digestLines = withBriefingAddress.split("\n");
    const transcriptIdx = digestLines.findIndex((line) => line === "Transcript:");
    if (transcriptIdx >= 0) {
      digestLines.splice(transcriptIdx, 0, ...digest, "");
    } else {
      digestLines.push("", ...digest);
    }
    withDigest = digestLines.join("\n");
  }
  // A captured field or briefing can still hold a flow reason code. Replace
  // it before the length cap so a sliced token cannot leak through.
  const guarded = guardOwnerFacingAlertText(withDigest);
  // Safety net: a business with a display-name override never sees the
  // internal vendor name anywhere in its owner-facing output, in whatever
  // spelling the flow or the transcript used. A tenant with no override
  // is unchanged. A second pass is a no-op, so the briefing line above
  // already carrying the display name is untouched.
  const named = applyOwnerFacingSourceNames(guarded, sourceOverrides);
  // Backticks are ASCII but not GSM-7. Rewrite them BEFORE the segment
  // trim: otherwise a long summary whose only non-GSM chars are ticks is
  // measured as UCS-2 and cut to 670 chars, then the later rewrite would
  // have fit the untrimmed body as GSM-7.
  const gsmNamed = named.replace(/`/g, "'");
  const budget = input.starFrame
    ? Math.max(0, input.maxChars - STAR_FRAME_CHARS)
    : input.maxChars;
  // Trim the transcript to the segment cap BEFORE the length cap: the
  // length slice cuts the tail, so slicing first would cut the closing
  // promise and address the middle trim exists to keep. The transcript
  // sits last, so trimming eats it first and the header, outcome, lead,
  // briefing, and digest survive.
  const frame = (text: string): string =>
    input.starFrame ? `${STAR_ROW}\n${text.trim()}\n${STAR_ROW}` : text;
  const trimmed = trimIntakeTranscriptMiddle(gsmNamed, frame);
  const body = trimmed.length > budget ? trimmed.slice(0, budget) : trimmed;
  return frame(body);
}
