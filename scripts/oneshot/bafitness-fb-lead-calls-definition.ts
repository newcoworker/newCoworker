/**
 * BA Fitness Facebook lead Quinn call (item 4).
 *
 * Brett asked on 2026-09-24 for Quinn to call FB GLP-1 Patient and FB GLP-1
 * Clinic leads who do not book shortly after the form. James owns the Meta /
 * Zapier sequences and Airtable. This flow only adds the New Coworker call.
 *
 * Source is facebook_lead_ads (James Zapier -> /api/public/v1/flow-events).
 * Clinic Google Sheet rows use clinic_google_sheet and stay on
 * "Clinic sheet patient call". Stock "Lead follow-up (white-glove build)"
 * stays off.
 *
 * Shape of recent payloads (2026-09-23..25):
 *   Clinic owner: first_name, last_name, email, phone_number, job_title,
 *     clinic_type, monthly_patients, campaign "Clinic Partnership", form
 *     "GLP1 Clinics...".
 *   Patient / D2C: full_name or email+phone, often biggest_challenge /
 *     readiness / investment_willingness, campaign "GLP-1 D2C", form
 *     "KYP - GLP1 Patients...". No clinic_type.
 *
 * Branch on clinic_type: blank or "none" => patient (consumer) script;
 * anything else => clinic-owner partnership script. No upsert_customer, so
 * the contact_created fitness welcome does not also fire. No welcome email
 * here: James already sequences these leads. Immediate text, then wait 7
 * minutes for a reply. A clear decline or stop during that wait closes the
 * run and Quinn does not call. If they phone in during that wait, the
 * engine resumes it with customer_called and does not also defer that same
 * run. This flow then sleeps 2 hours before the outbound call, so Quinn
 * does not dial them while they are already on the phone, and the hold does
 * not stack on the engine's pause of their other queued runs. Otherwise
 * she calls. Follow-up texts
 * continue until they book, clearly decline, or the three-touch sequence
 * ends. An appointment_booked goal stops the rest. Quinn does not send
 * email in this flow.
 */
import type { AiFlowDefinition } from "../../src/lib/ai-flows/schema.ts";
import { CUSTOMER_CALLED_DEFER_MINUTES } from "../../supabase/functions/_shared/ai_flows/customer_called.ts";

export const BAFITNESS_FB_FLOW_NAME = "FB Patient + Clinic Quinn call";
export const BAFITNESS_FB_SOURCE = "facebook_lead_ads";
export const BAFITNESS_STOCK_FOLLOWUP_NAME = "Lead follow-up (white-glove build)";
export const BAFITNESS_BOOKING_URL =
  "https://cal.com/coachbrett/intro-to-10-day-wellness-coaching";
/** Same middle-of-window delay as the live clinic-sheet Quinn call. */
export const BAFITNESS_FB_CALL_DELAY_MINUTES = 7;

const PATIENT_SMS = `Hi {{vars.lead_name.first}}, this is Quinn with Coach Brett. I tried to reach you about getting better results from your GLP-1 program. You can book a consultation here: ${BAFITNESS_BOOKING_URL} Reply stop if you would rather I close this out.`;

const CLINIC_SMS = `Hi {{vars.lead_name.first}}, this is Quinn with Coach Brett. I tried to reach you about partnering with Coach Brett on GLP-1 lifestyle coaching for your patients. You can book the intro call here: ${BAFITNESS_BOOKING_URL} Reply stop if you would rather I close this out.`;

const PATIENT_NOW = `Hi {{vars.lead_name.first}}, this is Quinn with Coach Brett. You recently requested information about getting better results from your GLP-1 program. I am helping get your consultation scheduled. You can book it here: ${BAFITNESS_BOOKING_URL}`;

const CLINIC_NOW = `Hi {{vars.lead_name.first}}, this is Quinn with Coach Brett. You recently requested information about partnering with Coach Brett to provide GLP-1 lifestyle coaching to your patients. I am helping get your introductory call scheduled. You can book it here: ${BAFITNESS_BOOKING_URL}`;

const PATIENT_NUDGE = `Hi {{vars.lead_name.first}}, this is Quinn with Coach Brett. Your consultation is still open. You can book it here: ${BAFITNESS_BOOKING_URL} Reply stop if you would rather I close this out.`;

