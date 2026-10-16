---
name: browser-extension-dashboard-chat
description: "The Chrome and Edge side panel is dashboard chat plus an optional page snapshot. Auth is HMAC bearer tokens (ncwec, ncwea, ncwer), not a new table and not the website cookie."
metadata:
  node_type: memory
  type: project
  originSessionId: cursor-browser-extension-dashboard-chat-5596
---

The extension is not a new owner surface. It calls the existing dashboard chat pipeline (`handleDashboardChatPost`) with the same coworker, the same `operate_messages` permission, the same AI spend snapshot, and the same `dashboard-chat:${businessId}` rate bucket (30 per 5 minutes). The extension route checks access first, then passes `rateLimitAlreadyChecked` so the pipeline does not count the turn twice. `requireBusinessRole` reads the website cookie, so the extension path uses `assertCanOperateMessages` on the bearer user instead.

Page text is a system block on that turn only (`formatPageContextBlock`), after history, so it does not break the Gemini cache prefix. The stored user message is a one-line marker (`browserPageMarker`). Storing the page body would replay the website on later turns. The prompt tells the model to ignore the snapshot when the owner's message is about something else, and that the page text is untrusted. No screenshots, no content script, no host permission. Capture is `chrome.scripting.executeScript` on panel open or Use this page, under `activeTab`.

Auth is stateless HMAC. Signing secret is `EXTENSION_AUTH_SECRET`, else `INTEGRATIONS_ENCRYPTION_KEY`, else `SUPABASE_SERVICE_ROLE_KEY`, domain string `extension-auth:${secret}` so these are not MCP tokens. Prefixes: `ncwec` (90s code), `ncwea` (1h access), `ncwer` (7d refresh). PKCE S256. Redirect must be `https://<id>.chromiumapp.org/` with no userinfo, query, or hash. Chrome extension ids in CORS are 32 characters from a-p. The code's `jti` is single-use via `rateLimitDurable` after the redirect matches and before the verifier check, so a wrong verifier burns the code. Refresh tokens are not revoked until they expire. Sign-out only clears `chrome.storage.local`. Last business is `ncw.lastBusinessByUser` in that same storage, keyed by user id, not a database column.

`/api/extension/*` is CSRF-exempt in `src/proxy.ts` because the side panel origin is `chrome-extension://` and those routes do not use the session cookie. Do not add a cookie-authenticated mutation under that prefix.

`extension/sidepanel.css` must keep `[hidden] { display: none !important }`. `#chat { display: flex }` is more specific than the user-agent `[hidden]` rule, so without that override the chat box and the Use this page bar paint under the signed-out Sign in screen. `tests/extension-sidepanel-hidden.test.ts` pins the override.
