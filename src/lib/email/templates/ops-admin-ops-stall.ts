/**
 * Operator email: an admin ops job has been re-kicked past the stall limit.
 * The sweep keeps retrying. This mail is the point where a person should look.
 */

import { buildBrandedEmailHtml } from "@/lib/email/branded-html";
import { opsNotificationEmail } from "@/lib/email/templates/ops-vps-deletion";

export type OpsAdminOpsStallInput = {
  jobId: string;
  kind: string;
  stepIndex: number;
  stepTotal: number;
  stallKicks: number;
  businessId: string | null;
  /** App origin without a trailing slash, for the branded shell. */
  siteUrl: string;
};

type OpsAdminOpsStallEmail = {
  subject: string;
  text: string;
  html: string;
};

export function buildOpsAdminOpsStallEmail(input: OpsAdminOpsStallInput): OpsAdminOpsStallEmail {
  const subject = `[ops] Admin ops job re-kicked ${input.stallKicks} times (${input.kind})`;
  const who = input.businessId ? `Business id: ${input.businessId}` : "Scope: fleet";
  const href = input.businessId
    ? `${input.siteUrl}/admin/${input.businessId}`
    : `${input.siteUrl}/admin/fleet`;
  const textLines = [
    `An admin ops job has been re-kicked ${input.stallKicks} times. The call that starts the next box was lost, and the stall sweep sent it again.`,
    [
      `Job id: ${input.jobId}`,
      `Kind: ${input.kind}`,
      `Step: ${input.stepIndex}/${input.stepTotal}`,
      who
    ].join("\n"),
    "The sweep keeps trying. The worker still takes the lease before it runs a box, so a second kick does not run the same box twice."
  ];
  const text = textLines.join("\n\n");
  const html = buildBrandedEmailHtml({
    platformSignature: false,
    siteUrl: input.siteUrl,
    documentTitle: subject,
    heading: "Admin ops job stalled",
    bodyBlocks: textLines.map((block) => ({ kind: "text" as const, text: block })),
    cta: { label: "Open admin", href },
    recipientEmail: opsNotificationEmail()
  });
  return { subject, text, html };
}
