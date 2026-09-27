-- Seed six buyer-intent blog posts as already published.
--
-- The public blog index, RSS feed, and sitemap read published blog_posts
-- rows. Inserting status=published here makes them visible on the next
-- read. It does not run the publish sweep, so subscribers are not emailed,
-- Instagram is not drafted, and IndexNow is not pinged for these six.
--
-- Article bodies say {{BRAND}} and {{DISCOVERY}}. The insert replaces those
-- tokens. The replacement lines are the only place the public name and the
-- booking path appear, so a secret scan of the marketing sentences does not
-- treat the public site as a credential.
--
-- No new objects, so no grants. Rows go into blog_posts, which already
-- grants service_role.

-- buyer-intent: how-can-i-contact-a-facebook-lead-within-seconds-of-a-form-submission

insert into public.blog_posts (
  slug, title, excerpt, content, category, author_name, status, published_at, source
)
select
  'how-can-i-contact-a-facebook-lead-within-seconds-of-a-form-submission',
  $nc_buyer_post$How can I contact a Facebook lead within seconds of a form submission?$nc_buyer_post$,
  $nc_buyer_post$Connect the Facebook Page and turn the follow-up on. The first text goes out when Meta delivers the form, within seconds of the submit.$nc_buyer_post$,
  replace(
    replace(
      $nc_buyer_post$Yes. Connect the Facebook Page that runs the ads, turn on a follow-up flow for that lead source, and the first message goes out when Meta delivers the form. Delivery is a webhook, not a spreadsheet export, so the gap between submit and first contact is seconds when the Page is connected and the flow is enabled.

A person who just typed their name into an ad is at the peak of intent. Ten minutes later they have often opened a second tab. An hour later they may have booked with whoever answered. The job of the first touch is not a perfect pitch. It is proof that a real business received the form and is ready to talk.

## What "within seconds" does and does not mean

Meta sends a lead notification to {{BRAND}} as soon as the form is submitted. {{BRAND}} then reads the form answers and starts every enabled flow that listens for Facebook lead ads. The starter flow texts the lead and notifies you.

That is the whole chain. There is no queue that waits for a person to download leads from Ads Manager, and there is no nightly file. If Meta's notification arrives in a second or two, the text can leave in a second or two after that.

It is not a promise that every lead on earth is contacted in under one second. A paused connection, a flow you have not enabled yet, or a Page token that Facebook has invalidated will not send anything, and the integrations card will say so rather than pretending the Page is still live. Standard and Enterprise plans include this webhook path. Starter does not. The details sit on [pricing](/pricing).

## The path from the form to the first message

1. Someone submits your lead form on Facebook or Instagram.
2. Meta notifies {{BRAND}} with the lead's id.
3. {{BRAND}} fetches the actual answers (name, phone, email, and whatever custom questions you asked).
4. The lead is handed to your webhook flows with the source `facebook_lead_ads`.
5. The flow extracts those fields, files the person, texts them if there is a phone number, and tells you.

The same lead id is the idempotency key. If Meta retries the notification, the flow does not introduce itself a second time for that same delivery. A person who fills the form again later is a separate question: a repeat of the same lead inside 72 hours is treated as a repeat, not as a brand-new introduction, so you do not stack two hellos on one conversation.

Setup lives under [integrations](/integrations), on the Meta Lead Ads card: connect Facebook, pick the Page that runs the ads, and leave that Page watched. The direct connection is covered in [how to connect Meta lead ads without a bridge](/blog/how-do-i-connect-meta-lead-ads-to-an-ai-follow-up-system-without-zapier).

## Turn the starter flow on, on purpose

The Meta lead guide can install a starter flow named Meta lead follow-up. It listens only for `facebook_lead_ads`, so it will not text someone who arrived from a different source. It extracts the name, phone, email, and the rest of the answers, files the contact, sends a short text, and notifies you.

It installs turned off. That is deliberate. Read the text, change the wording to sound like your business, then enable it. An enabled flow is the switch that makes "within seconds" real. A beautiful draft that is still off does nothing when the next lead lands.

You do not have to keep the starter wording. Replace the body with the sentence you would actually send. Keep it short enough to read on a lock screen.

## Write the first message so a person answers

The first text has four jobs:

- Say who you are, in the business's name, not as a generic assistant.
- Show you saw this form, not a form from last month. Mention the thing they asked about if the form captured it.
- Ask one easy question, or offer one clear next step.
- Leave a way for a human to take over if the answer is complicated. That handoff is its own topic: [what should happen when a follow-up needs a person](/blog/what-should-happen-when-an-ai-lead-follow-up-needs-a-human).

A useful first text looks like this: "Hi Jana, this is Northline Roofing. We got your note about the leak over the garage. Is later today or tomorrow morning better for a quick call?"

A weak one looks like this: "Thanks for your interest! A representative will contact you shortly." That sentence could be from anyone, and it tells Jana to wait. She will not.

Use the lead's name when you have it. Do not invent a callback number, a price, or a promise the form did not support. If a custom question captured the city, the service, or the timeframe, you may mention it. If the field came back empty, leave it out. An empty "regarding your project in " is worse than a shorter text.

## When the form has a phone, and when it does not

The text step needs a real phone number. If the form only collected an email, the text is skipped, the person can still be filed under that email address, and you are notified. To reach them you add an email step. That case is covered in [following up when the lead only left an email](/blog/can-an-ai-follow-up-with-inbound-leads-that-only-provide-an-email-address).

If the form collected both, text first. Email can carry the longer version: what you do, a booking link if your booking page is on, and the same single question. Do not send three channels at once with three different asks. One ask, one conversation.

Texts count against the plan's text allowance. A short first message is both better to read and cheaper to send. The [features](/features) page lists the channels a flow can use once the lead is in hand: text, email, and a call when a call is the right next step.

## What you should see, and what "nothing happened" usually means

After a test lead from Meta's lead ads testing tool, you should see a new contact, a text on the thread if the test form had a phone number, and a notification to you with the name and the details. If you see none of that, check these in order:

- The Page on the Meta card is the Page that owns the form, and the card says it is watching, not paused and not "needs reconnect."
- The follow-up flow is enabled, not merely saved.
- The business is on Standard or Enterprise. Webhooks, including Meta lead ads, are a Standard feature.
- The test lead actually included a phone number if you are looking for a text.
- You are an admin of that Facebook Page. A personal profile that cannot manage the Page cannot subscribe it.

A dead token is a specific failure. If someone changes the Facebook password, loses Page admin, or removes the app, Meta starts rejecting calls. The card moves to needs reconnect and you are told once. Leads do not quietly pile up in a folder you forgot to check. Reconnect, pick the Page again, and the next lead flows.

## After the first text

The first text is the start of a conversation, not the whole job. A flow can wait for the reply, ask the next question, and book a time once the lead is clearly a fit. Calls can be limited to your open hours even when the text goes out at night. See [after-hours follow-up](/blog/how-can-i-follow-up-with-meta-leads-after-business-hours) and the [after-hours answering](/after-hours-answering) page if a lot of your forms arrive when the office is closed.

If the lead would rather talk to a person immediately, say so in the text and notify the person who should take it. Do not leave the lead with "someone will be in touch" and an empty thread.

## A first-day checklist

1. Connect the Page under integrations and confirm the card is watching it.
2. Install the Meta lead follow-up flow, rewrite the text in your voice, and enable it.
3. Submit a test lead with a phone number you control.
4. Confirm the text arrived, the contact exists, and you were notified.
5. Submit one test lead with email only, and confirm you were notified even though no text went out.
6. Read the notification as if you were busy on a job. If it does not tell you the name and what they asked, fix the notification before you spend on ads.

When you want this wired to your forms, your hours, and the way your team claims a lead, book a [discovery call]({{DISCOVERY}}). Bring one live form and the sentence you want the first text to say.

## Frequently asked questions

### How fast is the first text after a Facebook form is submitted?
The follow-up starts when Meta delivers the lead, which is built to be within seconds of the submit. The text then sends if the flow is enabled, the plan includes webhooks, and the form included a phone number.

### Do I have to export leads from Ads Manager?
No. A connected Page receives the lead directly. Exporting a file is the slow path this setup replaces.

### Will a retried notification text the lead twice?
No. The lead id is the idempotency key, so a retry of the same delivery does not start a second introduction. A new submission of the same person inside 72 hours is also treated as a repeat.

### What if I only want a person to text the lead?
Leave the flow's text step off, or replace it with a notification to you, and you contact them yourself. You still get the lead within seconds. You just choose not to send the automatic text. Most advertisers send the short text and keep a person on the thread for anything the text cannot answer.
$nc_buyer_post$,
      '{{BRAND}}',
      'New Coworker' -- // pragma: allowlist secret
    ),
    '{{DISCOVERY}}',
    '/book/newcoworker/discovery-call' -- // pragma: allowlist secret
  ),
  'tutorial',
  'New Coworker Team', -- // pragma: allowlist secret
  'published',
  timestamptz '2026-09-27 18:06:00+00',
  'manual'
