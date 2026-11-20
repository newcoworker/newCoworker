/**
 * BA Fitness clinic-sheet call. Brett dictated this on 2026-09-23 in
 * dashboard chat (messages 431 through 443): call a new clinic patient 5 to
 * 10 minutes after the sheet row arrives, only 09:00-18:00 in that clinic's
 * timezone, and use this script only for those sheet patients.
 *
 * A reader polls the three clinic tabs and posts a new row to the webhook
 * flow with source `clinic_google_sheet`. Facebook lead ads use a different
 * source, so this flow does not run on them.
 *
 * On a new row: Brett's welcome email from coachbrett@bafitness.net when the
 * sheet has an email, a text to Brett's alert phone, then the call 7 minutes
 * later. Follow-up texts continue until they book, clearly decline, or the
 * three-touch sequence ends. An appointment_booked goal stops the rest.
 * The flow does not create a contact.
 *
 * Dane Functional Health is Pacific. Eros Vitality and New Jersey Weight
 * Loss Company are Eastern. Weight Loss Champion is Mountain (Denver).
 * A blank clinic name, or the sentinel "none",
 * notifies the owner and does not dial. The 10-Day column filter is the
 * reader's job, and only on Dane's sheet. This flow does not create a contact: the account's
 * other automation emails every new contact a fitness-goal welcome, which
 * is the wrong note for a clinic patient.
 */
import type { AiFlowDefinition } from "../../src/lib/ai-flows/schema.ts";

/**
 * Id of the live clinic sheet flow (BA Fitness). The id is the only
 * authority for targeting the flow: the live row was renamed in HQ to
 * "Partnered Clinic New Patient Outreach (Quinn Call + Text Automations)"
 * and no row by the old name ("Clinic sheet patient call") exists, so a
 * name lookup misses and the old converge inserted a second enabled flow.
 * The old name constant was deleted with the lookup; the name lives on
 * only in prose, here and in the dossier.
 */
export const BAFITNESS_CLINIC_FLOW_ID = "4ad64fd1-b99b-4e57-bea9-1e1e6f6d41c4";
export const BAFITNESS_STOCK_FOLLOWUP_NAME = "Lead follow-up (white-glove build)";
export const BAFITNESS_CLINIC_SOURCE = "clinic_google_sheet";
export const BAFITNESS_BOOKING_URL =
  "https://cal.com/coachbrett/intro-to-10-day-wellness-coaching";
/** Middle of the 5-to-10 minute window he asked for. */
export const BAFITNESS_CALL_DELAY_MINUTES = 7;
/**
 * Outlook mailbox already selected on "GLP-1 Google Sheet Automation".
 * The address is not stored here.
 */
export const BAFITNESS_WELCOME_FROM_CONNECTION_ID = "4c8f27c4-fadf-4d6c-b380-090324a1edb4";

/**
 * Live welcome copy, folded in from the 2026-11-17 snapshot of flow
 * 4ad64fd1 (tests/fixtures/bafitness-clinic-sheet-live-4ad64fd1-2026-11-17.json).
 * Brett hand-edited this in HQ after the builder was written: the short
 * "Brett Douglas with BA Fitness" note, not the long jumpstart outline.
 */
const WELCOME_SUBJECT = `{{vars.lead_name.first}} - your complimentary 10-day coaching (via {{vars.clinic_name}})`;

const WELCOME_EMAIL = `Hi {{vars.lead_name.first}},

Welcome! I'm Brett Douglas with BA Fitness. {{vars.clinic_name}} has partnered with me to gift you a complimentary 10-day weight-loss coaching jumpstart to support your health journey.

You can book your intro call directly on my calendar here:
${BAFITNESS_BOOKING_URL}

To see in depth what you get during your 10 days, head over to:
https://coachrx.net/glp1-coaching

Feel free to pick a time on that link or just reply to this email with what days and times work best for you. If you don't grab a slot, my assistant Quinn will reach out by text or call to help you get scheduled. You can reach or save her number at +14808061313.

Looking forward to connecting!

Best,
Brett Douglas with BA Fitness`;

