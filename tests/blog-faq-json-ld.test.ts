/**
 * Blog FAQ JSON-LD (src/lib/blog/faq-from-markdown.ts): a visible
 * "Frequently asked questions" block becomes FAQPage schema, and a post
 * without that block does not advertise an empty FAQ.
 */
import { describe, expect, it } from "vitest";
import { blogFaqJsonLd } from "@/lib/blog/faq-from-markdown";

function questions(markdown: string): string[] {
  const data = blogFaqJsonLd(markdown);
  expect(data).not.toBeNull();
  const main = data?.mainEntity as Array<{ name: string; acceptedAnswer: { text: string } }>;
  return main.map((item) => item.name);
}

describe("blogFaqJsonLd", () => {
  it("returns null when the post has no FAQ heading", () => {
    expect(blogFaqJsonLd("")).toBeNull();
    expect(blogFaqJsonLd("## Setup\n\n### Not a question\n\nJust a section.")).toBeNull();
    expect(blogFaqJsonLd("A line before any heading.")).toBeNull();
  });

  it("builds FAQPage items from h3 questions under the FAQ heading", () => {
    const markdown = [
      "Intro paragraph.",
      "",
      "## Frequently asked questions",
      "",
      "A line before the first question stays out of the schema.",
      "",
      "### How fast is the first text?",
      "It starts when Meta delivers the lead.",
      "",
      "The second sentence stays in the same answer.",
      "",
      "### What if there is no phone number?",
      "Email them instead.",
      "",
      "## What to do next",
      "",
      "### This h3 is outside the FAQ",
      "Do not include it."
    ].join("\n");

    const data = blogFaqJsonLd(markdown);
    expect(data).toMatchObject({
      "@context": "https://schema.org",
      "@type": "FAQPage"
    });
    const main = data?.mainEntity as Array<{
      "@type": string;
      name: string;
      acceptedAnswer: { "@type": string; text: string };
    }>;
    expect(main).toEqual([
      {
        "@type": "Question",
        name: "How fast is the first text?",
        acceptedAnswer: {
          "@type": "Answer",
          text: "It starts when Meta delivers the lead. The second sentence stays in the same answer."
        }
      },
      {
        "@type": "Question",
        name: "What if there is no phone number?",
        acceptedAnswer: { "@type": "Answer", text: "Email them instead." }
      }
    ]);
    expect(questions(markdown)).not.toContain("This h3 is outside the FAQ");
  });

  it("accepts a case-different heading and CRLF lines, and skips an empty answer", () => {
    const markdown = [
      "## frequently asked questions",
      "### Empty one",
      "",
      "### Real one",
      "A real answer."
    ].join("\r\n");
    const data = blogFaqJsonLd(markdown);
    const main = data?.mainEntity as Array<{ name: string }>;
    expect(main.map((item) => item.name)).toEqual(["Real one"]);
  });

  it("closes the FAQ at the end of the post", () => {
    const markdown = "## Frequently asked questions\n### Last one\nLast answer.";
    const data = blogFaqJsonLd(markdown);
    const main = data?.mainEntity as Array<{ acceptedAnswer: { text: string } }>;
    expect(main).toHaveLength(1);
    expect(main[0].acceptedAnswer.text).toBe("Last answer.");
  });
});