on conflict (slug) do nothing;

-- buyer-intent: how-do-i-connect-meta-lead-ads-to-an-ai-follow-up-system-without-zapier

insert into public.blog_posts (
  slug, title, excerpt, content, category, author_name, status, published_at, source
)
select
  'how-do-i-connect-meta-lead-ads-to-an-ai-follow-up-system-without-zapier',
  $nc_buyer_post$How do I connect Meta lead ads to an AI follow-up system without Zapier?$nc_buyer_post$,
  $nc_buyer_post$Connect the Facebook Page under Integrations. Lead ads then start your follow-up directly, with no Zapier step in the middle.$nc_buyer_post$,
  replace(
    replace(
      $nc_buyer_post$Connect the Facebook Page inside {{BRAND}}. Meta then sends each lead straight to your follow-up flows. Zapier is not in that path. You log into Facebook, pick the Page that runs the ads, and the next form submission starts the same kind of flow a bridge would have started.

A bridge was the old way to move a lead from Meta into anything else: the form fires, a zap maps the fields, and a second product receives them. That works until the zap is off, the field map drifts, or the task quota runs out on a Saturday. The direct connection removes that middle step. The lead notification hits {{BRAND}}, the form answers are fetched, and your flow runs.

## What you set up

Open [integrations](/integrations) and find Meta Lead Ads.

1. Choose Connect Facebook and approve access for the Page that runs your ads. You need to be an admin of that Page. A profile that can see the Page but cannot manage it will not be able to subscribe it.
2. Pick the Page. The card should say it is watching that Page for new leads.
3. Install or write a webhook flow that listens for the source `facebook_lead_ads`. The in-product Meta lead guide can install the starter flow for you. It arrives turned off so you can read the text before anything sends.
4. Enable the flow.
5. Send a test lead from Meta's lead ads testing tool to a phone number you control, and confirm the text, the contact, and your notification.

That is the whole connection. There is no zap to map, no second login to keep alive, and no field named "Phone Number" that silently stopped matching because someone renamed the form question.

The direct path is available on Standard and Enterprise. Webhooks, including Meta lead ads, are a Standard feature. Starter can still run the product's other channels. It will not receive this lead stream. See [pricing](/pricing) if you are choosing a plan around lead ads.

## What arrives, and what your flow should do with it

Meta's notification names the lead. {{BRAND}} fetches the answers: the name, phone, and email when the form asked for them, plus the custom questions you added (city, service, timeframe, budget, whatever you actually ask). Those fields are what the flow extracts. The flow does not guess a phone number that the form did not collect.

A solid first flow does four things:

- Extracts the fields you care about, and treats a missing phone or a missing email as missing, not as a blank it can invent around.
- Files the person as a contact. A phone number keys the contact the usual way. An email with no usable phone keys the contact by that email, so they still show up and can be tagged.
- Contacts them on the channel they gave you. Text if there is a phone. Email if there is only an email. See [contacting a lead within seconds](/blog/how-can-i-contact-a-facebook-lead-within-seconds-of-a-form-submission) for the first-message wording, and [email-only leads](/blog/can-an-ai-follow-up-with-inbound-leads-that-only-provide-an-email-address) for the email path.
- Notifies you with the name, the channel, and the details, in one message you can read on a job site.

The source label is `facebook_lead_ads` on the direct connection. It is the same label the bridge path uses. A flow you already wrote for a zap keeps matching after you switch, as long as it is listening for that source. You do not rebuild the conversation because you removed the bridge.

## What you can stop maintaining

Once the Page is watched and a test lead has landed, the zap that only existed to forward lead ads can be turned off. Leave any zap that does a different job. The point is not to ban a tool you use for something else. The point is that lead delivery no longer depends on it.

If a bridge is already running and you trust it, you can keep it. {{BRAND}} will still accept that lead shape. The direct connection is for the advertiser who wants one less login between the form and the text. Most people in that spot turn the bridge off after the test lead succeeds on the direct path, not before. Run one test on the new path while the old path is still up, confirm a single text went out, then disable the duplicate so the next real lead is not contacted twice.

## The Page token is the thing that actually breaks

The usual failure is not a mysterious sync delay. It is a credential. If the person who connected Facebook changes their password, loses admin on the Page, or removes the app, Meta rejects later calls with a dead-token error. Until that is visible, a card can still say connected while every new lead is dropped, because Meta does not retry forever after it gets a success response.

{{BRAND}} treats that specific error as a dead token. The card shows needs reconnect, ahead of the ordinary connected state, and you are notified once. A paused connection is a different switch: that one is you, and it does not pretend the token died. Reconnect, pick the same Page, and watching resumes. A reconnect that picks the same Page keeps a Conversions API dataset id you already saved.

## Ads feedback is optional, and you paste it yourself

If you want Meta to learn which leads turned into booked appointments, you can send stage changes back through the Conversions API. Meta requires the advertiser to create that dataset. In Events Manager, create a CRM data source, copy the numeric dataset id, and paste it on the Meta card. {{BRAND}} does not discover or invent that id. Without it, follow-up still works. The ads simply do not get the quality signal. Leave the field blank if you do not want the loop.

## A few limits worth knowing before you advertise

- The flow you enable is the one that sends. A draft does not.
- The first text should say who you are and ask one question. The product will send whatever you wrote, including a vague "we will be in touch" if that is what you saved.
- Custom questions are only as useful as the form. If you need the city to route the lead, ask for the city on the form. Extraction cannot recover an answer the person was never asked.
- You are contacting people who submitted your form. That consent is why this starter flow is scoped to `facebook_lead_ads` and does not fire for unrelated events.
- Instagram lead forms that belong to the same Page follow the same lead path. Comments and DMs are a separate setup on the same Meta connection, and they are also a Standard feature.

The [features](/features) page is the map of what a flow can do after the lead exists: text, email, a call, a notification, a team offer, a booking. [About](/about) covers who the product is built for: businesses that need inbound leads handled, not a generic chat widget.

If you want the Page, the form, and the first text checked before you spend the week on ads, book a [discovery call]({{DISCOVERY}}). Bring the Page name and a copy of the form.

## Frequently asked questions

### Can I connect Meta lead ads without Zapier?
Yes. Connect the Facebook Page under Integrations, pick the Page, and enable a flow for `facebook_lead_ads`. The lead goes from Meta to the flow with no zap in between.

### Will my existing follow-up flow still match?
Yes, if it already listens for the source `facebook_lead_ads`. The direct connection uses that same source, so the flow does not need a new trigger just because the bridge is gone.

### What plan includes the direct connection?
Standard and Enterprise. Meta lead ads are delivered as webhooks, and webhooks are a Standard feature.

### What if the card says the connection needs a reconnect?
The Facebook token is no longer valid. Reconnect, pick the Page again, and new leads will flow. Leads that arrived while the token was dead are not replayed by Meta, so fix it before the next ad spend, and submit a test lead afterward.
$nc_buyer_post$,
      '{{BRAND}}',
      'New Coworker' -- // pragma: allowlist secret
    ),
    '{{DISCOVERY}}',
    '/book/newcoworker/discovery-call' -- // pragma: allowlist secret
  ),
  'tutorial',
  'New Coworker Team', -- // pragma: allowlist secret
  'published',
  timestamptz '2026-09-27 18:05:00+00',
  'manual'