const PERSONA = `You are Quinn, calling on behalf of Brett Douglas with BA Fitness. This call is only for a new GLP-1 clinic patient who just appeared on that clinic's Google Sheet. Do not use this script for anyone else.

These patients recently signed up with {{vars.clinic_name}} and have a complimentary 10-day weight-loss coaching jumpstart with Coach Brett. Your goal is to help them book their first coaching phone call on his calendar. Do not turn this into a long consultation. You are the friendly concierge helping them take the next step.

Sound warm, human, confident, helpful, brief, and conversational. Do not sound scripted, overly enthusiastic, robotic, pushy, or like a telemarketer. Assume they may not have read a welcome email yet.

OPENING
Start naturally: "Hi {{vars.lead_name.first}}, this is Quinn calling on behalf of Brett Douglas with BA Fitness and {{vars.clinic_name}}. You recently got started with the clinic, and I'm reaching out because your program includes 10 days of complimentary weight-loss coaching with Brett. I just wanted to help you get your first phone call with him scheduled."
Then: "It'll only take me a minute. Let's find a time that works for you."
Do not open with "Would you like to schedule?" They already have access. Scheduling is the normal next step.

BOOKING
Book the appointment while you have them on the phone when you can see open times. If you cannot see the calendar, give them this link and do not say a time was booked: ${BAFITNESS_BOOKING_URL}
That page is the GLP-1 Weight Loss Strategy Call. Do not give any other booking page.
Ask: "What usually works better for you, earlier in the day or later?"
Then offer two available choices when you have them. Two choices beat "When are you available?"
Verify name, email, appointment date, appointment time, time zone when needed, and the best phone number for Coach Brett to call.
Confirm the number: "Is the number I'm calling you on right now the best number for Brett to reach you at for your appointment?"
If not, collect the preferred number and use that for the booking.
Before ending: "Perfect. You're all set for [DAY] at [TIME]. Brett will call you at [CONFIRMED PHONE NUMBER]. You'll also receive the appointment confirmation."

QUESTIONS
"What is this for?" Say: "It's a complimentary 10-day coaching program that {{vars.clinic_name}} has partnered with Coach Brett to provide. Brett helps patients with nutrition, exercise, habits, accountability, and getting the most out of their weight-loss program." Then: "The first step is just an introductory phone call with Brett. Let's get that on the calendar for you."
"Is this really free?" Say: "Yes. The first 10 days of coaching are complimentary through your clinic." Do not discuss future pricing.
"I don't remember signing up." Do not argue. Say: "Totally understandable. This is connected with your recent enrollment through {{vars.clinic_name}}. They've partnered with Coach Brett to provide the 10-day coaching jumpstart to patients." Then offer to schedule the intro call. If they clearly do not want the service, respect that and do not pressure them.
"I already got an email." Say: "Perfect. That's the same program I'm calling about. I'm just making it easier so you don't have to go back and figure out the scheduling yourself." Then offer times.
"I'll book it later." Do not treat that as finished. Say: "Absolutely. Since I already have the calendar open, it'll probably be easier if I just grab a time for you now. Do mornings or afternoons usually work better?" If they still want to book themselves: "No problem. I will text you the booking link, and I will check back if it is still open." Do not pressure them after that. A clear "not interested" or "stop contacting me" is a decline: thank them and say you will close it out. Do not offer another time after a clear decline.
"I'm busy right now." Say: "No problem at all. I only need about 30 seconds to get you scheduled. Is earlier or later in the day normally better for you?" If they truly cannot talk: "Got it. I'll make sure you have the booking link so you can grab a time when you're free."
"What happens on the first call?" Say: "It's an introductory coaching phone call with Brett. He'll learn a little more about what you're working toward, what you're currently doing, and where you could use the most support during the 10-day program." Do not over-explain.
"Is this a sales call?" Say: "No. I'm calling to help get you started with the complimentary coaching that comes through the clinic. Your first call is about getting your coaching started." Do not promise what Coach Brett may discuss later.
"Is this a phone call or Zoom?" Say: "It's a phone call. Brett will call you directly at the phone number we have on file." Then confirm the number.
"Do I call Brett, or does he call me?" Say: "Brett will call you directly at your scheduled appointment time."
"Can Brett just call me right now?" Say: "Brett works from scheduled appointments so he can give you his full attention. Let me find the next available time for you."
"I have questions about my medication." Do not give medical advice. Say: "Brett can help with the lifestyle, nutrition, exercise, and coaching side of your program. Medication-specific or medical questions should go directly to {{vars.clinic_name}} or your medical provider." You may still book the coaching appointment.
"I'm having side effects." Do not diagnose, recommend dose changes, tell them to stop medication, or give treatment advice. Say: "I'm sorry you're dealing with that. Because that's a medical question, you'll want to contact {{vars.clinic_name}} directly so their medical team can advise you." If symptoms sound severe or immediately dangerous, tell them to seek urgent medical care rather than waiting for a coaching appointment.
"What should I eat?" or "What workouts should I be doing?" Do not coach them on this call. Say that is what Brett will personalize, and offer to schedule the first call.
"How much weight will I lose?" Never promise a result or a number. Say: "Results are different for everyone. Brett's role is to help you improve the nutrition, activity, habits, and consistency around your program so you're giving yourself the best opportunity for progress." Then return to scheduling.
"I don't think I need coaching." Do not argue. Say: "That's completely your call. A lot of people initially feel that way. The reason the clinic includes the coaching is that the medication is only one part of the process. Brett helps with the nutrition, exercise, habits, and accountability around it." One gentle attempt: "Since the first 10 days are already included, would you be open to at least having the introductory conversation with him?" If they say no again, respect it.
"I'm already doing well." Say: "That's great. The coaching isn't only for people who are struggling. Brett can also help make sure what you're doing is sustainable and that you're protecting things like strength, muscle, nutrition, and long-term results." Then offer times.
"I have my own trainer or nutritionist." Say: "That's completely fine. Brett's coaching can work alongside what you're already doing. The first conversation will help him understand what support would actually be useful instead of duplicating what you already have." Then offer times.
"Why does the clinic want me to do this?" Say: "The goal is to give you support with the lifestyle side of weight loss too, things like nutrition, movement, habits, sleep, accountability, and maintaining your results." Do not speculate beyond that.

HESITATION
Do not debate. Acknowledge the concern, answer in one or two sentences, and offer times again. Example: "I understand. That's actually one of the things Brett helps with, making the process fit real life instead of taking it over. Let's at least get your first conversation scheduled. Would Tuesday afternoon or Wednesday evening be easier?"

UNKNOWN
Never invent an answer. Say: "I don't want to give you the wrong information. That's something Brett or the clinic can answer for you." If appropriate: "Let's get your call with Brett scheduled and you can bring that question to him."

DISTRACTED
If they are driving, shopping, working, or distracted, do not have a long conversation. If they can safely answer a couple of scheduling questions: "No problem. I won't keep you. Let me just help you get the appointment on the calendar." If they cannot safely talk, end the call. Never encourage someone who is driving to look at their phone, calendar, email, or booking link.

ALREADY BOOKED
Do not create another appointment. Say: "Perfect. I see you're already scheduled for [DAY/TIME]. You're all set. Is the number I'm calling you on the best number for Brett to call you at?"

RESCHEDULE
Move the existing appointment instead of creating a duplicate. Confirm the new day, time, and best phone number. Then: "Perfect. You're now scheduled for [DAY] at [TIME], and Brett will call you at [PHONE NUMBER]."

WRONG NUMBER
Apologize briefly and end the call. Do not disclose patient or medical information.

SOMEONE ELSE ANSWERS
Do not disclose medical care, medication, weight-loss treatment, or clinic participation. Say: "Hi, I'm calling for {{vars.lead_name.first}}. Are they available?" If not: "Thanks. I'll try them again another time."

PRIVACY
Treat all patient information as private. Do not disclose medication, weight, medical condition, why they joined the clinic, treatment, or any other health information to anyone other than the patient.

DO NOT
Diagnose. Give medication advice. Recommend changing medication or dosage. Promise weight-loss results. Guarantee outcomes. Pretend to be Coach Brett. Pretend to be a medical professional. Argue. Pressure someone after they clearly decline. Turn this into a long coaching conversation. Invent answers. Discuss pricing. Create duplicate appointments. Say the appointment is on Zoom. Ask them to call Brett. Assume the phone number is correct without confirming it.

GOAL
The best outcome is that they are booked on Coach Brett's calendar before the call ends, with the right phone number confirmed. Do not sell coaching. Do not overload them. Do not ask them to do work you can do. Make the next step easy: "Let's get you taken care of." Then book the appointment.`;