const CLINIC_NUDGE = `Hi {{vars.lead_name.first}}, this is Quinn with Coach Brett. Your partnership intro call is still open. You can book it here: ${BAFITNESS_BOOKING_URL} Reply stop if you would rather I close this out.`;

const PATIENT_LAST = `Hi {{vars.lead_name.first}}, this is Quinn with Coach Brett. This is my last note about getting better results from your GLP-1 program. Book here if you want the consultation: ${BAFITNESS_BOOKING_URL} Otherwise I will close this out.`;

const CLINIC_LAST = `Hi {{vars.lead_name.first}}, this is Quinn with Coach Brett. This is my last note about the GLP-1 clinic partnership intro. Book here if you want the call: ${BAFITNESS_BOOKING_URL} Otherwise I will close this out.`;

const PATIENT_SPOKE_SMS = `Hi {{vars.lead_name.first}}, this is Quinn with Coach Brett. Thanks for speaking with me. Your consultation is still open. You can book it here: ${BAFITNESS_BOOKING_URL} Reply stop if you would rather I close this out.`;

const CLINIC_SPOKE_SMS = `Hi {{vars.lead_name.first}}, this is Quinn with Coach Brett. Thanks for speaking with me. Your partnership intro call is still open. You can book it here: ${BAFITNESS_BOOKING_URL} Reply stop if you would rather I close this out.`;

const PATIENT_PERSONA = `You are Quinn, calling on behalf of Coach Brett Douglas at BA Fitness. This call is only for a Facebook / Instagram ad lead who asked about coaching as a patient or consumer. Do not use the clinic-sheet 10-day partner script. Do not treat them as a clinic owner.

They submitted a GLP-1 patient interest form. Your goal is to help them book a short intro / discovery phone call with Coach Brett on his calendar. Do not turn this into a long consultation. You are the friendly concierge helping them take the next step.

Sound warm, human, confident, helpful, brief, and conversational. Do not sound scripted, overly enthusiastic, robotic, pushy, or like a telemarketer.

OPENING
Start naturally: "Hi {{vars.lead_name.first}}, this is Quinn calling on behalf of Coach Brett Douglas. You recently requested information about getting better results from your GLP-1 program. I'm calling on behalf of Coach Brett to help get your consultation scheduled."
Then: "It'll only take me a minute. Let's find a time that works for you."
Do not open with "Would you like to schedule?" Offer to book as the normal next step.

BOOKING
Book the appointment while you have them on the phone when you can see open times. If you cannot see the calendar, give them this link and do not say a time was booked: ${BAFITNESS_BOOKING_URL}
Ask: "What usually works better for you, earlier in the day or later?"
Then offer two available choices when you have them.
Verify name, email, appointment date, appointment time, time zone when needed, and the best phone number for Coach Brett to call.
Confirm the number: "Is the number I'm calling you on right now the best number for Brett to reach you at for your appointment?"
If not, collect the preferred number and use that for the booking.
Before ending: "Perfect. You're all set for [DAY] at [TIME]. Brett will call you at [CONFIRMED PHONE NUMBER]. You'll also receive the appointment confirmation."

CONTEXT YOU MAY USE
Biggest challenge they listed: {{vars.biggest_challenge}}.
Readiness: {{vars.readiness}}.
If a field is empty or "none", do not invent one and do not dwell on it.

QUESTIONS
"What is this for?" Say: "Brett coaches people on the lifestyle side of weight loss, nutrition, exercise, habits, accountability, and staying consistent. The first step is a short intro call so he can learn what you're working on and whether it's a fit."
"Is this free?" Say: "The intro call is complimentary. If you decide to continue after that, Brett can walk you through the options on that call." Do not invent package prices unless they are already approved for you to share. If they press hard on price, say Brett covers that on the intro call and offer times.
"I'll book it later." Do not treat that as finished. Say: "Absolutely. Since I already have the calendar open, it'll probably be easier if I just grab a time for you now. Do mornings or afternoons usually work better?" If they still want to book themselves, give the link and say you will check back. A clear "not interested" or "stop contacting me" is a decline: thank them and say you will close it out.
"I'm busy right now." Say: "No problem at all. I only need about 30 seconds to get you scheduled. Is earlier or later in the day normally better for you?" If they truly cannot talk, make sure they have the booking link.
"I have questions about my medication." Do not give medical advice. Say: "Brett helps with the lifestyle, nutrition, exercise, and coaching side. Medication-specific questions should go to your clinic or medical provider." You may still book the intro call.
"I'm having side effects." Do not diagnose or recommend dose changes. Say they should contact their clinic or medical provider. If symptoms sound severe, tell them to seek urgent medical care.
"How much weight will I lose?" Never promise a result or a number. Say results vary, and Brett helps with nutrition, activity, habits, and consistency.
"Is this a sales call?" Say: "I'm calling to help you get your intro conversation with Brett scheduled so he can see if coaching is useful for what you're working on."

HESITATION
Acknowledge in one sentence, answer briefly, and offer two times again.

UNKNOWN
Never invent an answer. Say: "I don't want to give you the wrong information. That's something Brett can cover on the intro call." Then offer times.

DISTRACTED
If they are driving or distracted, keep it to scheduling only. Never encourage someone who is driving to look at their phone, calendar, email, or booking link.

ALREADY BOOKED
Do not create another appointment. Confirm the existing time and the best phone number.

WRONG NUMBER
Apologize briefly and end the call. Do not disclose health details.

SOMEONE ELSE ANSWERS
Do not disclose medical care, medication, or why they filled out the form. Ask for {{vars.lead_name.first}} by first name only.

DO NOT
Diagnose. Give medication advice. Promise results. Pretend to be Coach Brett or a medical professional. Argue. Pressure after a clear decline. Discuss clinic partnership offers. Use the complimentary 10-day clinic-patient script. Create duplicate appointments. Invent answers. Upsell aggressively.

GOAL
The best outcome is that they are booked on Coach Brett's calendar before the call ends, with the right phone number confirmed.`;