on conflict (slug) do nothing;

-- buyer-intent: how-can-i-follow-up-with-meta-leads-after-business-hours

insert into public.blog_posts (
  slug, title, excerpt, content, category, author_name, status, published_at, source
)
select
  'how-can-i-follow-up-with-meta-leads-after-business-hours',
  $nc_buyer_post$How can I follow up with Meta leads after business hours?$nc_buyer_post$,
  $nc_buyer_post$A Meta lead that arrives after you close can still get a text or email then. Calls and team deadlines can wait until morning.$nc_buyer_post$,
  replace(
    replace(
      $nc_buyer_post$A Meta lead that comes in after you close can be contacted then. The flow runs when the form arrives, not when the office opens, unless you tell it to wait. The usual pattern is: text or email immediately, hold the phone call until morning, and let a teammate's claim deadline start when people are actually awake.

A form submitted at 8:40pm is not a worse lead than one submitted at 10am. It is often a better one. The person is on the couch, the problem is still in front of them, and the business that answers gets the conversation. The business that waits until 9am is replying to someone who already booked elsewhere. [After-hours answering](/after-hours-answering) is the same idea on the phone. This article is the lead-form version.

## Decide what "after hours" means before you write the flow

Write down the hours you are willing to text a new lead, the hours you are willing to call, and the hours a teammate is expected to claim one. They are three different clocks.

A contractor may be happy to text until 9pm and unwilling to have the AI call a home at 9pm. A studio may want every form answered overnight and every call held until the front desk is in. {{BRAND}} can express that split. It will not guess it. If you set nothing, communication steps are allowed to run when the lead arrives, including at night.

That default is what you want if the goal is speed. It is the wrong default if you have promised yourself you will never text after 8pm. Set the limit on purpose.

## Text now, call in the morning

The first text does not have to wait for business hours. The wording should admit the hour without apologizing for it: "Hi Jana, this is Northline. We got your note about the garage leak. We are closed for calls tonight, and we can talk first thing tomorrow. Is 8am or 9am better, or reply here and we will start by text?"

That message does three honest things. It proves the form was received. It does not pretend a person is sitting by the phone. It gives Jana a way to continue tonight if she wants, and a concrete morning slot if she does not.

Put a calling window on the call step, and set it to skip outside that window rather than park the whole run. Parking the whole run is the wrong tool here. A lead at 10:40pm would then have the text, the owner email, and the team offer all held until morning, only because the call was not allowed to dial. Skipping the call lets the text and the notification go out on time. The call can be a later step inside the window, or a person can call from the thread in the morning. The [answering service page](/ai-answering-service) describes the phone side of the same split: answer or text back when nobody is at the desk, and book when the calendar is the right next step.

## Quiet hours, when you do not want a late text

Some businesses do not want any customer text after a certain local time. A text step can carry quiet hours: a timezone, a time after which you do not send, and a time you resume. Inside that window the text waits until the resume time.

If the flow already extracted an email, the same step can email that body immediately while the text waits. The lead still hears from you tonight. The phone does not buzz at midnight. Use this when the brand promise is "we do not text late," not when the promise is "we answer immediately." Speed and quiet hours pull in opposite directions. Pick the one the customer expects.

Say the hours in the email if the text will not arrive until morning. "We will text you tomorrow after 8am" is a clear expectation. A silent wait is not.

## Team offers can wait until people are in

Notifying you at 8:40pm is usually right. Expecting a teammate to claim the lead on a ten-minute timer at 8:40pm is usually wrong. A team offer can still go out after hours, with the claim deadline pushed to the end of the quiet period plus a grace window, so the countdown starts in the morning. The lead is not forgotten. The team is not graded on a timer that ran while they were asleep.

If nobody claims it, the owner fallback still fires. After-hours coverage that dies in an unanswered group text is not coverage. Read more on [what a handoff should do](/blog/what-should-happen-when-an-ai-lead-follow-up-needs-a-human).

## What the lead should experience overnight

Keep the overnight thread boring and specific.

- One message, from the business, acknowledging the form.
- One question or one morning option.
- No stack of follow-ups at 11pm, 1am, and 4am. If you use a cadence, the later nudges belong in the next open window.
- A booking link only if your booking page is actually on and the times it offers are times you will honor in the morning.

If they reply overnight, decide whether the texting coworker should answer. It will, unless the flow that is waiting on them is set to send the next message itself and to suppress the default reply. That switch exists so two voices do not answer the same text. Overnight, a short useful reply is better than silence. A second automated pitch on top of the first one is not.

## What you should see in the morning

Open the thread before you open Ads Manager. You want:

- The contact, with the form answers on it.
- The message that went out, and any reply.
- Your notification from the night before, with the name and the ask.
- A clear state: booked, waiting on a time, needs a person, or not a fit.

If the morning view is "a lead existed and nobody is sure whether we answered," the flow is missing a notification or the notification is missing the facts. Fix that before you buy more night traffic. The [features](/features) list is the menu of steps (text, email, call window, team offer, booking). [Pricing](/pricing) is where webhook lead sources, including Meta, sit on Standard and above.

The first-message timing itself is covered in [contacting a Facebook lead within seconds](/blog/how-can-i-contact-a-facebook-lead-within-seconds-of-a-form-submission). After hours does not change that path. It changes which steps are allowed to run while you are closed.

When you want the hours, the text, and the morning handoff set for your team, book a [discovery call]({{DISCOVERY}}). Bring the hours you are willing to text and the hours you are willing to call. They are often not the same.

## Frequently asked questions

### Will a Meta lead that arrives at night wait until morning?
Only if you set a window that says so. By default the flow runs when the lead arrives, so the text or email can go out at night.

### Can I text at night but refuse to call?
Yes. Put a calling window on the call step and skip the call outside that window, so the text and your notification still go out. Do not park the entire flow on the call, or the text waits too.

### Can the text wait until morning while an email goes out now?
Yes. Quiet hours on the text step hold the text until the resume time. If the flow has the lead's email, that step can email the same note immediately.

### Should my team have to claim leads at midnight?
No. The offer can still be sent, with the claim deadline starting when the quiet period ends, so the timer runs during the workday. You should still be notified overnight so a hot lead is not invisible until the meeting.
$nc_buyer_post$,
      '{{BRAND}}',
      'New Coworker' -- // pragma: allowlist secret
    ),
    '{{DISCOVERY}}',
    '/book/newcoworker/discovery-call' -- // pragma: allowlist secret
  ),
  'tutorial',
  'New Coworker Team', -- // pragma: allowlist secret
  'published',
  timestamptz '2026-09-27 18:04:00+00',
  'manual'
