# Marketplace update: booking attendance

Submit this on the Zoom Marketplace app after the code that handles `meeting.ended` is in production. Do the development client first, then production, the same way the transcript webhook was added.

## Scope to add

Granular scope id, not optional:

`meeting:read:list_past_participants`

Zoom's label is "Get past meeting participants" (`GET /past_meetings/{meetingUUID}/participants`). The id `meeting:read:past_participant` is not a Marketplace scope. Do not add that string.

The app uses the list only after a booked meeting ends, to see who joined and for how long. It does not store the list. If the token lacks the scope, attendance stays unmarked and the owner gets a dashboard warning.

## Event to subscribe

Add `meeting.ended` on the existing event notification URL:

`/api/webhooks/zoom`

Same endpoint as `recording.transcript_completed` and `app_deauthorized`. Same Secret Token.

## After Zoom approves

Each connected owner must disconnect and reconnect Zoom so the new scope is on their token. Until they do, `meeting.ended` still arrives, the participant read fails, and no contact is tagged.

A scheduled backstop runs about 20 minutes after a booking's scheduled end when the webhook never arrived. It uses the same scope and the same tags. If Zoom has no past meeting, because the host never started it, the backstop leaves the booking unmarked: no tag and no flow. A meeting that did happen is tagged Call Done when the contact joined, and No-show when they did not. Do not add `meeting:read:list_past_instances`. The past-meeting details scope already on the app (`meeting:read:past_meeting`) is enough to see that a past instance exists.

## Resubmission after the Nov 9 2026 note ("Development Authorization Required")

The reviewer could not validate the update because authorization pointed at
production. Changes:

- Separate redirect URLs. Development client:
  `https://www.newcoworker.com/api/integrations/zoom/dev/callback`.
  Production client: `https://www.newcoworker.com/api/integrations/zoom/callback`.
  The dev callback refuses a production state.
- Separate event notification URLs. Development:
  `https://www.newcoworker.com/api/webhooks/zoom/dev`. Production:
  `https://www.newcoworker.com/api/webhooks/zoom`. Same Secret Token check.
- The test account (`zoom.reviewer@newcoworker.com`, business "Zoom Review
  Sandbox", listed in `ZOOM_DEV_OAUTH_BUSINESS_IDS`) authorizes with the
  development Client ID `TYtgSqgyRPK9rH_Hj5EH2Q`. This is a per-account feature
  flag on the hosted app (HTTPS, not localhost); the flagged account reaches
  all new functionality. Say this in the submission, as Zoom's note allows.
