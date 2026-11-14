/**
 * Lockstep copy of supabase/functions/_shared/greeting_name.ts.
 *
 * The bridge is rsynced to the VPS alone and cannot import the shared
 * module. Keep the two bodies the same. tests/greeting-name.test.ts
 * compares their outputs and fails if they drift.
 *
 * One rule for every channel that addresses a contact: SMS preambles,
 * AiFlow {{vars.name.first}} templates (SMS, email, and voice scripts),
 * follow-up cadence, warm-call lead texts, calendar reminders, webchat,
 * the monthly owner email, and this voice bridge.
 *
 * A business, brand, or other non-person label must not be split into a
 * first name. "A & A" is not someone named A. "Top Choice Roofing" is not
 * someone named Top. Callers greet with no name, or with "Hi there".
 *
 * A real person's name still comes through, including hyphenated
 * (Mary-Jane), accented (José, Renée), and Spanish (María de la Cruz)
 * names. A shouted lead-form name (SHABIR LUKMANJI) is still a person.
 * All-caps is a brand only when the name is a short acronym (IBM, KYP ADS)
 * or it also carries a business marker.
 */

/** Platform rule. Ride it on every model prompt that may greet a contact. */
export const GREETING_NAME_PROMPT_LINE =
  "Never pull a first name out of a business, brand, or other non-person " +
  "label: a company suffix such as LLC, Inc, or Co, an ampersand, a single " +
  "letter, an all-caps short brand, or a word such as Top, Best, Pro, " +
  "Solutions, Group, or Services. When the name is one of those, greet them " +
  "without a name, or open with Hi there.";

/** Tokens that mark the whole saved label as an organisation. */
const BUSINESS_TOKENS = new Set([
  "ads",
  "advertising",
  "agency",
  "associates",
  "co",
  "companies",
  "company",
  "consulting",
  "corp",
  "corporation",
  "crew",
  "dba",
  "enterprises",
  "gmbh",
  "group",
  "groups",
  "holdings",
  "hq",
  "inc",
  "incorporated",
  "industries",
  "limited",
  "llc",
  "llp",
  "lp",
  "ltd",
  "marketing",
  "media",
  "partners",
  "partnership",
  "pc",
  "plc",
  "pllc",
  "service",
  "services",
  "solution",
  "solutions",
  "staff",
  "team"
]);

/**
 * First words that are not given names. Matched as a whole token, so
 * "Topher" and "Professional" (the latter is listed on its own) survive
 * when they are not exactly these words.
 */
const LEADING_NON_PERSON = new Set([
  "accounts",
  "admin",
  "best",
  "billing",
  "elite",
  "express",
  "hello",
  "hi",
  "info",
  "mega",
  "office",
  "premier",
  "premium",
  "prime",
  "pro",
  "professional",
  "quality",
  "sales",
  "super",
  "support",
  "the",
  "top",
  "ultimate",
  "ultra"
]);

/** Surname particles. "de la Cruz" is not a person named De. */
const PARTICLES = new Set([
  "da",
  "das",
  "de",
  "del",
  "den",
  "der",
  "di",
  "do",
  "dos",
  "du",
  "el",
  "la",
  "le",
  "saint",
  "st",
  "van",
  "von"
]);

/** Whole-string stand-ins after letters and digits are kept and the rest dropped. */
const PLACEHOLDER_COMPACT = new Set([
  "caller",
  "client",
  "contact",
  "customer",
  "friend",
  "guest",
  "lead",
  "na",
  "none",
  "noname",
  "notgiven",
  "notprovided",
  "null",
  "prospect",
  "there",
  "undefined",
  "unknown"
]);

/** First-token stand-ins. "None Smith" is not a person named None. */
const PLACEHOLDER_TOKENS = new Set([
  "caller",
  "client",
  "contact",
  "customer",
  "friend",
  "guest",
  "lead",
  "none",
  "null",
  "prospect",
  "there",
  "undefined",
  "unknown"
]);

function normalizeName(raw: string | null | undefined): string {
  return (raw ?? "").trim().normalize("NFC").replace(/[{}]/g, "");
}