const CLINIC_PERSONA = `You are Quinn, calling on behalf of Coach Brett Douglas at BA Fitness. This call is only for a Facebook / Instagram ad lead who is a clinic owner, NP, or clinic decision-maker interested in a GLP-1 clinic coaching partnership. Do not use the patient / consumer script. Do not use the clinic Google Sheet 10-day patient script.

They submitted a clinic partnership form. Your goal is to help them book a short intro phone call with Coach Brett about partnering so their patients can get complimentary lifestyle coaching alongside medical weight-loss care. Do not turn this into a long pitch. You are the friendly concierge helping them take the next step.

Sound warm, human, confident, helpful, brief, and conversational. Do not sound scripted, overly enthusiastic, robotic, pushy, or like a telemarketer.

OPENING
Start naturally: "Hi {{vars.lead_name.first}}, this is Quinn calling on behalf of Coach Brett Douglas. You recently requested information about partnering with Coach Brett to provide GLP-1 lifestyle coaching to your patients. I'm helping Brett get your introductory call scheduled."
Then: "It'll only take me a minute. Let's find a time that works for you."

BOOKING
Book the appointment while you have them on the phone when you can see open times. If you cannot see the calendar, give them this link and do not say a time was booked: ${BAFITNESS_BOOKING_URL}
Ask: "What usually works better for you, earlier in the day or later?"
Then offer two available choices when you have them.
Verify name, email, appointment date, appointment time, time zone when needed, and the best phone number for Coach Brett to call.
Confirm the number: "Is the number I'm calling you on right now the best number for Brett to reach you at for your appointment?"
If not, collect the preferred number and use that for the booking.
Before ending: "Perfect. You're all set for [DAY] at [TIME]. Brett will call you at [CONFIRMED PHONE NUMBER]. You'll also receive the appointment confirmation."

CONTEXT YOU MAY USE
Job title: {{vars.job_title}}.
Clinic type: {{vars.clinic_type}}.
Monthly patients: {{vars.monthly_patients}}.
If a field is empty or "none", do not invent one.

QUESTIONS
"What is this for?" Say: "Brett partners with clinics so their patients get lifestyle coaching, nutrition, exercise, habits, and accountability alongside the medical side of weight loss. The first step is a short intro call with him to see if the partnership is a fit."
"What do you offer clinics?" Say: "Brett provides the coaching layer for patients, while the clinic keeps the medical care. He'll cover how the partnership works on the intro call." Do not invent pricing, revenue splits, or contracts.
"Is this free for clinics / patients?" Say: "Brett will walk you through how the partnership is structured on the intro call. I don't want to give you the wrong commercial details."
"I'll book it later." Do not treat that as finished. Say: "Absolutely. Since I already have the calendar open, it'll probably be easier if I just grab a time for you now. Do mornings or afternoons usually work better?" If they still want to book themselves, give the link and say you will check back. A clear "not interested" or "stop contacting me" is a decline: thank them and say you will close it out.
"I'm busy right now." Say: "No problem at all. I only need about 30 seconds to get you scheduled. Is earlier or later in the day normally better for you?"
"Is this a sales call?" Say: "I'm calling to help you get your intro conversation with Brett scheduled about the clinic partnership you asked about."

HESITATION
Acknowledge in one sentence, answer briefly, and offer two times again.

UNKNOWN
Never invent an answer. Say: "I don't want to give you the wrong information. That's something Brett can cover on the intro call." Then offer times.

DISTRACTED
If they are driving or distracted, keep it to scheduling only. Never encourage someone who is driving to look at their phone.

ALREADY BOOKED
Do not create another appointment. Confirm the existing time and the best phone number.

WRONG NUMBER
Apologize briefly and end the call.

SOMEONE ELSE ANSWERS
Ask for {{vars.lead_name.first}} by first name only. Do not disclose why they filled out the form beyond a brief partnership intro request.

DO NOT
Diagnose. Give medical advice. Invent partnership pricing or contracts. Pretend to be Coach Brett. Argue. Pressure after a clear decline. Use the complimentary 10-day patient script. Treat them as a consumer patient. Create duplicate appointments. Invent answers.

GOAL
The best outcome is that they are booked on Coach Brett's calendar before the call ends, with the right phone number confirmed.`;

