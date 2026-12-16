/**
 * Safety gate and voice draft for public Facebook and Instagram replies.
 *
 * Auto-post is allowed only for a clearly simple positive comment or
 * review. The check is deterministic on purpose: a model must not be the
 * thing that decides a public reply can skip the owner. Anything with a
 * question, a complaint, negative wording, mixed signals, or a pricing,
 * medical, or legal topic stays in the owner queue.
 *
 * The draft reads the business voice (soul.md tone words, emoji intensity,
 * an optional Sign-off line, and an optional Public tagline). It does not
 * copy other knowledge into the public text. A price or a clinical fact
 * in identity.md must not leak onto a Page just because someone commented.
 */

import { normalizeEmojiIntensity, type EmojiIntensity } from "@/lib/emoji-intensity";

const SOCIAL_REPLY_CLASSIFICATIONS = [
  "positive_simple",
  "question",
  "complaint",
  "negative",
  "sensitive",
  "ambiguous",
  "empty"
] as const;

export type SocialReplyClassification = (typeof SOCIAL_REPLY_CLASSIFICATIONS)[number];

export type ClassifiedEngagement = {
  classification: SocialReplyClassification;
  reason: string;
};

export type SocialReplyVoice = {
  businessName: string;
  soulMd: string;
  identityMd: string;
  profileMd: string;
  emojiIntensity: unknown;
};

const PRAISE = new Set([
  "thanks",
  "thank",
  "love",
  "loved",
  "loving",
  "amazing",
  "awesome",
  "great",
  "wonderful",
  "excellent",
  "beautiful",
  "perfect",
  "fantastic",
  "best",
  "recommend",
  "recommended",
  "yay",
  "wow",
  "nice",
  "good",
  "happy",
  "glad",
  "bravo",
  "kudos",
  "delicious",
  "outstanding",
  "superb",
  "lovely",
  "incredible",
  "brilliant",
  "fire",
  "yes",
  "phenomenal",
  "favorite",
  "favourite",
  "gracias",
  "excelente",
  "increible",
  "encanta",
  "hermoso",
  "hermosa",
  "perfecto",
  "perfecta",
  "buenisimo",
  "bueno",
  "buena",
  "genial",
  "bonito",
  "bonita"
]);

const FILLER = new Set([
  "you",
  "your",
  "yours",
  "we",
  "our",
  "us",
  "i",
  "me",
  "my",
  "it",
  "its",
  "this",
  "that",
  "so",
  "much",
  "very",
  "really",
  "the",
  "a",
  "an",
  "was",
  "is",
  "are",
  "to",
  "for",
  "and",
  "of",
  "all",
  "just",
  "too",
  "super",
  "absolutely",
  "definitely",
  "today",
  "guys",
  "team",
  "yall",
  "place",
  "service",
  "food",
  "work",
  "job",
  "staff",
  "experience",
  "visit",
  "everything",
  "these",
  "those",
  "with",
  "from",
  "on",
  "in",
  "at",
  "such",
  "always",
  "ever",
  "again",
  "more",
  "most",
  "truly",
  "highly",
  "totally",
  "completely",
  "friends",
  "family",
  "everyone",
  "everybody",
  "people",
  "time",
  "times"
]);

const COMPLAINT = new Set([
  "refund",
  "complaint",
  "scam",
  "disappointed",
  "unhappy",
  "upset",
  "waste",
  "rude",
  "queja",
  "reembolso",
  "estafa"
]);

const NEGATIVE = new Set([
  "bad",
  "terrible",
  "awful",
  "horrible",
  "worst",
  "hate",
  "hated",
  "disappointing",
  "slow",
  "broken",
  "issue",
  "problem",
  "poor",
  "disgusting",
  "never",
  "dirty",
  "wrong",
  "fail",
  "failed",
  "failure",
  "angry",
  "mad",
  "sucks",
  "suck",
  "gross",
  "nasty",
  "mediocre",
  "worse",
  "malo",
  "mala",
  "pesimo",
  "pésimo"
]);

const PRICING = new Set([
  "price",
  "prices",
  "pricing",
  "cost",
  "costs",
  "quote",
  "quotes",
  "expensive",
  "cheap",
  "cheaper",
  "discount",
  "dollar",
  "dollars",
  "fee",
  "fees",
  "charge",
  "charges",
  "precio",
  "precios",
  "caro",
  "cara",
  "cuesta",
  "cuanto",
  "cuánto",
  "tarifa"
]);

