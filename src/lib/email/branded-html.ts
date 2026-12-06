import { SITE_URL } from "@/lib/marketing/site-url";
/**
 * Branded transactional HTML for owner emails (Resend multipart).
 *
 * Markup mirrors the Supabase Auth-style templates (dark shell, green CTA).
 * Keep in sync with `supabase/functions/_shared/branded_email_html.ts` for Edge.
 *
 * Supabase Dashboard auth templates (Confirm signup, Magic link, Reset password)
 * are not generated here, operators should paste the same visual structure
 * using `{{ .SiteURL }}`, `{{ .ConfirmationURL }}`, `{{ .Email }}`.
 */

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Escape a URL for use in an HTML double-quoted attribute. */
export function escapeAttr(url: string): string {
  return escapeHtml(url);
}

export type BrandedBodyBlock =
  | { kind: "text"; text: string }
  /** Fixed markup only, never pass untrusted strings. */
  | { kind: "html"; html: string }
  /**
   * Block-level markup emitted UNWRAPPED (the `html` kind wraps in a <p>,
   * which is invalid around h2/ul/table). Pass only markup that was built
   * from escaped input, e.g. the blog renderer's output.
   */
  | { kind: "raw"; html: string };

export type BrandedEmailHtmlInput = {
  /** Origin only, no trailing slash (e.g. https://www.newcoworker.com). Used for logo + <title> asset URL. */
  siteUrl: string;
  documentTitle: string;
  heading: string;
  bodyBlocks: BrandedBodyBlock[];
  cta?: { label: string; href: string };
  /** When true (default), render fallback URL section using `cta.href` or `fallbackHref`. */
  includeFallbackLink?: boolean;
  fallbackHref?: string;
  warningLine?: string;
  securityNote?: string;
  recipientEmail: string;
  /** One-click unsubscribe URL (urgent alerts / digest). Shown as muted footer line. */
  unsubscribeUrl?: string | null;
  /**
   * When false, omit the platform team signature block. Set false for mail
   * sent under a TENANT identity (e.g. email campaigns from the coworker
   * mailbox), the platform's name/phone must not appear under a business's
   * From header. Defaults to true (platform-sent mail).
   */
  platformSignature?: boolean;
  /**
   * A tenant page's own logo, shown in the header instead of the platform
   * logo. The platform signature below keeps the platform logo either way:
   * the signature is the platform's sign-off, the header is the page's.
   */
  logoUrl?: string | null;
  /** Alt text for the page logo; defaults to "New Coworker". */
  logoAlt?: string;
};

/**
 * The platform sign-off: logo left, stacked details right. Mirrors
 * docs/email-signatures.html, the canonical artwork.
 *
 * Extracted so it has ONE definition. The HQ team-inbox flow signs its replies
 * with it too, and the hand-written second copy drifted immediately: it
 * invented a team@newcoworker.com line and dropped the logo, the title and the
 * phone number.
 *
 * PLATFORM IDENTITY ONLY. It carries New Coworker's name, founder and phone,
 * so it must never render under a tenant's own From header. Callers enforce
 * that: `buildBrandedEmailHtml` via `platformSignature: false`, and the AiFlow
 * send path by refusing the flag for any business but HQ.
 */