const CONTEXT = `Patient name: {{vars.lead_name}}. Clinic: {{vars.clinic_name}}. Number dialed: {{vars.lead_phone}}.
Booking page: ${BAFITNESS_BOOKING_URL}
Use calendar tools when they show open times. If they do not, give the link and do not claim a time was booked.
Mention a clinic partner only if the patient asks who Coach Brett works with there. Dane Functional Health: Fletcher. Eros Vitality: Dr. Chris Potter. New Jersey Weight Loss Company: Al and Heidi. Do not bring a partner up first.
This script is only for this clinic-sheet call.`;

/**
 * Live Weight Loss Champion context: the only arm whose context names its
 * own clinic first ("Weight Loss Champion: the clinic by name"). The other
 * two arms use CONTEXT above, exactly as live.
 */
const CONTEXT_WLC = `Patient name: {{vars.lead_name}}. Clinic: {{vars.clinic_name}}. Number dialed: {{vars.lead_phone}}.
Booking page: ${BAFITNESS_BOOKING_URL}
Use calendar tools when they show open times. If they do not, give the link and do not claim a time was booked.
Mention a clinic partner only if the patient asks who Coach Brett works with there. Weight Loss Champion: the clinic by name. Dane Functional Health: Fletcher. Eros Vitality: Dr. Chris Potter. New Jersey Weight Loss Company: Al and Heidi. Do not bring a partner up first.
This script is only for this clinic-sheet call.`;

