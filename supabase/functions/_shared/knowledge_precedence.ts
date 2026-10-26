/**
 * Knowledge document (identity_md) wins over memory on conflicts.
 *
 * Memory is an append-only log that can keep a price the owner has already
 * corrected in the knowledge document. Prompt assembly, ranked retrieval,
 * and the lead-reply guard all read claims through this module so a stale
 * bullet cannot outvote the document, especially on pricing and policy.
 *
 * Pure. Both the Next runtime and the Deno SMS worker import it.
 */

export const KNOWLEDGE_WINS_LINE =
  "When the knowledge document (identity) and memory disagree, the knowledge document wins, especially on pricing and policy. Do not quote a price, a minimum, or a banned phrase from memory that the knowledge document contradicts.";

export type MoneySlots = {
  /** First figure for the unit. The safe fallback sentence uses this. */
  week?: string;
  day?: string;
  month?: string;
  /** Every distinct figure for the unit, in the order the text states them. */
  all: { week: string[]; day: string[]; month: string[] };
};

export type PolicyClaims = {
  money: MoneySlots;
  /** "none" when the text says there is no minimum. "required" when it states one. */
  metaMinimum: "none" | "required" | null;
  /** Phrases the text tells the coworker never to say. */
  banned: string[];
};

const MONEY_RE =
  /\$\s*(\d+(?:\.\d+)?)(?:\s*-\s*\$?\s*(\d+(?:\.\d+)?))?\s*(?:a|per|\/)\s*(weeks?|days?|months?)/gi;

function normAmount(raw: string): string {
  return String(Number(raw));
}

type MoneyUnit = "week" | "day" | "month";

function slotFor(unit: string): MoneyUnit {
  const lower = unit.toLowerCase();
  if (lower.startsWith("week")) return "week";
  if (lower.startsWith("day")) return "day";
  return "month";
}

export function moneySlots(text: string): MoneySlots {
  const all: MoneySlots["all"] = { week: [], day: [], month: [] };
  const out: MoneySlots = { all };
  for (const match of text.matchAll(MONEY_RE)) {
    // Groups 1 and 3 are required by MONEY_RE. Group 2 is the optional high.
    const unit = match[3] as string;
    const slot = slotFor(unit);
    const low = normAmount(match[1] as string);
    const high = match[2] ? normAmount(match[2]) : "";
    const value = high ? `${low}-${high}` : low;
    if (all[slot].includes(value)) continue;
    all[slot].push(value);
    if (!out[slot]) out[slot] = value;
  }
  return out;
}

export function policyClaims(text: string): PolicyClaims {
  const lower = text.toLowerCase();
  const withoutNever = lower.replace(/never say[^.\n]{0,160}/g, "");
  const saysNone = /\bno minimum\b|\bhas no minimum\b|\bwithout a minimum\b/.test(lower);
  const saysRequired =
    /\bmeta requires\b|\brequires a \$|\bday minimum\b|\bminimum ad spend\b|\bcommit to \$/.test(
      withoutNever
    );
  let metaMinimum: PolicyClaims["metaMinimum"] = null;
  if (saysNone && !saysRequired) metaMinimum = "none";
  else if (saysRequired) metaMinimum = "required";

  const banned: string[] = [];
  const neverBlobs: string[] = [];
  for (const match of lower.matchAll(/never say([^.\n]{0,160})/g)) {
    if (match[1]) neverBlobs.push(match[1]);
  }
  const neverBlob = neverBlobs.join(" ");
  if (neverBlob.includes("meta requires") || saysNone) banned.push("meta requires");
  if (/\bminimum\b/.test(neverBlob) || saysNone) banned.push("minimum");

  return { money: moneySlots(text), metaMinimum, banned };
}

/** A stated figure conflicts only when the document lists figures and this one is not among them. */
function statedPricesOutside(stated: string[], allowed: string[]): boolean {
  if (stated.length === 0 || allowed.length === 0) return false;
  return stated.some((price) => !allowed.includes(price));
}

/**
 * True when `text` asserts a phrase the authority banned, or states a
 * different price or the opposite minimum rule.
 */
export function textConflictsWithAuthority(text: string, authority: string): boolean {
  if (!authority.trim() || !text.trim()) return false;
  const mine = policyClaims(text);
  const auth = policyClaims(authority);
  if (statedPricesOutside(mine.money.all.week, auth.money.all.week)) return true;
  if (statedPricesOutside(mine.money.all.day, auth.money.all.day)) return true;
  if (statedPricesOutside(mine.money.all.month, auth.money.all.month)) return true;
  if (mine.metaMinimum && auth.metaMinimum && mine.metaMinimum !== auth.metaMinimum) return true;
  return assertsBanned(text, auth.banned);
}