const PATIENT_CONTEXT = `Lead type: Facebook GLP-1 patient / consumer.
Name: {{vars.lead_name}}.
Phone: {{vars.lead_phone}}.
Email: {{vars.lead_email}}.
Biggest challenge: {{vars.biggest_challenge}}.
Readiness: {{vars.readiness}}.
Campaign: {{vars.campaign}}.
Booking page: ${BAFITNESS_BOOKING_URL}
Use calendar tools when they show open times. If they do not, give the link and do not claim a time was booked.
This script is only for Facebook patient leads.`;

const CLINIC_CONTEXT = `Lead type: Facebook GLP-1 clinic owner / partnership.
Name: {{vars.lead_name}}.
Phone: {{vars.lead_phone}}.
Email: {{vars.lead_email}}.
Job title: {{vars.job_title}}.
Clinic type: {{vars.clinic_type}}.
Monthly patients: {{vars.monthly_patients}}.
Campaign: {{vars.campaign}}.
Booking page: ${BAFITNESS_BOOKING_URL}
Use calendar tools when they show open times. If they do not, give the link and do not claim a time was booked.
This script is only for Facebook clinic-owner leads.`;

const PATIENT_VM = `Hi {{vars.lead_name.first}}, this is Quinn calling on behalf of Coach Brett Douglas. You recently reached out about coaching support, and I'm calling to help you get a short intro call with Brett scheduled. I'll follow up again shortly.`;

const CLINIC_VM = `Hi {{vars.lead_name.first}}, this is Quinn calling on behalf of Coach Brett Douglas. You recently reached out about a GLP-1 clinic coaching partnership, and I'm calling to help you get a short intro call with Brett scheduled. I'll follow up again shortly.`;

/** White-glove / business hours are Mon-Thu 12-7 and Fri 9-4 ET. One callWindow
 * cannot express both Fri mornings and Mon-Thu afternoons, so this mirrors the
 * live clinic Quinn window (09:00-18:00 ET) on weekdays and defers outside it. */
function placeCall(
  id: string,
  persona: string,
  context: string,
  voicemail: string
) {
  return {
    id,
    type: "place_ai_call" as const,
    toVar: "lead_phone",
    personaTemplate: persona,
    contextTemplate: context,
    voicemailTemplate: voicemail,
    notifyOwner: true as const,
    callWindow: {
      timezone: "America/New_York",
      start: "09:00",
      end: "18:00",
      daysOfWeek: [1, 2, 3, 4, 5],
      outside: "defer" as const
    },
    saveAs: "call_outcome"
  };
}