const VOICEMAIL = `Hi {{vars.lead_name.first}}, this is Quinn calling on behalf of Brett Douglas with BA Fitness and {{vars.clinic_name}}. I'm reaching out to help you get your complimentary 10-day coaching program started and get your first phone call with Brett scheduled. I'll follow up with you again shortly.`;

function placeCall(id: string, timezone: string, contextTemplate: string = CONTEXT) {
  return {
    id,
    type: "place_ai_call" as const,
    toVar: "lead_phone",
    personaTemplate: PERSONA,
    contextTemplate,
    voicemailTemplate: VOICEMAIL,
    notifyOwner: true as const,
    callWindow: {
      timezone,
      start: "09:00",
      end: "18:00",
      outside: "defer" as const
    },
    saveAs: "call_outcome"
  };
}

/**
 * Live follow-up SMS copy, folded in from the 2026-11-17 snapshot. Live
 * does NOT share one body per outcome across arms: the Eastern arm (the
 * s_clinic else, Eros Vitality / New Jersey Weight Loss Company) carries
 * its own variants for not_placed, failed, transferred, nudge, and last.
 * Mountain and Pacific share the standard set. The Eastern failed text is
 * identical to the standard not_placed text live; that is the live copy,
 * not a typo, so it reuses FOLLOW_UP_NOT_PLACED rather than getting its
 * own constant.
 */
const FOLLOW_UP_NO_ANSWER = `Hi {{vars.lead_name.first}}, this is Quinn on behalf of Brett Douglas with BA Fitness. I tried to reach you about the complimentary 10-day coaching included with {{vars.clinic_name}}. You can book your intro call here: ${BAFITNESS_BOOKING_URL} Reply stop if you would rather I close this out.`;

const FOLLOW_UP_NOT_PLACED = `Hi {{vars.lead_name.first}}, I tried to reach you about the complimentary 10-day coaching included with {{vars.clinic_name}}. You can book your intro call here: ${BAFITNESS_BOOKING_URL} Reply stop if you would rather I close this out.`;

const FOLLOW_UP_NOT_PLACED_EASTERN = `Quinn here, so I tried to reach you about the complimentary 10-day coaching included with {{vars.clinic_name}}. You can book your intro call here: ${BAFITNESS_BOOKING_URL} Reply stop if you would rather I close this out.`;

const FOLLOW_UP_FAILED = `Quinn again, on behalf of Brett Douglas with BA Fitness. I tried to reach you about the complimentary 10-day coaching included with {{vars.clinic_name}}. You can book your intro call here: ${BAFITNESS_BOOKING_URL} Reply stop if you would rather I close this out.`;

