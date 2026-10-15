# New Coworker browser extension: what is read, and when <!-- // pragma: allowlist secret -->

This note is for the Chrome Web Store and Edge Add-ons privacy fields, and for owners deciding whether to install the extension.

## What the extension reads

When you open the side panel, or when you click **Use this page**, the extension reads the active tab once:

- the page title
- the page URL
- the visible text on the page (what you would get by selecting the page and copying it)

The text is capped at 12,000 characters. The extension does not take screenshots. It does not read cookies, passwords, or form fields as a separate collection. Visible text can include whatever the page is showing, including text inside a form that is already on screen.

## When it reads

Only on those two clicks. It does not read in the background. It does not watch navigation. It does not re-read the page when you send another message unless you click **Use this page** again or open the panel again.

**Don't include** drops the snapshot. The next message is sent without it.

The snapshot stays in the side panel until you send a message that includes it, dismiss it, or capture a new one. It is sent to New Coworker only as part of a chat message you choose to send. <!-- // pragma: allowlist secret -->

## What your coworker does with it

The snapshot is attached to that one dashboard chat turn. Your coworker uses the same tools and the same permissions as dashboard chat, and the same AI budget. The coworker is told to use the page only when your message is about that page. A message about something else is answered without treating the page as the subject.

Example: on a HomeLight lead you can say "add this as a new client and start follow-up tomorrow." You can also ask an unrelated question, and the page is ignored.

## Sign-in

The extension uses your existing New Coworker login. It opens the New Coworker site. If you are already signed in, that session approves the extension. The extension stores a short-lived access token (one hour) and a refresh token (seven days) in the extension's own storage on this browser. It never asks for, sees, or stores your password. <!-- // pragma: allowlist secret -->

Sign out deletes those tokens from this browser. A token copied somewhere else keeps working until it expires.

## Businesses

If you can open more than one business, the side panel lists the ones you can chat for. It remembers the last one you used on this browser.

## What is not collected

- no continuous page access
- no browsing history
- no screenshots
- no broad access to every website in the background
- no passwords

The chat itself is the same dashboard chat already described in the New Coworker privacy policy. <!-- // pragma: allowlist secret -->