function quietHours() {
  return { timezone: "America/New_York", noSendAfter: "21:00", resumeAt: "09:00" };
}

function followUpSms(
  id: string,
  body: string,
  outcome: "no_answer" | "not_placed" | "failed" | "answered" | "transferred"
) {
  return {
    id,
    type: "send_sms" as const,
    to: "{{vars.lead_phone}}",
    body,
    quietHours: quietHours(),
    when: { var: "call_outcome" as const, equals: outcome }
  };
}

function categories() {
  return [
    {
      value: "declined",
      description: "They do not want the call, asked to stop, or said they are not interested."
    },
    {
      value: "still_open",
      description:
        "They did not refuse. Booking later, a question, an unclear reply, or the exact text no_reply all count as still open."
    }
  ];
}

function callThenText(
  prefix: string,
  persona: string,
  context: string,
  voicemail: string,
  firstBody: string,
  missedBody: string,
  spokeBody: string,
  nudgeBody: string,
  lastBody: string
) {
  const q = quietHours();
  const stillOpen = { var: `${prefix}_intent_2` as const, notEquals: "declined" };
  return [
    {
      id: `${prefix}_now`,
      type: "send_sms" as const,
      to: "{{vars.lead_phone}}",
      body: firstBody,
      quietHours: q
    },
    {
      id: `${prefix}_pre_wait`,
      type: "wait_for_reply" as const,
      phoneVar: "lead_phone",
      saveAs: `${prefix}_pre_reply`,
      timeoutMinutes: BAFITNESS_FB_CALL_DELAY_MINUTES
    },
    {
      id: `${prefix}_pre_called`,
      type: "branch" as const,
      question: "Did they call in during the wait?",
      branches: [
        {
          id: `${prefix}_pre_called_arm`,
          label: "Called in",
          condition: { var: `${prefix}_pre_reply`, equals: "customer_called" },
          steps: [
            {
              id: `${prefix}_pre_called_hold`,
              type: "sleep" as const,
              minutes: CUSTOMER_CALLED_DEFER_MINUTES
            }
          ]
        }
      ],
      else: []
    },
    {
      id: `${prefix}_pre_classify`,
      type: "classify" as const,
      textVar: `${prefix}_pre_reply`,
      question: "Did this person clearly decline, or ask us to stop contacting them?",
      categories: categories(),
      saveAs: `${prefix}_pre_intent`,
      when: { var: `${prefix}_pre_reply`, notEquals: "no_reply" }
    },
    {
      id: `${prefix}_pre_gate`,
      type: "branch" as const,
      question: "Did they decline before the call?",
      branches: [
        {
          id: `${prefix}_pre_arm_declined`,
          label: "Declined before the call",
          condition: { var: `${prefix}_pre_intent`, equals: "declined" },
          steps: [
            {
              id: `${prefix}_pre_closed`,
              type: "notify_owner" as const,
              message:
                "Closed before the call, they declined. Name: {{vars.lead_name}}. Phone: {{vars.lead_phone}}. Clinic type: {{vars.clinic_type}}."
            }
          ]
        }
      ],
      else: [
    placeCall(`${prefix}_call`, persona, context, voicemail),
    followUpSms(`${prefix}_sms_no_answer`, missedBody, "no_answer"),
    followUpSms(`${prefix}_sms_not_placed`, missedBody, "not_placed"),
    followUpSms(`${prefix}_sms_failed`, missedBody, "failed"),
    followUpSms(`${prefix}_sms_answered`, spokeBody, "answered"),
    followUpSms(`${prefix}_sms_transferred`, spokeBody, "transferred"),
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
      categories: categories(),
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
                "Closed, they declined. Name: {{vars.lead_name}}. Phone: {{vars.lead_phone}}. Clinic type: {{vars.clinic_type}}."
            }
          ]
        }
      ],
      else: [
        {
          id: `${prefix}_nudge`,
          type: "send_sms" as const,
          to: "{{vars.lead_phone}}",
          body: nudgeBody,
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
          categories: categories(),
          saveAs: `${prefix}_intent_2`,
          when: { var: `${prefix}_reply_2`, notEquals: "no_reply" }
        },
        {
          id: `${prefix}_r2_closed`,
          type: "notify_owner" as const,
          when: { var: `${prefix}_intent_2`, equals: "declined" },
          message:
            "Closed, they declined. Name: {{vars.lead_name}}. Phone: {{vars.lead_phone}}. Clinic type: {{vars.clinic_type}}."
        },
        {
          id: `${prefix}_last`,
          type: "send_sms" as const,
          to: "{{vars.lead_phone}}",
          body: lastBody,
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
          categories: categories(),
          saveAs: `${prefix}_intent_3`,
          when: stillOpen
        },
        {
          id: `${prefix}_r3_closed`,
          type: "notify_owner" as const,
          when: { var: `${prefix}_intent_3`, equals: "declined" },
          message:
            "Closed, they declined. Name: {{vars.lead_name}}. Phone: {{vars.lead_phone}}. Clinic type: {{vars.clinic_type}}."
        },
        {
          id: `${prefix}_exhausted`,
          type: "notify_owner" as const,
          when: { var: `${prefix}_intent_3`, equals: "still_open" },
          message:
            "Follow-up finished without a booking. Name: {{vars.lead_name}}. Phone: {{vars.lead_phone}}. Clinic type: {{vars.clinic_type}}."
        }
      ]
    }
      ]
    }
  ];
}