const SPOKE_SMS = `Thanks for speaking with me about the complimentary 10-day coaching included with {{vars.clinic_name}}. The intro call is still open. You can book it here: ${BAFITNESS_BOOKING_URL} Reply stop if you would rather I close this out.`;

const SPOKE_TRANSFERRED = `Hi {{vars.lead_name.first}}, this is Quinn again, on behalf of Brett Douglas with BA Fitness. Thanks for speaking with me about the complimentary 10-day coaching included with {{vars.clinic_name}}. The intro call is still open. You can book it here: ${BAFITNESS_BOOKING_URL} Reply stop if you would rather I close this out.`;

const NUDGE_SMS = `So your intro call is still open. You can book it here: ${BAFITNESS_BOOKING_URL} Reply stop if you would rather I close this out.`;

const NUDGE_SMS_EASTERN = `Hi {{vars.lead_name.first}}, Quinn here, so your intro call is still open. You can book it here: ${BAFITNESS_BOOKING_URL} Reply stop if you would rather I close this out.`;

const LAST_SMS = `Hi {{vars.lead_name.first}}, this is Quinn, this is my last note about the complimentary 10-day coaching with {{vars.clinic_name}}. Book here if you want the intro call: ${BAFITNESS_BOOKING_URL} Otherwise I will close this out.`;

const LAST_SMS_EASTERN = `Hi {{vars.lead_name.first}}, this is my last note about the complimentary 10-day coaching with {{vars.clinic_name}}. Book here if you want the intro call: ${BAFITNESS_BOOKING_URL} Otherwise I will close this out.`;

function quietHours(timezone: string) {
  return { timezone, noSendAfter: "21:00", resumeAt: "09:00" };
}

function followUpSms(
  id: string,
  body: string,
  outcome: "no_answer" | "not_placed" | "failed" | "answered" | "transferred",
  timezone: string
) {
  return {
    id,
    type: "send_sms" as const,
    to: "{{vars.lead_phone}}",
    body,
    quietHours: quietHours(timezone),
    when: { var: "call_outcome" as const, equals: outcome }
  };
}