const MEDICAL = new Set([
  "medical",
  "medicine",
  "doctor",
  "doctors",
  "diagnosis",
  "diagnose",
  "prescription",
  "symptom",
  "symptoms",
  "pain",
  "hurt",
  "injured",
  "injury",
  "treatment",
  "treatments",
  "dosage",
  "hipaa",
  "surgery",
  "medication",
  "medico",
  "médica",
  "dolor"
]);

const LEGAL = new Set([
  "legal",
  "lawyer",
  "lawyers",
  "attorney",
  "attorneys",
  "sue",
  "sued",
  "lawsuit",
  "court",
  "liable",
  "liability",
  "guarantee",
  "guaranteed",
  "warranty",
  "warranties",
  "abogado",
  "demanda"
]);

const POSITIVE_EMOJI = [
  "😀",
  "😃",
  "😄",
  "😁",
  "😊",
  "🙂",
  "😉",
  "😍",
  "🥰",
  "😘",
  "🤗",
  "👍",
  "👏",
  "🙌",
  "💯",
  "🔥",
  "❤",
  "❤️",
  "💙",
  "💚",
  "💛",
  "💜",
  "✨",
  "🌟",
  "⭐",
  "🎉",
  "🥳"
];

const NEGATIVE_EMOJI = ["😡", "😠", "😤", "👎", "😢", "😭", "😞", "😒", "💩", "🤮", "🤢", "🤬", "💔"];

const QUESTION_PHRASES = [
  /\bhow (much|many|long|soon|do|does|can|could)\b/,
  /\bwhat (is|are|time|about)\b/,
  /\bwhen (is|are|do|does|can)\b/,
  /\bwhere (is|are|do|can)\b/,
  /\bwhy (is|are|do|did)\b/,
  /\b(can|could|would|will) you\b/,
  /\bdo you\b/,
  /\bdoes (it|this|anyone)\b/,
  /\bis there\b/,
  /\bare there\b/,
  /\bwho is\b/,
  /\bcuanto\b/,
  /\bcuánto\b/
];

const MAX_SIMPLE_CHARS = 160;
const MAX_SIMPLE_WORDS = 22;

const EMOJI_SUFFIX: Record<EmojiIntensity, string> = {
  0: "",
  1: " 🙂",
  2: " 🙂",
  3: " 😊",
  4: " 😊",
  5: " 😊 🙌"
};

function containsEmoji(text: string, set: readonly string[]): boolean {
  return set.some((emoji) => text.includes(emoji));
}

function stripListedEmoji(text: string): string {
  let out = text;
  for (const emoji of [...POSITIVE_EMOJI, ...NEGATIVE_EMOJI]) {
    out = out.split(emoji).join(" ");
  }
  return out;
}