export function platformSignatureHtml(
  logoSrc: string,
  opts?: {
    /**
     * Which canvas this sits on. The template shell is dark, but a REPLY in a
     * normal mail thread renders on the client's white background, where the
     * dark-shell palette is near-invisible: parchment text on white is about
     * 1.1:1. Defaults to "dark" so every existing caller is untouched.
     */
    background?: "dark" | "light";
  }
): string {
  const light = opts?.background === "light";
  // Same block, legible on either canvas. The light values are the dark ones
  // inverted against #FFFFFF: ink for body text, a muted slate for the title
  // line, and a deepened teal for links because #2EC4B6 on white is only
  // ~2.1:1 and fails as body-sized text.
  const text = light ? "#0D2235" : "#F5F0E8";
  const muted = light ? "#5B6B7D" : "#8a9bb0";
  const link = light ? "#0B7A70" : "#2EC4B6";
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">
    <tr>
      <td style="vertical-align:middle;padding:0 16px 0 0;">
        <img src="${escapeAttr(logoSrc)}" alt="New Coworker" width="56" height="56" style="display:block;width:56px;height:56px;border-radius:10px;">
      </td>
      <td style="vertical-align:middle;border-left:2px solid #2EC4B6;padding:2px 0 2px 16px;font-size:13px;line-height:1.55;color:${text};">
        <span style="font-weight:700;">The New Coworker Team</span><br>
        <span style="font-style:italic;color:${muted};">Brian Lane, Founder</span><br>
        Call: <a href="tel:+16023131823" style="color:${text};text-decoration:none;">602.313.1823</a><br>
        Web: <a href="${SITE_URL}" target="_blank" style="color:${link};text-decoration:underline;">newcoworker.com</a>
      </td>
    </tr>
  </table>`;
}

/**
 * Plain-text twin, for the text/plain alternative of a multipart send. Same
 * facts in the same order, so a client showing the text part is not reading a
 * different signature from the one in the HTML part.
 */
export const PLATFORM_SIGNATURE_TEXT = [
  "The New Coworker Team",
  "Brian Lane, Founder",
  "Call: 602.313.1823",
  "Web: newcoworker.com"
].join("\n");

function renderBodyBlocks(blocks: BrandedBodyBlock[]): string {
  return blocks
    .map((b) => {
      if (b.kind === "text") {
        const t = escapeHtml(b.text);
        // pre-line keeps intentional \n (digest stats, bullet lists); HTML collapses them otherwise.
        return `<p style="margin:0 0 16px;font-size:16px;line-height:1.6;color:#F5F0E8;white-space:pre-line;">${t}</p>`;
      }
      if (b.kind === "raw") {
        return b.html;
      }
      return `<p style="margin:0 0 16px;font-size:16px;line-height:1.6;color:#F5F0E8;">${b.html}</p>`;
    })
    .join("");
}

export function buildBrandedEmailHtml(input: BrandedEmailHtmlInput): string {
  const siteUrl = input.siteUrl.replace(/\/$/, "");
  const logoSrc = `${siteUrl}/logo.png`;
  const headerLogoSrc = input.logoUrl?.trim() ? input.logoUrl.trim() : logoSrc;
  const headerLogoAlt = input.logoUrl?.trim()
    ? (input.logoAlt?.trim() ?? "New Coworker")
    : "New Coworker";
  const year = new Date().getFullYear();

  const fallbackTarget = input.fallbackHref ?? (input.cta ? input.cta.href : "");
  const showFallback =
    input.includeFallbackLink !== false &&
    fallbackTarget.length > 0 &&
    (input.cta !== undefined || input.fallbackHref !== undefined);

  const warningBlock = input.warningLine
    ? `<p style="margin:0;font-size:16px;line-height:1.6;color:#FF6B35;font-weight:600;">${escapeHtml(
        input.warningLine
      )}</p>`
    : "";

  const ctaBlock =
    input.cta !== undefined
      ? `<tr><td align="center" style="padding:0 40px 32px;">
  <a href="${escapeAttr(input.cta.href)}" target="_blank" style="display:inline-block;background-color:#1BD96A;color:#0D2235;font-size:16px;font-weight:700;text-decoration:none;padding:14px 40px;border-radius:8px;mso-padding-alt:0;text-align:center;">
    <!--[if mso]><i style="mso-font-width:200%;mso-text-raise:30px;" hidden>&nbsp;</i><![endif]-->
    <span style="mso-text-raise:15px;">${escapeHtml(input.cta.label)}</span>
    <!--[if mso]><i style="mso-font-width:200%;" hidden>&nbsp;</i><![endif]-->
  </a>
</td></tr>`
      : "";

  const fallbackBlock = showFallback
    ? `<tr><td style="padding:0 40px 32px;">
  <p style="margin:0;font-size:13px;line-height:1.5;color:#8a9bb0;">If the button doesn't work, copy and paste this link into your browser:</p>
  <p style="margin:8px 0 0;font-size:13px;line-height:1.5;word-break:break-all;"><a href="${escapeAttr(
    fallbackTarget
  )}" style="color:#2EC4B6;text-decoration:underline;">${escapeHtml(fallbackTarget)}</a></p>
