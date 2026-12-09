import type { Metadata } from "next";
import Link from "next/link";
import { MarketingNav } from "@/components/marketing/MarketingNav";
import { MarketingFooter } from "@/components/marketing/MarketingFooter";
import { SITE_URL } from "@/lib/marketing/site-url";

/**
 * Step-by-step test plan for Zoom Marketplace reviewers ("New Coworker
 * OAuth"). Linked from the submission's release notes; test credentials are
 * provided in the release notes themselves, never on this page. Noindexed:
 * it's reviewer documentation, not marketing.
 */

export const metadata: Metadata = {
  title: "Zoom App Review: Test Plan",
  robots: { index: false, follow: false }
};

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <li className="rounded-2xl border border-parchment/10 bg-parchment/[0.02] p-6">
      <p className="text-xs font-semibold uppercase tracking-[0.22em] text-claw-green">Step {n}</p>
      <h3 className="mt-2 font-semibold text-parchment">{title}</h3>
      <div className="mt-2 space-y-2 text-sm leading-relaxed text-parchment/60">{children}</div>
    </li>
  );
}

export default function ZoomReviewTestPlanPage() {
  return (
    <div className="min-h-screen bg-deep-ink text-parchment">
      <MarketingNav />

      <section className="mx-auto max-w-3xl px-6 pb-24 pt-16">
        <p className="mb-4 text-xs font-semibold uppercase tracking-[0.22em] text-signal-teal">
          New Coworker OAuth · Zoom Marketplace review
        </p>
        <h1 className="text-4xl font-bold leading-tight tracking-tight text-parchment">
          Reviewer test plan
        </h1>
        <p className="mt-4 text-parchment/60">
          New Coworker is an AI coworker for businesses: it answers the phone, replies to
          SMS, email, and web chat, and books appointments. This integration lets it schedule Zoom
          meetings for the appointments it books, send customers the join link, and turn a
          cloud-recorded meeting&apos;s transcript into meeting minutes, automatically after the
          meeting (owner-controlled switch) or on demand. The steps below walk through
          authorization, every requested scope, the webhook event, and removal.{" "}
          <b>Test credentials are provided in the submission&apos;s release notes.</b>
        </p>

        <h2 className="mt-10 text-lg font-semibold text-parchment">
          Development client and feature flag
        </h2>
        <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-parchment/60">
          <li>
            The development and production OAuth clients use separate redirect URLs:
            development{" "}
            <code className="text-xs text-claw-green">
              {SITE_URL}/api/integrations/zoom/dev/callback
            </code>
            , production{" "}
            <code className="text-xs">{SITE_URL}/api/integrations/zoom/callback</code>.
          </li>
          <li>
            The development client&apos;s event subscription posts to its own endpoint,{" "}
            <code className="text-xs text-claw-green">{SITE_URL}/api/webhooks/zoom/dev</code>
            ; production posts to{" "}
            <code className="text-xs">{SITE_URL}/api/webhooks/zoom</code>.
          </li>
          <li>
            The test environment is our hosted application (HTTPS, not localhost) with a
            per-account feature flag: the reviewer test account is the only account flagged to
            authorize with the development Client ID{" "}
            <code className="text-xs text-claw-green">TYtgSqgyRPK9rH_Hj5EH2Q</code>, and it can
            reach all of the new functionality in this update (Step 8). Every other account
            authorizes with the production client.
          </li>
        </ul>

        <h2 className="mt-10 text-lg font-semibold text-parchment">Prerequisites</h2>
        <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-parchment/60">
          <li>The reviewer test account credentials from the release notes.</li>
          <li>Any Zoom account to connect (a free account works).</li>
          <li>
            The test business is pre-configured with a connected calendar, so bookings are real and
            end-to-end.
          </li>
        </ul>

        <ol className="mt-10 space-y-4">
          <Step n={1} title="Start at the app's landing URL">
            <p>
              Go to{" "}
              <Link
                href="/integrations/zoom/authorize"
                className="text-claw-green hover:underline"
              >
                newcoworker.com/integrations/zoom/authorize
              </Link>
              , the Direct Landing URL on the listing. Signed out, it sends you to the sign-in
              page and returns you here after login; signed in, it shows the{" "}
              <b>Authorize Zoom</b> button for your workspace. Sign in with the reviewer
              credentials from the release notes.
            </p>
            <p>
              The same authorization is also reachable in-product at{" "}
              <b>Dashboard → Integrations → Zoom</b>, which is where an existing customer manages
              or removes the connection.
            </p>
          </Step>

          <Step n={2} title="Authorize the Zoom integration (OAuth)">
            <p>
              Click <b>Authorize Zoom</b>. You are redirected to Zoom&apos;s consent page under
              the app&apos;s <b>development Client ID</b>{" "}
              <code className="text-xs text-claw-green">TYtgSqgyRPK9rH_Hj5EH2Q</code> with the
              development redirect URL{" "}
              <code className="text-xs text-claw-green">
                {SITE_URL}/api/integrations/zoom/dev/callback
              </code>
              , both of which you can confirm in the consent URL. The reviewer test account is
              deliberately routed to the development client so this review exercises the scope and
              event-subscription changes in this update, which do not exist on the production
              client until it is approved. Every other tenant continues to use the production
              client and its own redirect URL,{" "}
              <code className="text-xs">/api/integrations/zoom/callback</code>. Click{" "}
              <b>Allow</b>.
            </p>
            <p>
              Expected: you are returned to Dashboard → Integrations and the Zoom card shows{" "}
              <b>Connected</b> with your Zoom account&apos;s name and email (this exercises{" "}
              <code className="text-xs text-claw-green">user:read:user</code>).
            </p>
          </Step>

          <Step n={3} title="Create a meeting (book an appointment)">
            <p>
              Open <b>Dashboard → Chat</b> (the owner&apos;s chat with their AI coworker) and send:{" "}
              <i>&quot;Book a video appointment for John Smith tomorrow at 2pm, 30 minutes, phone
              +1 555 010 0000.&quot;</i>
            </p>
            <p>
              Expected: the coworker books the slot on the connected calendar and replies with a
              confirmation containing a <b>Zoom join link</b>. In your Zoom account (web portal →
              Meetings), a scheduled meeting titled after the appointment appears at that time.
              This exercises{" "}
              <code className="text-xs text-claw-green">meeting:write:meeting</code> and{" "}
              <code className="text-xs text-claw-green">meeting:write:invite_links</code>; the
              confirmation read-back covers{" "}
              <code className="text-xs text-claw-green">meeting:read:meeting</code> /{" "}
              <code className="text-xs text-claw-green">meeting:read:list_meetings</code>.
            </p>
          </Step>

          <Step n={4} title="Reschedule the appointment (meeting moves)">
            <p>
              In the same chat, send: <i>&quot;Move John Smith&apos;s appointment to 4pm the same
              day.&quot;</i>
            </p>
            <p>
              Expected: the calendar event moves and the <b>same</b> Zoom meeting shifts to the new
              time in your Zoom portal (no duplicate meeting is created). This exercises{" "}
              <code className="text-xs text-claw-green">meeting:update:meeting</code>.
            </p>
          </Step>

          <Step n={5} title="Cancel the appointment (meeting deleted)">
            <p>
              Send: <i>&quot;Cancel John Smith&apos;s appointment.&quot;</i>
            </p>
            <p>
              Expected: the calendar event is removed and the Zoom meeting disappears from your
              Zoom portal. This exercises{" "}
              <code className="text-xs text-claw-green">meeting:delete:meeting</code>.
            </p>
          </Step>

          <Step n={6} title="Import a meeting transcript (transcript + past-meeting scopes)">
            <p>
              This step exercises{" "}
              <code className="text-xs text-claw-green">
                cloud_recording:read:meeting_transcript
              </code>{" "}
              and <code className="text-xs text-claw-green">meeting:read:past_meeting</code>. On
              the Zoom account you connected in Step 2, start a short <b>instant</b> meeting,
              record it <b>to the cloud</b> with audio transcript enabled (Settings → Recording →
              Cloud recording → Create audio transcript), say a few sentences, then end the
              meeting and wait for Zoom&apos;s &quot;cloud recording is now available&quot; email
              (transcript processing can take a few minutes).
            </p>
            <p>
              Back on <b>Dashboard → Integrations → Zoom</b>, paste the meeting&apos;s{" "}
              <b>numeric meeting ID</b> into <b>Meeting minutes → Import transcript</b>.
            </p>
            <p>
              <b>
                How <code className="text-xs">meeting:read:past_meeting</code> is exercised
              </b>
              : Zoom&apos;s transcript endpoint does not resolve a numeric ID for an instant
              meeting (error 3322), so the app first calls{" "}
              <code className="text-xs text-claw-green">
                GET /past_meetings/&#123;meetingId&#125;
              </code>{" "}
              to translate your pasted ID into its past-meeting instance UUID, then fetches the
              transcript with{" "}
              <code className="text-xs text-claw-green">
                GET /meetings/&#123;uuid&#125;/transcript
              </code>{" "}
              (the <code className="text-xs">cloud_recording:read:meeting_transcript</code>{" "}
              scope). That ID-to-UUID translation and import de-duplication are the past-meeting
              scope&apos;s only uses; no other past-meeting data is read.
            </p>
            <p>
              Expected: the transcript is fetched from your Zoom account and saved to the
              business&apos;s Documents as meeting minutes (a success note with the generated
              summary appears on the card). If the meeting was not cloud-recorded with a
              transcript, an explanatory error is shown instead, and nothing is stored.
            </p>
          </Step>

          <Step n={7} title="Automatic meeting minutes (webhook + recording read scope)">
            <p>
              This step exercises the{" "}
              <code className="text-xs text-claw-green">recording.transcript_completed</code>{" "}
              event subscription and its Zoom-required event scope{" "}
              <code className="text-xs text-claw-green">cloud_recording:read:recording</code>{" "}
              (attached automatically by the Marketplace when a recording event is subscribed; the
              app makes no other use of it). On <b>Dashboard → Integrations → Zoom</b>, confirm
              the <b>Automatic meeting minutes</b> switch is on (it is on by default).
              Cloud-record another short meeting with audio transcript enabled (as in Step 6) and
              end it.
            </p>
            <p>
              Expected: once Zoom finishes processing the transcript and delivers the{" "}
              <code className="text-xs">recording.transcript_completed</code> webhook, the
              meeting&apos;s minutes appear in the business&apos;s <b>Documents</b> without any
              action on the dashboard, the transcript file itself is downloaded with the
              delivery&apos;s download token or the already-approved transcript scope. Turning the
              switch off and repeating the recording results in no automatic import (the manual
              import from Step 6 remains available). Redelivered events do not create duplicate
              documents.
            </p>
            <p>
              The development client&apos;s event subscription posts to its own endpoint,{" "}
              <code className="text-xs text-claw-green">{SITE_URL}/api/webhooks/zoom/dev</code>
              , and every delivery is verified with the app&apos;s Secret Token. Deauthorization
              events are scoped to the client named in the event payload, and transcript imports
              are de-duplicated per business, so deliveries for this review cannot disturb
              production customers.
            </p>
          </Step>

          <Step n={8} title="Booking attendance when a meeting ends">
            <p>
              This step exercises the{" "}
              <code className="text-xs text-claw-green">meeting.ended</code> event
              subscription and the granular scope{" "}
              <code className="text-xs text-claw-green">
                meeting:read:list_past_participants
              </code>
              . Book an appointment that creates a Zoom meeting (Dashboard → Bookings,
              or a test booking on the public page), join it as the host, and either
              have a second person stay for at least three minutes or end it with only
              the host in the room.
            </p>
            <p>
              Expected: when Zoom delivers <code className="text-xs">meeting.ended</code>,
              the app calls{" "}
              <code className="text-xs text-claw-green">
                GET /past_meetings/&#123;uuid&#125;/participants
              </code>
              . A guest who stayed at least three minutes marks the booking attended and
              adds the contact tag Call Done. No guest, or a guest who stayed under
              three minutes, marks the booking no-show and adds the tag No-show. Dashboard
              → Bookings lists the appointment under Recent bookings, where the attendance
              value can be corrected by hand. A later delivery of the same meeting does
              not add the tag again. If the scope is not on the token, attendance stays
              unmarked, nothing is tagged, and the owner sees a warning to reconnect Zoom.
            </p>
          </Step>

          <Step n={9} title="Remove the integration">
            <p>
              Back on <b>Dashboard → Integrations</b>, click <b>Disconnect</b> on the Zoom card and
              confirm. Expected: the card returns to its disconnected state; our server revokes the
              token with Zoom and deletes the stored credentials. Alternatively, remove the app
              from <b>marketplace.zoom.us → Manage → Added Apps</b>; our endpoint receives
              Zoom&apos;s <code className="text-xs text-claw-green">app_deauthorized</code> event
              and the next dashboard visit shows the connection as needing reconnection.
            </p>
          </Step>
        </ol>

        <h2 className="mt-10 text-lg font-semibold text-parchment">Notes for reviewers</h2>
        <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-parchment/60">
          <li>
            All endpoints are HTTPS-only (TLS 1.2+). OAuth state parameters are HMAC-signed and
            expire after 10 minutes.
          </li>
          <li>
            Zoom tokens are AES-256-GCM encrypted at rest and deleted on disconnect; refresh-token
            rotation is fully honored.
          </li>
          <li>
            End-user documentation (add / use / remove):{" "}
            <Link href="/integrations/zoom" className="text-claw-green hover:underline">
              newcoworker.com/integrations/zoom
            </Link>
            .
          </li>
          <li>
            Questions during review:{" "}
            <Link href="/contact" className="text-claw-green hover:underline">
              newcoworker.com/contact
            </Link>{" "}
            or the developer contact email on the submission.
          </li>
        </ul>
      </section>

      <MarketingFooter />
    </div>
  );
}