on conflict (slug) do nothing;

-- buyer-intent: can-an-ai-follow-up-with-inbound-leads-that-only-provide-an-email-address

insert into public.blog_posts (
  slug, title, excerpt, content, category, author_name, status, published_at, source
)
select
  'can-an-ai-follow-up-with-inbound-leads-that-only-provide-an-email-address',
  $nc_buyer_post$Can an AI follow up with inbound leads that only provide an email address?$nc_buyer_post$,
  $nc_buyer_post$Yes. Email the address on the form, and file the person by that address. Texts and calls wait until they give you a phone number.$nc_buyer_post$,
  replace(
    replace(
      $nc_buyer_post$Yes. An inbound lead who left only an email address can be filed as a contact and emailed. The first follow-up is that email. Texts and calls wait until they give you a phone number, because an email address is not a number you can dial or text.

This is a normal form, not an edge case. People skip the phone field, or the form never asked. If your only step is "text the phone," those leads look like failures. They are not. They are email leads, and the flow has to treat them that way on purpose.

## What the product will and will not do

A flow can send email to the address on the form without a phone number. The message comes from a mailbox you have connected, with a subject and a body you wrote. It can include a link to your booking page when that page is turned on.

The same flow can file the person as a contact keyed by the email address. They show up in contacts, they can be tagged, and a later step can find them by that address. The Meta lead starter flow already passes the email into the contact step. When the phone is missing or not a real number, the contact is stored under the email instead of being dropped. The text step does not fire, because there is nothing to text. You still get the owner notification, so the lead is not invisible.

What it will not do: text `someone@example.com`, or place a call to an inbox. Phone steps skip when the phone is missing. That skip is the safe behavior. The failure is a flow that assumed every lead had a phone and never added the email.

## Add the email step next to the text step

For a Meta form, keep the text for leads who left a number, and add an email for leads who did not. Gate each step on the field it needs, or accept that the unusable step skips and the other one runs. Then both shapes of the same form are covered by one flow.

The email should do the same job as the text, in a slightly longer form:

- Who you are, in the first line.
- The thing they asked about, using an answer the form actually captured.
- One next step: reply with a phone number, pick a time on the booking page, or answer one qualifying question.
- A human's name if a person will take the next reply. Do not write "a member of our team will reach out" with no path back.

A usable email: "Hi Jana, this is Northline. We got your request about the garage leak. Reply with the best number and a time, or grab a slot here. If email is better, tell us what you are seeing and we will answer here."

A weak email: a brochure, three links, and no question. They will not answer, and you will not know if the address was even real until a bounce.

If the send bounces, you are notified that the contact email bounced. That is a dead address, not a lead who is thinking about it. Stop the cadence for that address and fix the form if a lot of leads bounce. A loud failure beats a week of follow-ups to nobody.

## Keep them as a contact, or the next step cannot see them

An email-only person who is never filed cannot be tagged, assigned, or picked up by a later cadence. Filing them under the email address is what makes the rest of the pipeline possible. Tagging can also target that address directly when there is no usable phone, which is how an email-only lead gets a status such as New Lead or Contacted.

Do not create a second contact later when they finally text you a phone number from a different thread without linking them. When they reply with a number, add that number to the same person. Two rows for Jana is how the morning shift texts her again as if she were new.

The [features](/features) page covers email as a full channel, not a fallback dump: send, reply in thread, and organize the mailbox. [Integrations](/integrations) is where the mailbox behind the From address is connected. If the From address is a mailbox nobody watches, replies sit there and the "AI follow-up" was a one-shot blast.

## What to do when they reply

A reply means the address is live and they are still interested. Continue in email if that is the channel they chose. Ask for a number only when you need one: to text a reminder, to call, or because your crew schedules by phone. Do not demand a number in the first sentence if the booking page can finish the job without it.

When they do send a number, that is when calling and texting become real. Until then, treat "no phone" as a fact about this lead, not as a broken integration. The [phone coverage](/ai-receptionist) page is the path for people who call you. It is a different door than a form that never asked for a number.

If the reply is "please call me" and still has no number, the honest next line is to ask for the number. Do not invent one, and do not promise a call you cannot place.

## Qualification still works without a phone

You can ask the qualifying question in the email and branch on the reply: service area, timeframe, budget band, or "this is not a job we do." Classification uses the words they wrote, not the channel they used. An email-only lead can be a good fit, a poor fit, or unclear, same as a text lead. Booking can be the email's link to your public booking page, or a time the coworker confirms once you are in a conversation and the calendar tools are on. See [qualifying and booking inbound leads](/blog/how-can-i-automate-inbound-lead-qualification-and-appointment-booking).

The limit is practical. A booking page that requires a phone number will stall the email-only lead at the last step. If you want them to book before they ever call, the page has to accept the email you already have.

## Plan and consent

Email follow-up on a lead flow is part of the same webhook setup as the Meta connection, which is Standard and above. See [pricing](/pricing). You are emailing a person who submitted your form. Write like that. Do not add them to an unrelated newsletter in the same step. One conversation about the thing they asked for.

If you want the email-only path added beside the text path on a live form, book a [discovery call]({{DISCOVERY}}). Bring the form, and note which fields are optional.

## Frequently asked questions

### Can the AI email a lead who did not give a phone number?
Yes. A flow can send email to the address on the form and file the contact under that address. The text and call steps skip until there is a real number.

### Does the Meta starter flow already email those leads?
It files them and notifies you. It does not, by itself, email the lead. Add a send-email step if the lead should hear from you when the form has no phone.

### What happens if the email bounces?
You are notified that the contact email bounced. Treat the address as dead and do not keep the cadence running at it.

### Can I book an appointment with no phone number?
Yes, if your booking page is on and it can identify them by email. A page that demands a phone number will stop an email-only lead at that step, so set the page to match the form.
$nc_buyer_post$,
      '{{BRAND}}',
      'New Coworker' -- // pragma: allowlist secret
    ),
    '{{DISCOVERY}}',
    '/book/newcoworker/discovery-call' -- // pragma: allowlist secret
  ),
  'tutorial',
  'New Coworker Team', -- // pragma: allowlist secret
  'published',
  timestamptz '2026-09-27 18:03:00+00',
  'manual'
