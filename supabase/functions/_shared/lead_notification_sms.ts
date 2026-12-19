/**
 * Third-party lead-notification SMS templates.
 *
 * Portal and listing-alert senders text structured notices about a lead.
 * Those senders are machines, not the buyer, so the default coworker must
 * not reply to them as if they were the lead. Detection requires at least
 * two structural signals so ordinary human sentences stay on the normal
 * customer path.
 */
export function isLeadNotificationSms(text: string): boolean {
  const body = text.replace(/\s+/g, " ").trim();
  if (!body) return false;
  const lower = body.toLowerCase();

  const labeledFields = [
    /\bname\s*:/i,
    /\bphone\s*:/i,
    /\bemail\s*:/i,
    /\bproperty\s*:/i,
    /\baddress\s*:/i
  ].filter((pattern) => pattern.test(body)).length;
  const hasYourLead = /\byour lead\b/i.test(body);
  const hasNewLeadBanner = /\bnew\b[^.!?\n]{0,40}\blead\s*!/i.test(body);
  const hasActivity =
    /\b(?:favorited|viewed|requested a tour|saved (?:a|the|this) (?:home|house|property|listing)|toured)\b/i.test(
      body
    );
  const hasLeadAlertPhrase = /\b(?:lead alert|new lead|lead notification)\b/i.test(body);

  // An activity word or "your lead" plus a single labeled field is a
  // sentence a customer can write ("I toured it yesterday, Address: 123
  // Example Street, can we talk?"), and closing that job silences a real
  // customer with no reply and no team alert. Those arms need two labeled
  // fields, the template shape portal notices actually use. The banner
  // arm stays at one: "New Portal Lead!" is not customer prose.
  if (hasYourLead && labeledFields >= 2) return true;
  if (hasNewLeadBanner && labeledFields >= 1) return true;
  if (hasActivity && labeledFields >= 2) return true;
  if (hasLeadAlertPhrase && labeledFields >= 2) return true;
  return labeledFields >= 3 && /\blead\b/.test(lower);
}