/** A line that states a banned phrase, not a line that only forbids one. */
export function assertsBanned(text: string, banned: readonly string[]): boolean {
  const lower = text.toLowerCase();
  if (/never say/.test(lower)) return false;
  if (banned.includes("meta requires") && lower.includes("meta requires")) return true;
  if (
    banned.includes("minimum") &&
    /\bminimum\b/.test(lower) &&
    /(\$|\bmeta\b|ad spend|\/day|\bper day\b|\ba day\b)/.test(lower)
  ) {
    return true;
  }
  return false;
}

/**
 * Drop bullet lines in `md` that contradict `authority`. Non-bullet lines
 * stay. When nothing conflicts, the original string is returned unchanged.
 */
export function stripConflictingBullets(
  md: string,
  authority: string
): { kept: string; removed: string[] } {
  if (!md || !authority.trim()) return { kept: md, removed: [] };
  const removed: string[] = [];
  let changed = false;
  const keptLines: string[] = [];
  for (const line of md.split("\n")) {
    const match = /^\s*[-*•]\s+(.*)$/.exec(line);
    const bullet = match ? (match[1] as string) : "";
    if (match && textConflictsWithAuthority(bullet, authority)) {
      removed.push(bullet.trim());
      changed = true;
      continue;
    }
    keptLines.push(line);
  }
  if (!changed) return { kept: md, removed: [] };
  return { kept: keptLines.join("\n"), removed };
}

/**
 * Memory text safe to put in a prompt next to the knowledge document.
 * Conflicting bullets and conflicting prose lines are omitted. The stored
 * document is not modified here.
 */
export function memoryForPrompt(identityMd: string, memoryMd: string): string {
  if (!identityMd.trim()) return memoryMd;
  const stripped = stripConflictingBullets(memoryMd, identityMd).kept;
  const lines = stripped.split("\n").filter((line) => {
    if (!line.trim()) return true;
    if (/^\s*[-*•]\s+/.test(line) || /^\s*#{1,6}\s+/.test(line) || /^---\s*$/.test(line.trim())) {
      return true;
    }
    return !textConflictsWithAuthority(line, identityMd);
  });
  return lines.join("\n");
}

function alignPrices(sentence: string, identity: string): string {
  const auth = moneySlots(identity);
  return sentence.replace(MONEY_RE, (full, low: string, high: string | undefined, unit: string) => {
    const slot = slotFor(unit);
    const mine = high ? `${normAmount(low)}-${normAmount(high)}` : normAmount(low);
    const allowed = auth.all[slot];
    // Several allowed figures: a second real price (an add-on, a tier) must
    // stay. A figure in none of them is left for the conflict check, which
    // replaces the sentence instead of guessing which allowed price was meant.
    if (allowed.length !== 1 || allowed[0] === mine) return full;
    const word = slot === "week" ? "week" : slot === "day" ? "day" : "month";
    return `$${allowed[0]} a ${word}`;
  });
}

function sentenceBreaksBan(sentence: string, claims: PolicyClaims): boolean {
  if (assertsBanned(sentence, claims.banned)) return true;
  if (claims.metaMinimum === "none" && policyClaims(sentence).metaMinimum === "required") return true;
  return false;
}

/** One safe sentence drawn only from the knowledge document. */
export function safePricingSentence(identityMd: string): string {
  const claims = policyClaims(identityMd);
  const parts: string[] = [];
  if (claims.money.week) parts.push(`Management is $${claims.money.week} a week.`);
  if (claims.metaMinimum === "none") {
    const day = claims.money.day
      ? ` About $${claims.money.day} a day is a recommendation, not a rule.`
      : "";
    parts.push(`Meta has no minimum.${day}`);
  } else if (claims.money.day) {
    parts.push(`A sensible daily budget is about $${claims.money.day}.`);
  }
  if (parts.length === 0) return "I'll stay with the pricing in the knowledge document.";
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/**
 * Rewrite a lead reply that states a price or a banned phrase the knowledge
 * document contradicts. Returns the original string when nothing conflicts.
 */
export function guardLeadPricingReply(reply: string, identityMd: string): string {
  const identity = identityMd.trim();
  const original = reply.trim();
  if (!identity || !original) return reply;
  const claims = policyClaims(identity);
  if (
    !claims.money.week &&
    !claims.money.day &&
    !claims.money.month &&
    !claims.metaMinimum &&
    claims.banned.length === 0
  ) {
    return reply;
  }
  const safe = safePricingSentence(identity);
  let safeUsed = false;
  const parts: string[] = [];
  for (const sentence of original.split(/(?<=[.!?])\s+/)) {
    const trimmed = sentence.trim();
    const priced = alignPrices(trimmed, identity);
    if (sentenceBreaksBan(priced, claims) || textConflictsWithAuthority(priced, identity)) {
      if (!safeUsed) {
        parts.push(safe);
        safeUsed = true;
      }
      continue;
    }
    parts.push(priced);
  }
  const next = parts.join(" ").trim();
  return next === original ? reply : next;
}