</td></tr>`
    : "";

  const securityBlock = input.securityNote
    ? `<tr><td style="padding:0 40px 32px;">
  <p style="margin:0;font-size:13px;line-height:1.5;color:#8a9bb0;">${escapeHtml(input.securityNote)}</p>
</td></tr>`
    : "";

  const unsubscribeBlock =
    input.unsubscribeUrl && input.unsubscribeUrl.length > 0
      ? `<tr><td style="padding:0 40px 24px;">
  <p style="margin:0;font-size:12px;line-height:1.5;color:#5a7186;">Don't want these emails? <a href="${escapeAttr(
    input.unsubscribeUrl
  )}" style="color:#2EC4B6;text-decoration:underline;">Unsubscribe</a></p>
</td></tr>`
      : "";

  // Platform signature (Truly-style: logo left, stacked details right). The
  // phone line is the HQ number, answered by our own AI coworker (the demo).
  // Deliberately no physical address. Mirrors docs/email-signatures.html.
  const signatureBlock =
    input.platformSignature === false
      ? ""
      : `<tr><td style="padding:0 40px 32px;">\n  ${platformSignatureHtml(logoSrc)}\n</td></tr>`;

  const bodyInner = renderBodyBlocks(input.bodyBlocks);
  const bodyCellInner = [bodyInner, warningBlock].filter(Boolean).join("\n  ");
  const bodyRow = bodyCellInner
    ? `<tr><td style="padding:0 40px 32px;">
  ${bodyCellInner}
</td></tr>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<title>${escapeHtml(input.documentTitle)}</title>
</head>
<body style="margin:0;padding:0;background-color:#0D2235;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Oxygen,Ubuntu,Cantarell,'Helvetica Neue',Arial,sans-serif;">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background-color:#0D2235;">
<tr><td align="center" style="padding:40px 16px;">
<table role="presentation" cellpadding="0" cellspacing="0" width="600" style="max-width:600px;width:100%;background-color:#142d44;border-radius:12px;overflow:hidden;">

<tr><td align="center" style="padding:40px 40px 24px;">
  <img src="${escapeAttr(headerLogoSrc)}" alt="${escapeAttr(headerLogoAlt)}" width="160" style="display:block;max-width:160px;height:auto;">
</td></tr>

<tr><td align="center" style="padding:0 40px 16px;">
  <h1 style="margin:0;font-size:26px;font-weight:700;color:#F5F0E8;line-height:1.3;">${escapeHtml(input.heading)}</h1>
</td></tr>

${bodyRow}
${ctaBlock}
${fallbackBlock}
${securityBlock}
${signatureBlock}

<tr><td style="padding:0 40px;">
  <div style="border-top:1px solid #1e3a52;"></div>
</td></tr>

${unsubscribeBlock}
<tr><td align="center" style="padding:24px 40px 40px;">
  <p style="margin:0 0 8px;font-size:12px;color:#5a7186;line-height:1.5;">&copy; ${year} New Coworker. All rights reserved.</p>
  <p style="margin:0;font-size:12px;color:#5a7186;line-height:1.5;">This email was sent to ${escapeHtml(input.recipientEmail)}</p>
</td></tr>

</table>
</td></tr>
</table>
</body>
</html>`;
}