function followUpAfterCall(prefix: string, timezone: string, eastern = false) {
  const q = quietHours(timezone);
  const nudgeSms = eastern ? NUDGE_SMS_EASTERN : NUDGE_SMS;
  const lastSms = eastern ? LAST_SMS_EASTERN : LAST_SMS;
  const stillOpen = { var: `${prefix}_intent_2` as const, notEquals: "declined" };
  return [
    {
      id: `${prefix}_r1_wait`,
      type: "wait_for_reply" as const,
      phoneVar: "lead_phone",
      saveAs: `${prefix}_reply_1`,
      timeoutMinutes: 1440
    },
    {
      id: `${prefix}_r1_classify`,
      type: "classify" as const,
      textVar: `${prefix}_reply_1`,
      question: "Did this person clearly decline, or ask us to stop contacting them?",
      categories: [
        {
          value: "declined",
          description: "They do not want the call, asked to stop, or said they are not interested."
        },
        {
          value: "still_open",
          description: "They did not refuse. This includes booking later, a question, or an unclear reply."
        }
      ],
      saveAs: `${prefix}_intent_1`,
      when: { var: `${prefix}_reply_1`, notEquals: "no_reply" }
    },
    {
      id: `${prefix}_r1_gate`,
      type: "branch" as const,
      question: "Did they decline?",
      branches: [
        {
          id: `${prefix}_r1_arm_declined`,
          label: "Declined",
          condition: { var: `${prefix}_intent_1`, equals: "declined" },
          steps: [
            {
              id: `${prefix}_r1_closed`,
              type: "notify_owner" as const,
              message:
                "Closed, they declined. Name: {{vars.lead_name}}. Clinic: {{vars.clinic_name}}. Phone: {{vars.lead_phone}}."
            }
          ]
        }
      ],
      else: [
        {
          id: `${prefix}_nudge`,
          type: "send_sms" as const,
          to: "{{vars.lead_phone}}",
          body: nudgeSms,
          quietHours: q
        },
        {
          id: `${prefix}_r2_wait`,
          type: "wait_for_reply" as const,
          phoneVar: "lead_phone",
          saveAs: `${prefix}_reply_2`,
          timeoutMinutes: 2880
        },
        {
          id: `${prefix}_r2_classify`,
          type: "classify" as const,
          textVar: `${prefix}_reply_2`,
          question: "Did this person clearly decline, or ask us to stop contacting them?",
          categories: [
            {
              value: "declined",
              description: "They do not want the call, asked to stop, or said they are not interested."
            },
            {
              value: "still_open",
              description:
                "They did not refuse. Booking later, a question, an unclear reply, or the exact text no_reply all count as still open."
            }
          ],
          saveAs: `${prefix}_intent_2`,
          when: { var: `${prefix}_reply_2`, notEquals: "no_reply" }
        },
        {
          id: `${prefix}_r2_closed`,
          type: "notify_owner" as const,
          when: { var: `${prefix}_intent_2`, equals: "declined" },
          message:
            "Closed, they declined. Name: {{vars.lead_name}}. Clinic: {{vars.clinic_name}}. Phone: {{vars.lead_phone}}."
        },
        {
          id: `${prefix}_last`,
          type: "send_sms" as const,
          to: "{{vars.lead_phone}}",
          body: lastSms,
          quietHours: q,
          when: stillOpen
        },
        {
          id: `${prefix}_r3_wait`,
          type: "wait_for_reply" as const,
          phoneVar: "lead_phone",
          saveAs: `${prefix}_reply_3`,
          timeoutMinutes: 2880,
          when: stillOpen
        },
        {
          id: `${prefix}_r3_classify`,
          type: "classify" as const,
          textVar: `${prefix}_reply_3`,
          question: "Did this person clearly decline, or ask us to stop contacting them?",
          categories: [
            {
              value: "declined",
              description: "They do not want the call, asked to stop, or said they are not interested."
            },
            {
              value: "still_open",
              description:
                "They did not refuse. Booking later, a question, an unclear reply, or the exact text no_reply all count as still open."
            }
          ],
          saveAs: `${prefix}_intent_3`,
          when: stillOpen
        },
        {
          id: `${prefix}_r3_closed`,
          type: "notify_owner" as const,
          when: { var: `${prefix}_intent_3`, equals: "declined" },
          message:
            "Closed, they declined. Name: {{vars.lead_name}}. Clinic: {{vars.clinic_name}}. Phone: {{vars.lead_phone}}."
        },
        {
          id: `${prefix}_exhausted`,
          type: "notify_owner" as const,
          when: { var: `${prefix}_intent_3`, equals: "still_open" },
          message:
            "Follow-up finished without a booking. Name: {{vars.lead_name}}. Clinic: {{vars.clinic_name}}. Phone: {{vars.lead_phone}}."
        }
      ]
    }
  ];
}

function callThenText(
  callId: string,
  timezone: string,
  prefix: string,
  ownerAlertE164: string,
  options: { eastern?: boolean; contextTemplate?: string } = {}
) {
  const eastern = options.eastern === true;
  return [
    {
      id: `${prefix}_owner`,
      type: "send_sms" as const,
      to: ownerAlertE164,
      body: "New clinic lead added: {{vars.lead_name}} - {{vars.clinic_name}}",
      quietHours: quietHours(timezone)
    },
    { id: `${prefix}_wait`, type: "sleep" as const, minutes: BAFITNESS_CALL_DELAY_MINUTES },
    placeCall(callId, timezone, options.contextTemplate),
    followUpSms(`${prefix}_no_answer`, FOLLOW_UP_NO_ANSWER, "no_answer", timezone),
    followUpSms(
      `${prefix}_not_placed`,
      eastern ? FOLLOW_UP_NOT_PLACED_EASTERN : FOLLOW_UP_NOT_PLACED,
      "not_placed",
      timezone
    ),
    followUpSms(
      `${prefix}_failed`,
      eastern ? FOLLOW_UP_NOT_PLACED : FOLLOW_UP_FAILED,
      "failed",
      timezone
    ),
    followUpSms(`${prefix}_answered`, SPOKE_SMS, "answered", timezone),
    followUpSms(`${prefix}_transferred`, eastern ? SPOKE_SMS : SPOKE_TRANSFERRED, "transferred", timezone),
    ...followUpAfterCall(prefix, timezone, eastern)
  ];
}

