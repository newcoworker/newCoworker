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