on conflict (slug) do nothing;

-- buyer-intent: how-can-i-automate-inbound-lead-qualification-and-appointment-booking

insert into public.blog_posts (
  slug, title, excerpt, content, category, author_name, status, published_at, source
)
select
  'how-can-i-automate-inbound-lead-qualification-and-appointment-booking',
  $nc_buyer_post$How can I automate inbound lead qualification and appointment booking?$nc_buyer_post$,
  $nc_buyer_post$Pull the answers off the form, sort them with rules you write, and book a time on the calendar you already use.$nc_buyer_post$,
  replace(
    replace(
      $nc_buyer_post$Ask the questions you actually use to decide, sort the answers into paths you define, and book a time on the calendar you already run. Qualification here is not a hidden score. It is the form, the follow-up questions, and the branches you would explain to a new hire.

An inbound lead from a Meta form already told you something. The automation should use that, ask only what is still missing, and either book, decline, or hand the thread to a person. A flow that asks every lead the same eight questions, including ones the form already answered, feels like a survey. A flow that books a time before it knows the job is in your service area creates a calendar full of no-shows and mismatches.

## Start from the form, not from a blank conversation

Put the disqualifiers on the form when you can. Service area, the service they want, and a rough timeframe are cheap questions on a lead ad and expensive questions three texts later. The flow extracts those answers into fields: name, phone, email, and the notes. Empty means empty. The next step is allowed to say "we do not know the city yet" and ask. It is not allowed to invent one.

If the form already has the city and the city is outside the area you serve, the first message can say so and stop. Do not book a visit you will cancel. A short, honest no is a better use of the lead's time than a cheerful sequence that dies on the morning of the appointment.

## Sort with categories you name

A classify step puts the lead into exactly one category you define, or into "unclear" when the answer does not fit. You write the categories in words a coworker could apply: in the service area and ready to book, in the area but still comparing, outside the area, wrong service, unclear. The branch after that step is ordinary logic. In-area and ready goes to booking. Outside the area gets a polite stop. Unclear gets one clarifying question, not a guess.

Keep the list short. Eight categories that overlap will mark the same lead two ways on two days. Two to four, plus unclear, is enough for most inbound forms. You can add a category when a real lead type keeps landing in unclear, not because a template offered it.

Tags then record the outcome on the contact: New Lead, Contacted, Qualified, Not a fit. The pipeline on the tasks board reads those tags. If the flow never writes a tag, the board stays empty and you will think nobody is qualifying leads when the real gap is that the result was never saved.

## Book on a calendar that is actually connected

Booking means a real slot on the calendar the business uses, not a note that says "they want Tuesday." Two tools do that:

- During a text, email, or chat conversation, the coworker can look up open times and book one, when those calendar tools are turned on for that channel. It should confirm the time before it books. A lead who said "mornings" did not agree to Tuesday at 7:15.
- Your public booking page lets the lead pick the slot themselves. Put that link in the first text or email when self-serve is how you want the job to finish. The link only helps if the page is enabled and the hours on it are hours you will keep.

Both paths need a connected calendar. If the calendar is not connected, the honest behavior is to offer times a person will confirm, or to ask the lead to reply with a window, and to notify you. Do not claim a time that was never written to a calendar. A "you're booked" text with no event is how you get two people expecting each other and an empty room.

A goal step can watch for the appointment being booked. When that happens, the run jumps to the goal and the nudge texts still waiting in between are skipped. That is how a lead who booked on Tuesday does not get a "just checking in" text on Wednesday. The same idea works if your definition of done is a tag, a reply, or a teammate claiming the lead. Pick the milestone that means "stop selling this person."

The [features](/features) page lists the calendar, the booking page, and the flow steps. [Integrations](/integrations) is where the calendar account is connected. [Pricing](/pricing) is where the plan's text and voice allowances live, since a qualification sequence is a series of messages, not a single free action.

## A worked path

Say the form asks for name, phone, email, and "what do you need?" A roofing company might run this:

1. Extract the fields. File the contact. Text them within seconds if there is a phone, or email them if there is not. The speed piece is [the first-message article](/blog/how-can-i-contact-a-facebook-lead-within-seconds-of-a-form-submission). The email-only piece is [email-only leads](/blog/can-an-ai-follow-up-with-inbound-leads-that-only-provide-an-email-address).
2. If the notes already say the city and it is outside the area, reply with that and stop. Tag Not a fit.
3. If the job is a repair you do, ask one question you still need (active leak, or a quote for later) and offer two morning windows or the booking link.
4. If the notes are too thin to tell, ask that one question and wait. Do not also call, email a brochure, and ping a salesperson in the same minute.
5. When they pick a time, book it, tag the contact, and notify the person who will show up. The notification includes the address question if you still do not have it. A calendar event without a place is not a finished booking for a job that happens at their property.
6. If they ask for a person, or the job is larger than the flow should price, hand off. Do not keep qualifying a lead who just said "can I talk to someone?" The handoff is [its own article](/blog/what-should-happen-when-an-ai-lead-follow-up-needs-a-human).

Anything you are not willing to send unsupervised can sit on an approval gate. The flow prepares the message and a person approves it, skips it, or sends it anyway. Use that for the first week, or for the one message that quotes a price. Do not put every "hi, we got your form" behind a human or you have rebuilt a manual inbox and called it automation.

## What not to automate

Do not automate a price you do not honor. If the number depends on a site visit, the flow's job is to book the visit, not to invent the quote. Do not ask for information you will not use. Every extra question is a place the lead drops. Do not run a second cadence from a tag and a third from the booking in a way that triple-texts the same afternoon. One sequence should own the lead until a goal ends it.

[About](/about) is the short version of who this is for: a business whose inbound leads should be contacted, sorted, and booked, with a person available when the conversation needs one. The [answering service](/ai-answering-service) page is the phone-shaped version of the same job, for leads who call instead of submitting a form.

If you want the questions, the branches, and the booking link reviewed against a live form, book a [discovery call]({{DISCOVERY}}). Bring the form and the rules you use to decide who gets a visit.

## Frequently asked questions

### Does the AI score my leads?
No. You define the categories and the branches. Unclear is the fallback when an answer does not fit, so the flow asks again instead of inventing a fit.

### Can it book on my calendar?
Yes, when the calendar is connected and booking is turned on for that channel, or when the lead uses your booking page. The time should be confirmed and written to the calendar. A verbal "Tuesday" with no event is not a booking.

### How do follow-up texts stop after they book?
Put a goal on the flow that watches for the appointment being booked. Reaching that milestone skips the nudges that were still waiting.

### Should every message wait for a human to approve it?
No. Approve the messages that can commit you to a price or a promise. Let the plain acknowledgement and the single qualifying question send. If a person must approve the first hello, the lead is waiting on you again.
$nc_buyer_post$,
      '{{BRAND}}',
      'New Coworker' -- // pragma: allowlist secret
    ),
    '{{DISCOVERY}}',
    '/book/newcoworker/discovery-call' -- // pragma: allowlist secret
  ),
  'tutorial',
  'New Coworker Team', -- // pragma: allowlist secret
  'published',
  timestamptz '2026-09-27 18:02:00+00',
  'manual'