function firstToken(trimmed: string): string {
  const space = trimmed.search(/\s/u);
  const raw = space === -1 ? trimmed : trimmed.slice(0, space);
  return raw.replace(/^[^\p{L}\p{M}]+|[^\p{L}\p{M}'.-]+$/gu, "");
}

function classifyTokens(name: string): string[] {
  return name.replace(/\./g, "").toLowerCase().match(/\p{L}+/gu) ?? [];
}

/**
 * A later word that can be a surname: not a particle and not a marketing
 * word. "Lee", "Kim", and "Ng" count. "Pro" and "Van" do not.
 */
function isPlausibleSurname(token: string): boolean {
  if (token.length < 2) return false;
  if (LEADING_NON_PERSON.has(token)) return false;
  if (PARTICLES.has(token)) return false;
  return true;
}

/**
 * Three-letter given names that lead forms shout in all caps. A lone
 * all-caps word of this length is a brand (UPS, ADT, USA) unless it is
 * one of these. Two-letter initials are handled separately.
 */
const COMMON_GIVEN_NAMES = new Set([
  "abe",
  "ada",
  "ali",
  "amy",
  "ana",
  "ann",
  "ava",
  "bea",
  "ben",
  "bob",
  "dee",
  "eli",
  "eva",
  "eve",
  "gia",
  "hal",
  "ian",
  "ida",
  "ira",
  "jan",
  "jay",
  "joe",
  "jon",
  "joy",
  "ken",
  "kim",
  "lea",
  "leo",
  "liz",
  "lou",
  "luz",
  "lyn",
  "mae",
  "max",
  "may",
  "mel",
  "mia",
  "nan",
  "ned",
  "pam",
  "pat",
  "peg",
  "ray",
  "rob",
  "rod",
  "ron",
  "roy",
  "sal",
  "sam",
  "sue",
  "ted",
  "tia",
  "tim",
  "tom",
  "val",
  "zoe"
]);

/**
 * All-caps brand: UPS, ADT, IBM, AAA, CRM, or a short token with no
 * surname after it (TJ PRO, AMY PRO). A shouted personal name stays a
 * person: SHABIR LUKMANJI, BOB, AMY LEE, JOE KIM, JOE NG, and two-letter
 * initials with a surname (AJ Smith, JR Lopez, TJ Lee).
 */
function isAllCapsAcronym(original: string): boolean {
  const lettersOnly = original.replace(/[^\p{L}]/gu, "");
  if (lettersOnly.length === 0) return false;
  if (lettersOnly !== lettersOnly.toUpperCase()) return false;
  // Caseless scripts (CJK, Arabic, Hebrew, Indic) compare equal to their
  // own upper and lower case. They are names, not IBM-style brands.
  if (lettersOnly === lettersOnly.toLowerCase()) return false;
  const tokens = classifyTokens(original);
  if (!tokens.every((token) => token.length <= 3)) return false;
  if (tokens.length === 1) {
    const only = tokens.join("");
    if (only.length <= 2) return false;
    return !COMMON_GIVEN_NAMES.has(only);
  }
  const first = tokens[0];
  if (!tokens.slice(1).some(isPlausibleSurname)) return true;
  if (first.length <= 2) return false;
  return !COMMON_GIVEN_NAMES.has(first);
}

/**
 * A digit marks a business when it is in the first word (24 Hour, A1, 3M)
 * or in a middle word that still has words after it (Studio 54 Productions).
 * A digit only in the last word is a suffix or a CRM duplicate (John Smith 2,
 * Robert 2nd).
 */
function digitMarksBusiness(trimmed: string): boolean {
  const words = trimmed.split(/\s+/u).filter((word) => word.length > 0);
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === undefined || !/\d/.test(word)) continue;
    if (i === 0 || i < words.length - 1) return true;
  }
  return false;
}

function tokenIsNonPerson(token: string): boolean {
  const letters = token.replace(/[^\p{L}]/gu, "");
  if (letters.length <= 1) return true;
  const key = letters.toLowerCase();
  return PLACEHOLDER_TOKENS.has(key) || LEADING_NON_PERSON.has(key) || PARTICLES.has(key);
}

/** True when the saved label must not be split into a greeting name. */
export function isNonPersonContactName(raw: string | null | undefined): boolean {
  const trimmed = normalizeName(raw);
  if (!trimmed) return false;
  const compact = trimmed.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (compact.length > 0 && PLACEHOLDER_COMPACT.has(compact)) return true;
  if (/&/.test(trimmed) || digitMarksBusiness(trimmed)) return true;
  if (classifyTokens(trimmed).some((token) => BUSINESS_TOKENS.has(token))) return true;
  if (isAllCapsAcronym(trimmed)) return true;
  const first = firstToken(trimmed);
  if (!first || tokenIsNonPerson(first)) return true;
  return false;
}

function politeCaseToken(token: string): string {
  const letters = token.replace(/[^\p{L}]/gu, "");
  const shout = letters === letters.toUpperCase() && letters.length >= 4;
  const plain = letters === letters.toLowerCase();
  if (!shout && !plain) return token;
  return token.replace(
    /\p{L}+/gu,
    (word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
  );
}

/**
 * First name safe to say, or "" when the label is not a person.
 * Empty means greet with no name, or with "Hi there".
 */
export function greetingFirstName(raw: string | null | undefined): string {
  const trimmed = normalizeName(raw);
  if (!trimmed) return "";
  const compact = trimmed.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (compact.length > 0 && PLACEHOLDER_COMPACT.has(compact)) return "";
  if (isNonPersonContactName(trimmed)) return "";
  return politeCaseToken(firstToken(trimmed));
}

/** Prompt sentence when a saved label must not be used as a first name. */
export function nonPersonGreetingLine(savedName: string): string {
  const name = savedName.trim();
  return (
    `The saved name "${name}" is a business, brand, or other non-person label. ` +
    "Do not pull a first name out of it, and do not greet them as any word from it. " +
    'Greet them without a name, or open with "Hi there".'
  );
}

/**
 * Caller-context line for the voice prompt. A person is addressed by the
 * greeting first name. A business label is named as a label, not a person.
 */
export function callerSavedNameLine(savedName: string): string {
  const name = savedName.trim();
  if (!name) return "";
  const greet = greetingFirstName(name);
  if (greet) return `Caller: ${name}. Address this caller as "${greet}".`;
  return nonPersonGreetingLine(name);
}
