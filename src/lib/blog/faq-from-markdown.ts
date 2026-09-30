/**
 * FAQPage JSON-LD for a blog post, taken from the same markdown the page
 * renders. Schema.org expects the questions in the script to be questions
 * a visitor can read, so this only reads the "Frequently asked questions"
 * section (h2, then h3 questions) and stops at the next h2.
 *
 * Answers are plain paragraphs. A question with no answer text is dropped
 * so the script never advertises an empty answer.
 */

import { faqPageJsonLd, type FaqJsonLdItem } from "@/lib/marketing/faq-json-ld";

const FAQ_H2 = /^##(?!#)\s+frequently asked questions\s*$/i;
const H2 = /^##(?!#)\s+\S/;
const H3 = /^###(?!#)\s+(.+?)\s*$/;

function plainFaqAnswer(parts: string[]): string {
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function faqItemsFromMarkdown(markdown: string): FaqJsonLdItem[] {
  const lines = markdown.replaceAll("\r\n", "\n").split("\n");
  const items: FaqJsonLdItem[] = [];
  let inFaq = false;
  let question: string | null = null;
  const parts: string[] = [];

  const flush = () => {
    if (question === null) return;
    const plainAnswer = plainFaqAnswer(parts);
    parts.length = 0;
    if (plainAnswer.length > 0) {
      items.push({ question, plainAnswer });
    }
    question = null;
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (H2.test(line)) {
      flush();
      inFaq = FAQ_H2.test(line);
      continue;
    }
    if (!inFaq) continue;
    const h3 = H3.exec(line);
    if (h3) {
      flush();
      question = h3[1].trim();
      continue;
    }
    if (question === null || line.length === 0) continue;
    parts.push(line);
  }
  flush();
  return items;
}

/** FAQPage JSON-LD, or null when the post has no visible FAQ block. */
export function blogFaqJsonLd(markdown: string) {
  const items = faqItemsFromMarkdown(markdown);
  if (items.length === 0) return null;
  return faqPageJsonLd(items);
}
