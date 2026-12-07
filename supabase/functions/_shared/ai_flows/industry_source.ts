/**
 * A lead opening must not name an industry the form and website answers
 * never stated. Extractors sometimes fill a blank with a familiar industry
 * (KYP Ads, Oct 26 2026: a massage-therapy owner was greeted as
 * Dental/Healthcare). The shared send path replaces that guess with
 * "your business".
 */

const NEUTRAL_INDUSTRY = new Set([
  "your business",
  "your industry",
  "none",
  "n/a",
  "na",
  "other",
  "unknown",
  "null"
]);

export function industryIsSourced(value: string, corpus: string): boolean {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || NEUTRAL_INDUSTRY.has(trimmed)) return true;
  const hay = corpus.toLowerCase();
  if (hay.includes(trimmed)) return true;
  const tokens = trimmed.split(/[^a-z0-9]+/).filter((token) => token.length >= 4);
  if (tokens.length === 0) return false;
  return tokens.every((token) => hay.includes(token));
}

function collectSourceStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSourceStrings(item, out);
    return;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) {
      collectSourceStrings(item, out);
    }
  }
}

/**
 * Form and website answers live on the trigger (including nested field
 * data). Extracted vars are the model's own words, so a guess copied into
 * lead_notes must not count as a source.
 */
export function industrySourceCorpus(scope: {
  vars?: Record<string, unknown>;
  trigger?: Record<string, unknown>;
}): string {
  const parts: string[] = [];
  collectSourceStrings(scope.trigger ?? {}, parts);
  return parts.join("\n");
}

/**
 * Replace an industry variable's value in an already-rendered body when
 * that value is not written in the form or website answers.
 */
export function scrubUnsourcedIndustry(
  body: string,
  scope: { vars?: Record<string, unknown>; trigger?: Record<string, unknown> }
): string {
  const corpus = industrySourceCorpus(scope);
  let next = body;
  for (const [key, raw] of Object.entries(scope.vars ?? {})) {
    if (!/industry/i.test(key) || typeof raw !== "string") continue;
    const value = raw.trim();
    if (!value || industryIsSourced(value, corpus) || !next.includes(value)) continue;
    next = next.split(value).join("your business");
  }
  return next;
}

/** Whether an industry value is a placeholder, never a real industry. */
export function isPlaceholderIndustry(value: string): boolean {
  const trimmed = value.trim().toLowerCase().replace(/\.+$/, "");
  return NEUTRAL_INDUSTRY.has(trimmed);
}

const PLACEHOLDER_INDUSTRY_CLAUSE_RE =
  /\bIndustry:\s*(?:your business|your industry|none|n\/a|na|other|unknown|null)(?=\s*(?:[.,;]|$))[.,;]?\s*/gi;

/**
 * Drop the whole "Industry: <placeholder>" clause (label and value) from
 * an OWNER-facing alert, the same drop-the-line-instead-of-printing-the-
 * placeholder pattern lead_alert_header.ts uses for a sentinel lead type.
 * Real industries stay byte-identical. Lead-facing texts are untouched:
 * they keep reading naturally with {{vars.lead_industry}}, so only the
 * planner's notify_owner / notify_lead_owner cases call this. When nothing
 * matched the body is returned byte-identical: no spacing normalization,
 * no blank-line drops. When a clause matched, only the matched lines are
 * touched; every other line (blank lines included) is kept as written.
 */
export function dropPlaceholderIndustryClause(body: string): string {
  const lines = body.split("\n");
  let matched = false;
  const kept: string[] = [];
  for (const line of lines) {
    PLACEHOLDER_INDUSTRY_CLAUSE_RE.lastIndex = 0;
    if (!PLACEHOLDER_INDUSTRY_CLAUSE_RE.test(line)) {
      kept.push(line);
      continue;
    }
    matched = true;
    const next = line
      .replace(PLACEHOLDER_INDUSTRY_CLAUSE_RE, "")
      .replace(/ {2,}/g, " ")
      .replace(/\s+([,.])/g, "$1")
      .trim();
    if (next) kept.push(next);
  }
  return matched ? kept.join("\n") : body;
}