function tokens(lower: string): string[] {
  return lower
    .replace(/['’]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0);
}

function hasWord(words: string[], set: Set<string>): boolean {
  return words.some((word) => set.has(word));
}

function hasQuestion(lower: string): boolean {
  if (lower.includes("?") || lower.includes("¿")) return true; // pragma: allowlist secret
  return QUESTION_PHRASES.some((pattern) => pattern.test(lower));
}

function hasMoneySymbol(text: string): boolean {
  return text.includes("$") || text.includes("€") || text.includes("£");
}

/** 1 through 5, or null when the value is missing or not a star rating. */
export function normalizeReviewRating(rating: unknown): number | null {
  if (typeof rating === "number" && Number.isInteger(rating) && rating >= 1 && rating <= 5) {
    return rating;
  }
  return null;
}

function ratingSignal(
  rating: number | null,
  recommendation: string | null
): "positive" | "negative" | "neutral" | "none" {
  const rec = (recommendation ?? "").trim().toUpperCase();
  const recPos = rec === "POSITIVE";
  const recNeg = rec === "NEGATIVE";
  const starsPos = rating !== null && rating >= 4;
  const starsNeg = rating !== null && rating <= 2;
  const starsMid = rating === 3;
  if ((recPos && starsNeg) || (recNeg && starsPos) || starsMid) return "neutral";
  if (recPos || starsPos) return "positive";
  if (recNeg || starsNeg) return "negative";
  return "none";
}

function textClass(body: string): ClassifiedEngagement {
  const trimmed = body.trim();
  if (!trimmed) return { classification: "empty", reason: "empty" };
  const lower = trimmed.toLowerCase();
  const words = tokens(stripListedEmoji(lower));
  if (hasMoneySymbol(trimmed) || hasWord(words, PRICING)) {
    return { classification: "sensitive", reason: "sensitive_pricing" };
  }
  if (hasWord(words, MEDICAL)) return { classification: "sensitive", reason: "sensitive_medical" };
  if (hasWord(words, LEGAL)) return { classification: "sensitive", reason: "sensitive_legal" };
  if (hasQuestion(lower)) return { classification: "question", reason: "question" };
  if (hasWord(words, COMPLAINT)) return { classification: "complaint", reason: "complaint" };
  const negativeEmoji = containsEmoji(trimmed, NEGATIVE_EMOJI);
  const positiveEmoji = containsEmoji(trimmed, POSITIVE_EMOJI);
  if (negativeEmoji && positiveEmoji && !hasWord(words, NEGATIVE)) {
    return { classification: "ambiguous", reason: "mixed_emoji" };
  }
  if (negativeEmoji || hasWord(words, NEGATIVE)) {
    return { classification: "negative", reason: "negative" };
  }
  if (/\b(not|no|never|dont|don't|cannot|can't|cant|isnt|isn't|wasnt|wasn't|wont|won't)\b/.test(lower)) {
    return { classification: "ambiguous", reason: "negation" };
  }
  if (trimmed.length > MAX_SIMPLE_CHARS || words.length > MAX_SIMPLE_WORDS) {
    return { classification: "ambiguous", reason: "too_long" };
  }
  const praise = words.some((word) => PRAISE.has(word)) || (words.length === 0 && positiveEmoji);
  const onlySimple =
    words.length === 0
      ? positiveEmoji
      : words.every((word) => PRAISE.has(word) || FILLER.has(word));
  if (!praise || !onlySimple) return { classification: "ambiguous", reason: "not_simple_praise" };
  return { classification: "positive_simple", reason: "positive_simple" };
}

/**
 * Classify one comment or review. Comments ignore star ratings. Reviews
 * combine the words with the star or recommendation, and a disagreement
 * (five stars plus a complaint, or praise plus one star) never auto-posts.
 */
export function classifySocialEngagement(input: {
  body: string;
  kind: "comment" | "review";
  rating?: number | null;
  recommendation?: string | null;
}): ClassifiedEngagement {
  const text = textClass(input.body);
  if (input.kind === "comment") return text;
  const signal = ratingSignal(
    normalizeReviewRating(input.rating),
    input.recommendation ?? null
  );
  if (
    text.classification === "sensitive" ||
    text.classification === "question" ||
    text.classification === "complaint"
  ) {
    return text;
  }
  if (
    text.classification === "positive_simple" &&
    (signal === "negative" || signal === "neutral")
  ) {
    return { classification: "ambiguous", reason: "rating_conflict" };
  }
  if (text.classification === "negative") return text;
  if (text.classification === "empty" && signal === "positive") {
    return { classification: "positive_simple", reason: "positive_rating" };
  }
  if (text.classification === "empty" && signal === "negative") {
    return { classification: "negative", reason: "negative_rating" };
  }
  if (text.classification === "empty" && signal === "neutral") {
    return { classification: "ambiguous", reason: "rating_conflict" };
  }
  return text;
}

/** Owner approval unless the switch is on AND the item is simple praise. */
export function socialReplyDisposition(
  classification: SocialReplyClassification,
  autoPositive: boolean
): "auto_post" | "owner_review" {
  if (autoPositive === true && classification === "positive_simple") return "auto_post"; // pragma: allowlist secret
  return "owner_review";
}

export function socialReplyQueueSummary(
  platform: "facebook" | "instagram",
  kind: "comment" | "review"
): string {
  if (platform === "instagram" && kind === "review") {
    return "Instagram review is waiting for your reply";
  }
  if (platform === "instagram") return "Instagram comment is waiting for your reply";
  if (kind === "review") return "Facebook review is waiting for your reply";
  return "Facebook comment is waiting for your reply";
}

export function socialReplyTone(soulMd: string): "warm" | "formal" {
  if (/\b(casual|friendly|warm)\b/i.test(soulMd)) return "warm";
  if (/\b(formal|professional)\b/i.test(soulMd)) return "formal";
  return "warm";
}

const DASH = String.fromCharCode(0x2014);
const EN_DASH = String.fromCharCode(0x2013);

function cleanCopiedLine(line: string): string {
  return line
    .split(DASH)
    .join(",")
    .split(EN_DASH)
    .join(",")
    .replace(/\s+,/g, ",")
    .replace(/\s+/g, " ")
    .trim();
}

function snippetUnsafe(text: string): boolean {
  const lower = text.toLowerCase();
  const words = tokens(stripListedEmoji(lower));
  if (hasMoneySymbol(text) || hasWord(words, PRICING)) return true; // pragma: allowlist secret
  if (hasWord(words, MEDICAL)) return true; // pragma: allowlist secret
  if (hasWord(words, LEGAL)) return true; // pragma: allowlist secret
  if (hasQuestion(lower)) return true; // pragma: allowlist secret
  if (hasWord(words, COMPLAINT) || hasWord(words, NEGATIVE)) return true; // pragma: allowlist secret
  if (containsEmoji(text, NEGATIVE_EMOJI)) return true; // pragma: allowlist secret
  return false;
}

function extractLine(sources: string[], pattern: RegExp): string | null {
  for (const source of sources) {
    const match = source.match(pattern);
    const raw = match?.[1]?.trim() ?? "";
    if (!raw) continue;
    const cleaned = cleanCopiedLine(raw);
    if (!cleaned || cleaned.length > 80 || snippetUnsafe(cleaned)) continue;
    return cleaned;
  }
  return null;
}

function replyName(authorName: string | null): string | null {
  if (!authorName) return null;
  const trimmed = authorName.trim();
  if (!trimmed || trimmed.length > 40) return null;
  if (/[0-9_@]/.test(trimmed)) return null;
  const words = trimmed.split(/\s+/);
  if (words.length > 3) return null;
  if (!/^[\p{L}][\p{L}'.-]*$/u.test(words[0] as string)) return null;
  return trimmed;
}

function speakerName(businessName: string): string {
  const cleaned = cleanCopiedLine(businessName);
  if (!cleaned || cleaned.length > 80 || snippetUnsafe(cleaned)) return "We";
  return cleaned;
}

/**
 * A short public reply in the business voice. Positive drafts may add a
 * Public tagline and a Sign-off when those lines are present and safe.
 * Every other class gets a holding line that does not answer the question
 * or admit a fault beyond a plain apology.
 */
export function draftSocialReply(input: {
  voice: SocialReplyVoice;
  classification: SocialReplyClassification;
  kind: "comment" | "review";
  authorName: string | null;
}): string {
  const tone = socialReplyTone(input.voice.soulMd);
  const name = replyName(input.authorName);
  const named = name ? `, ${name}` : "";
  const speaker = speakerName(input.voice.businessName);
  const verb = speaker === "We" ? "appreciate" : "appreciates";
  const sources = [input.voice.soulMd, input.voice.identityMd, input.voice.profileMd];
  let sentence: string;
  if (input.classification === "positive_simple") {
    const review = input.kind === "review" ? " for the review" : "";
    if (tone === "formal") {
      sentence = `Thank you${review}${named}. ${speaker} ${verb} your kind words.`;
    } else {
      sentence = `Thank you${review}${named}! ${speaker} ${verb} you.`;
    }
    const tagline = extractLine(sources, /^public tagline:\s*(.*)$/im);
    if (tagline) sentence = `${sentence} ${tagline}`;
  } else if (input.classification === "question") {
    sentence = `Thanks for the note${named}. A teammate will follow up with the details.`;
  } else if (input.classification === "complaint" || input.classification === "negative") {
    sentence = `We are sorry this missed the mark${named}. A teammate will follow up.`;
  } else if (input.classification === "sensitive") {
    sentence = `Thanks for reaching out${named}. A teammate will follow up with the right details.`;
  } else {
    sentence = `Thank you for writing${named}.`;
  }
  const signOff = extractLine(sources, /^sign-off:\s*(.*)$/im);
  if (signOff) sentence = `${sentence} ${signOff}`;
  if (input.classification === "positive_simple") {
    sentence += EMOJI_SUFFIX[normalizeEmojiIntensity(input.voice.emojiIntensity)];
  }
  return cleanCopiedLine(sentence);
}

/**
 * An enabled flow posts a public reply on this comment surface when its
 * definition pins that trigger and has a reply_to_comment step that is
 * not private. Saved flows pin the source with a from_matches condition
 * value (instagram_comment or facebook_comment), not a source field.
 * A bare source field still counts. Missing replyMode counts as public,
 * so an old row cannot slip past the check.
 */
export function definitionPostsPublicCommentReply(
  definition: unknown,
  source: "facebook_comment" | "instagram_comment"
): boolean {
  let hasSource = false;
  let hasPublicReply = false;
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const record = node as Record<string, unknown>;
    const pinned =
      record.type === "from_matches" && typeof record.value === "string" ? record.value.trim() : "";
    if (record.source === source || pinned === source) hasSource = true; // pragma: allowlist secret
    if (record.type === "reply_to_comment" && record.replyMode !== "private") {
      hasPublicReply = true; // pragma: allowlist secret
    }
    for (const value of Object.values(record)) walk(value);
  };
  walk(definition);
  return hasSource && hasPublicReply;
}