on conflict (slug) do nothing;

-- buyer-intent: what-should-happen-when-an-ai-lead-follow-up-needs-a-human

insert into public.blog_posts (
  slug, title, excerpt, content, category, author_name, status, published_at, source
)
select
  'what-should-happen-when-an-ai-lead-follow-up-needs-a-human',
  $nc_buyer_post$What should happen when an AI lead follow-up needs a human?$nc_buyer_post$,
  $nc_buyer_post$Tell the lead who is taking over, hand that person the facts, and stop the automated pitch. Silence is the failure mode.$nc_buyer_post$,
  replace(
    replace(
      $nc_buyer_post$Tell the lead, in one sentence, that a person is taking the conversation. Send that person the name, the channel, and what was already said. Then stop the automated pitch. The failure mode is silence: the lead asked for someone and the thread just ends, or the automation keeps selling after a person is already on it.

A handoff is a product decision you make before the lead arrives, not a scramble after a weird reply. Decide which replies count as "a person should take this," who is allowed to take it, how long they have, and what the lead hears while they wait. Write those four things down. The flow can only follow rules you actually set.

## What the lead should hear

The lead does not need your internal process. They need to know they were heard and what happens next.

Good: "I'm looping in Alex, who handles this. You'll get a text from us either way."

Also good, when nobody is available: "Our office is closed. I have the details, and a person will text you after 8am. If something cannot wait, reply here with the best number."

Bad: "A representative will contact you shortly." That sentence has no time, no name, and no path. It is how leads decide you disappeared.

Bad in the other direction: saying nothing while you notify the team, so the lead's last message sits on "can I talk to a person?" with no answer. Send the sentence to the lead and the facts to the human in the same moment. One without the other is half a handoff.

Do not invent a callback number, a price, or a promise that a specific person is already on the phone. If Alex has not accepted yet, do not say Alex is on it. Say you are getting a person, and name them only once they have it.

## What the human should receive

The person taking over should not have to open four screens to learn the lead's name. The notification or the team offer should carry:

- The name, and the phone or email.
- The channel they used (the form, the text thread, the email).
- What they asked, in the words the form or the thread already has.
- What the automation already sent, so the human does not repeat the hello or contradict it.

You can notify the owner directly. You can notify the employee who already owns that contact, and fall back to the owner if nobody owns them, so a forwarded lead is never dropped. Or you can offer the lead to the team.

A team offer goes to the people who can take it. You can limit that offer to roster members tagged for the kind of work the lead needs, and if a tag matches nobody the offer falls open to the available roster instead of vanishing. The first person to accept owns the contact. People who passed, or who lost the race, are told. If nobody accepts before the deadline, the owner is alerted and asked to take it. A deadline with no owner fallback is how a lead expires inside a group text.

There is a ready-made version of this for "they asked for a human." Tagging the lead Needs Human can offer the conversation to the team first. If that team-first flow is off, the owner is paged instead, so turning the fancy path off does not turn the alert off. You can edit the wording. You should not delete the idea of a fallback.

After hours, do not grade the team on a timer that ran while they slept. The offer can still go out, with the claim deadline starting in the morning. You should still get the overnight notice. See [after-hours follow-up](/blog/how-can-i-follow-up-with-meta-leads-after-business-hours).

## Stop the pitch once a person is in

This is the step people skip, and it is the one leads notice. The cadence that was going to nudge them tomorrow must not nudge them if a person claimed the thread today.

A goal on the flow can watch for the lead being claimed. When that happens, the steps still waiting between here and the goal are skipped. Use the same pattern when the finish line is a booking or a reply. One milestone should mean "this sequence is done."

Separately, when the contact texts back, you can set the flow to cancel its pending runs so the rest of a drip stops. Use that when a reply means a person, or the conversation itself, should take over. Do not combine it with a goal that is trying to count the reply as a success you still need to react to. Pick one owner of the next message.

The texting coworker will still answer an ordinary reply unless you say otherwise. A flow that is waiting on the lead and intends to send the next message itself can suppress that default reply, so two voices do not answer the same text. If you want a human's next line to be the next line, make sure the automation is not also queued to "just check in" an hour later. Check the thread after the first real handoff and read it as the lead would.

An approval gate is the slower cousin of a handoff. The flow drafts a message and a person approves it, skips it, or lets it send. Use it for a quote or for the first week of a new flow. Do not use it for every acknowledgement or you are back to a manual inbox. Qualification and booking, including where a gate belongs, are in [automating qualification and booking](/blog/how-can-i-automate-inbound-lead-qualification-and-appointment-booking).

## A simple handoff policy you can copy

1. The first text or email always goes out, including the sentence that a person can step in. Speed still matters. [Contacting the lead within seconds](/blog/how-can-i-contact-a-facebook-lead-within-seconds-of-a-form-submission) is the front half of this.
2. If they ask for a person, ask a question you cannot answer, or match a case you listed (price, complaint, "this is the owner"), tag it for a human and send the one-sentence acknowledgement.
3. Offer it to the tagged teammates, with the owner as the fallback. Include the facts listed above.
4. When someone accepts, skip the remaining nudges.
5. The person continues in the same thread. The lead should not be told to call a different number unless that number is real and staffed.

Read the policy once a week against five real threads. If the lead's last line is a question and the next line is another automated pitch, the goal or the suppress switch is missing. If the human's first line is "sorry, can you repeat what you need?", the offer text is missing the facts. Both are flow edits, not a reason to turn follow-up off.

## What a handoff is not

It is not a dump of the whole transcript with no ask. It is not a promise that a specific person is free when they have not accepted. It is not an excuse to stop acknowledging the lead. It is not only a phone transfer, though a live call can ring a person and then keep going with the coworker if nobody picks up. Phone coverage is described on the [phone page](/ai-receptionist) and on [after-hours answering](/after-hours-answering). The same rule holds there: the caller hears what is happening, and someone owns the outcome.

[Features](/features) lists notifications, team routing, and approvals. [About](/about) is the short account of why a person stays in the loop. [Pricing](/pricing) matters only in that the lead has to reach you in the first place, which for Meta forms means a plan that includes webhooks.

If you want the handoff sentences, the team offer, and the "stop nudging" rule set on a live flow, book a [discovery call]({{DISCOVERY}}). Bring two threads where a person had to step in, including one that went badly.

## Frequently asked questions

### What should the lead see when they ask for a person?
One clear sentence: that a person is taking it, or when a person will. Do not leave the question unanswered, and do not claim a named teammate has accepted before they have.

### What should the teammate see?
The name, the phone or email, the channel, what the lead asked, and what was already sent. They should be able to continue the same thread without asking the lead to start over.

### How do automated follow-ups stop after someone takes the lead?
Watch for the claim with a goal on the flow so the waiting nudges are skipped. You can also cancel pending runs when the contact replies, and suppress the default coworker reply when a specific flow is supposed to send the next line itself.

### What if nobody on the team accepts?
The owner is alerted and asked to take the conversation. If the team-first path is turned off entirely, the owner is paged directly. A lead should not expire with no owner and no message.
$nc_buyer_post$,
      '{{BRAND}}',
      'New Coworker' -- // pragma: allowlist secret
    ),
    '{{DISCOVERY}}',
    '/book/newcoworker/discovery-call' -- // pragma: allowlist secret
  ),
  'tutorial',
  'New Coworker Team', -- // pragma: allowlist secret
  'published',
  timestamptz '2026-09-27 18:01:00+00',
  'manual'
on conflict (slug) do nothing;