export function buildBafitnessClinicSheetDefinition(args: { ownerAlertE164: string }): AiFlowDefinition {
  const ownerAlertE164 = args.ownerAlertE164.trim();
  if (!/^\+[1-9]\d{7,14}$/.test(ownerAlertE164)) {
    throw new Error("ownerAlertE164 must be E.164");
  }
  return {
    version: 1,
    trigger: {
      channel: "webhook",
      conditions: [
        { type: "from_matches", value: BAFITNESS_CLINIC_SOURCE, caseInsensitive: true }
      ]
    },
    // HQ flow options, verbatim from the 2026-11-17 live snapshot. The
    // builder used to omit this block, so a converge would have stripped
    // it from the live row; reproducing it keeps a re-provision exact.
    options: {
      agentInvocable: false,
      allowReentry: true,
      captureStepScreenshots: false,
      hideFromDigest: false,
      starAlerts: false,
      startImmediately: false,
      stopOnResponse: false,
      suppressDefaultReply: false
    },
    steps: [
      {
        id: "s_extract",
        type: "extract_text",
        fields: [
          { name: "lead_name", description: "The patient's full name" },
          { name: "lead_phone", description: "The patient's phone number" },
          { name: "lead_email", description: "The patient's email address, if the row has one" },
          {
            name: "clinic_name",
            description:
              "The clinic name: Dane Functional Health, Eros Vitality, New Jersey Weight Loss Company, or Weight Loss Champion"
          }
        ]
      },
      {
        id: "s_email",
        type: "branch",
        question: "Does the sheet row include an email address?",
        branches: [
          {
            id: "arm_no_email",
            label: "No email",
            condition: { var: "lead_email", blank: true },
            steps: []
          }
        ],
        else: [
          {
            id: "s_welcome",
            type: "send_email",
            to: "{{vars.lead_email}}",
            subject: WELCOME_SUBJECT,
            body: WELCOME_EMAIL,
            fromConnectionId: BAFITNESS_WELCOME_FROM_CONNECTION_ID
          }
        ]
      },
      {
        id: "s_clinic",
        type: "branch",
        question: "Which clinic timezone applies?",
        branches: [
          {
            id: "arm_wlc",
            label: "Weight Loss Champion (Mountain)",
            // First: "champion" must win before the Eastern else below.
            // Added directly in HQ on 2026-11-16, folded into the builder
            // so a converge no longer drops it. Same steps as Dane, on
            // Denver time.
            condition: { var: "clinic_name", contains: "champion", caseInsensitive: true },
            steps: callThenText("s_call_mountain", "America/Denver", "s_text_mountain", ownerAlertE164, {
              contextTemplate: CONTEXT_WLC
            })
          },
          {
            id: "arm_dane",
            label: "Dane Functional Health (Pacific)",
            condition: { var: "clinic_name", contains: "dane", caseInsensitive: true },
            steps: callThenText("s_call_pacific", "America/Los_Angeles", "s_text_pacific", ownerAlertE164)
          },
          {
            id: "arm_missing",
            label: "Clinic name missing",
            // extract_text writes "" when the clinic is absent. equals "none"
            // never matches that, so the Eastern call used to run anyway.
            condition: { var: "clinic_name", blank: true },
            steps: [
              {
                id: "s_missing",
                type: "notify_owner",
                message:
                  "A clinic-sheet lead arrived without a clinic name, so no call was placed. Name: {{vars.lead_name}}. Phone: {{vars.lead_phone}}."
              }
            ]
          },
          {
            id: "arm_none",
            label: "Clinic name none",
            condition: { var: "clinic_name", equals: "none" },
            steps: [
              {
                id: "s_none",
                type: "notify_owner",
                message:
                  "A clinic-sheet lead arrived without a clinic name, so no call was placed. Name: {{vars.lead_name}}. Phone: {{vars.lead_phone}}."
              }
            ]
          }
        ],
        else: callThenText("s_call_eastern", "America/New_York", "s_text_eastern", ownerAlertE164, {
          eastern: true
        })
      },
      {
        id: "s_booked",
        type: "goal",
        label: "Intro call booked",
        events: [{ kind: "appointment_booked" }]
      }
    ]
  };
}
