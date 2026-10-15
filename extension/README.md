# New Coworker browser extension <!-- // pragma: allowlist secret -->

Chrome and Edge (Manifest V3) side panel for dashboard chat. It works for every business the signed-in person can already chat for.

The toolbar icon opens a side panel. The panel is the same coworker as `/dashboard/chat`: same tools, same permissions, same AI budget. A page snapshot is optional context on the message you send.

## Build the store zips

From the repo root:

```bash
npm run extension:zip
```

That writes:

- `extension/dist/dashboard-chat-chrome.zip` for the Chrome Web Store
- `extension/dist/dashboard-chat-edge.zip` for Edge Add-ons

The two packages are the same extension. Each store wants its own upload. Load `extension/dist/chrome` as an unpacked extension while developing (chrome://extensions, Developer mode, Load unpacked). Do not load the source folder: the build step fills in the site origin.

## Permissions

| Permission | Why |
| --- | --- |
| `sidePanel` | The chat lives in the browser side panel. |
| `activeTab` | Read the tab the owner just invoked the extension on. |
| `scripting` | Run a one-shot script in that tab to copy visible text. |
| `storage` | Remember the sign-in token and the last business on this browser. |
| `identity` | `chrome.identity.launchWebAuthFlow` so sign-in uses the existing New Coworker session. | <!-- // pragma: allowlist secret -->

There is no host permission and no content script. The service worker does not read tabs.

## What you publish yourself

The zip is not live until it is uploaded to each store. See the pull request for the account, listing, and screenshot steps. Privacy copy for the store forms is in `PRIVACY.md`.
