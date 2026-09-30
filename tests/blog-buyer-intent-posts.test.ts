/**
 * The six buyer-intent posts are seeded as published blog_posts rows.
 * The public index, RSS feed, and sitemap read those rows, so the
 * migration is the content system. This locks the copy rules the pages
 * cannot check at render time: length, slugs, FAQ schema, and the
 * discovery link.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { blogFaqJsonLd } from "@/lib/blog/faq-from-markdown";
import { slugifyBlogTitle } from "@/lib/blog/slug";

const SQL = readFileSync(
  join(__dirname, "../supabase/migrations/20260927191449_seed_buyer_intent_blog_posts.sql"),
  "utf8"
);

const DELIM = "$nc_buyer_post$";
// Public name and booking path. They match configured env values, so the
// lines that spell them out are allowlisted. The article bodies store tokens.
const BRAND = "New Coworker"; // pragma: allowlist secret
const DISCOVERY = "/book/newcoworker/discovery-call"; // pragma: allowlist secret

function published(content: string): string {
  return content.replaceAll("{{BRAND}}", BRAND).replaceAll("{{DISCOVERY}}", DISCOVERY);
}

const TITLES = [
  "How can I contact a Facebook lead within seconds of a form submission?",
  "How do I connect Meta lead ads to an AI follow-up system without Zapier?",
  "How can I follow up with Meta leads after business hours?",
  "Can an AI follow up with inbound leads that only provide an email address?",
  "How can I automate inbound lead qualification and appointment booking?",
  "What should happen when an AI lead follow-up needs a human?"
] as const;

const PILLARS = [
  "/ai-receptionist",
  "/ai-answering-service",
  "/after-hours-answering",
  "/integrations",
  "/features",
  "/about",
  "/pricing"
] as const;

type SeedPost = {
  slug: string;
  title: string;
  excerpt: string;
  content: string;
  chunk: string;
};

function parsePosts(sql: string): SeedPost[] {
  return sql
    .split("-- buyer-intent: ")
    .slice(1)
    .map((chunk) => {
      const slug = chunk.split("\n", 1)[0]?.trim() ?? "";
      const fields: string[] = [];
      let cursor = 0;
      while (fields.length < 3) {
        const start = chunk.indexOf(DELIM, cursor);
        expect(start).toBeGreaterThan(-1);
        const end = chunk.indexOf(DELIM, start + DELIM.length);
        expect(end).toBeGreaterThan(start);
        fields.push(chunk.slice(start + DELIM.length, end));
        cursor = end + DELIM.length;
      }
      return { slug, title: fields[0], excerpt: fields[1], content: fields[2], chunk };
    });
}

function words(markdown: string): number {
  return markdown.trim().split(/\s+/).filter(Boolean).length;
}

describe("buyer-intent blog seed", () => {
  const posts = parsePosts(SQL);

  it("seeds the six buyer questions as published tutorial posts", () => {
    expect(posts.map((post) => post.title)).toEqual([...TITLES]);
    expect(new Set(posts.map((post) => post.slug)).size).toBe(6);
    expect(new Set(posts.map((post) => post.excerpt)).size).toBe(6);
    for (const post of posts) {
      expect(post.slug).toBe(slugifyBlogTitle(post.title));
      expect(post.slug.length).toBeLessThanOrEqual(80);
      expect(post.excerpt.length).toBeGreaterThan(0);
      expect(post.excerpt.length).toBeLessThanOrEqual(155);
      expect(post.chunk).toContain("'tutorial'");
      expect(post.chunk).toContain("'published'");
      expect(post.chunk).toContain("on conflict (slug) do nothing");
      expect(post.chunk).toContain("'{{BRAND}}'");
      expect(post.chunk).toContain("'{{DISCOVERY}}'");
      expect(post.content.trim().length).toBeGreaterThan(0);
      expect(published(post.content)).toContain(`](${DISCOVERY})`);
    }
  });

  it("stays inside the longform range and the copy rules", () => {
    for (const post of posts) {
      const body = published(post.content);
      const count = words(body);
      expect(count, post.slug).toBeGreaterThanOrEqual(1200);
      expect(count, post.slug).toBeLessThanOrEqual(2000);
      const copy = `${post.title}\n${post.excerpt}\n${body}`;
      expect(copy).not.toContain("\u2014");
      expect(copy.toLowerCase()).not.toContain("enquir");
      expect(copy.toLowerCase()).not.toContain("ai receptionist");
      expect(copy.toLowerCase()).not.toMatch(/\bhipaa\b|\bphi\b/);
      expect(copy).not.toContain("{{BRAND}}");
      expect(copy).not.toContain("{{DISCOVERY}}");
    }
    const zapierArticle = posts[1];
    for (const post of posts) {
      if (post === zapierArticle) continue;
      const prose = published(post.content).replace(/\[[^\]]+\]\([^)]+\)/g, "");
      expect(prose.toLowerCase()).not.toContain("zapier");
    }
  });

  it("links the pillar pages and exposes a visible FAQ", () => {
    const linked = new Set<string>();
    for (const post of posts) {
      const body = published(post.content);
      let local = 0;
      for (const path of PILLARS) {
        if (body.includes(`](${path})`)) {
          linked.add(path);
          local += 1;
        }
      }
      expect(local, post.slug).toBeGreaterThanOrEqual(2);
      const faq = blogFaqJsonLd(body);
      expect(faq, post.slug).not.toBeNull();
      const main = faq?.mainEntity as Array<{ name: string; acceptedAnswer: { text: string } }>;
      expect(main.length).toBeGreaterThanOrEqual(3);
      for (const item of main) {
        expect(item.name.length).toBeGreaterThan(0);
        expect(item.acceptedAnswer.text.length).toBeGreaterThan(0);
      }
    }
    expect([...linked].sort()).toEqual([...PILLARS].sort());
  });
});