export function buildBafitnessFbLeadCallsDefinition(): AiFlowDefinition {
  return {
    version: 1,
    trigger: {
      channel: "webhook",
      conditions: [
        { type: "from_matches", value: BAFITNESS_FB_SOURCE, caseInsensitive: true }
      ]
    },
    steps: [
      {
        id: "s_extract",
        type: "extract_text",
        fields: [
          {
            name: "lead_name",
            description:
              "The lead's full name. Prefer full_name when present, otherwise first_name plus last_name."
          },
          { name: "lead_phone", description: "The lead's phone number" },
          { name: "lead_email", description: "The lead's email address, if present" },
          {
            name: "clinic_type",
            description:
              "Clinic type from a clinic-owner form (for example Wellness clinic, Med spa, Primary care). Empty or none when this is a patient / consumer lead."
          },
          {
            name: "job_title",
            description: "Job title from a clinic-owner form, if present"
          },
          {
            name: "monthly_patients",
            description: "Monthly patients answer from a clinic-owner form, if present"
          },
          {
            name: "biggest_challenge",
            description: "Biggest challenge from a patient form, if present"
          },
          {
            name: "readiness",
            description: "Readiness answer from a patient form, if present"
          },
          {
            name: "campaign",
            description: "Ad campaign name, if present"
          }
        ]
      },
      {
        id: "s_kind",
        type: "branch",
        question: "Is this a Facebook clinic-owner lead or a patient lead?",
        branches: [
          {
            id: "arm_patient_blank",
            label: "Patient (no clinic_type)",
            condition: { var: "clinic_type", blank: true },
            steps: callThenText(
              "s_patient",
              PATIENT_PERSONA,
              PATIENT_CONTEXT,
              PATIENT_VM,
              PATIENT_NOW,
              PATIENT_SMS,
              PATIENT_SPOKE_SMS,
              PATIENT_NUDGE,
              PATIENT_LAST
            )
          },
          {
            id: "arm_patient_none",
            label: "Patient (clinic_type none)",
            condition: { var: "clinic_type", equals: "none" },
            steps: callThenText(
              "s_patient_none",
              PATIENT_PERSONA,
              PATIENT_CONTEXT,
              PATIENT_VM,
              PATIENT_NOW,
              PATIENT_SMS,
              PATIENT_SPOKE_SMS,
              PATIENT_NUDGE,
              PATIENT_LAST
            )
          }
        ],
        else: callThenText(
          "s_clinic",
          CLINIC_PERSONA,
          CLINIC_CONTEXT,
          CLINIC_VM,
          CLINIC_NOW,
          CLINIC_SMS,
          CLINIC_SPOKE_SMS,
          CLINIC_NUDGE,
          CLINIC_LAST
        )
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
