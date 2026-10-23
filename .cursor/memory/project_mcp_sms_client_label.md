---
name: mcp-sms-client-label
description: Connector SMS labels come from the OAuth client name, not the /api/mcp route
metadata:
  node_type: memory
  type: project
  originSessionId: bc-81cbc2fd-c8dd-5828-b8ca-665b1179ca4d
  modified: 2026-10-23T17:10:00.000Z
---

Dashboard SMS bubbles for connector sends use the OAuth client's
registration name (`mcp_oauth_clients.client_name`), stored in
`sms_outbound_connector_clients` keyed by `sms_outbound_log.id`.

The `/api/mcp` route is shared. Grok Bot and Claude both write source
`mcp`. Source `mcp_chatgpt` is only the ChatGPT route. The visible label
is the stored name when we have one. Otherwise `mcp_chatgpt` shows
ChatGPT and `mcp` shows "AI connector". Never "You", and never a
hardcoded Claude.

The access token carries the client id as `cid`. Legacy Supabase JWTs
and tokens issued before that claim have no client: those rows stay
unlabeled. Do not add the name as a column on `sms_outbound_log`. That
table is residency-moved, and a new column wedges box replay until every
box is redeployed. End-user erasure and retention delete the side rows
for the log ids they remove. A residency purge of the central log must
leave the labels, because the box thread still shows those texts.

Calendar reminders compute `{{trigger.call_when}}` at render time from
`trigger.starts_at` (invitee zone, then event zone, then the business
zone, skipping UTC). A stored "in a couple of hours" is rewritten to
that phrase on the way out. There is no recent-text guard on send_sms
or on AiFlow reminders.
