import { describe, expect, it } from "vitest";
import {
  classifySocialEngagement,
  definitionPostsPublicCommentReply,
  draftSocialReply,
  normalizeReviewRating,
  socialReplyDisposition,
  socialReplyQueueSummary,
  socialReplyTone,
  type SocialReplyVoice
} from "@/lib/social/engagement-policy";

const VOICE: SocialReplyVoice = {
  businessName: "Oak Dental",
  soulMd: "Be warm with every guest.",
  identityMd: "",
  profileMd: "",
  emojiIntensity: 0
};

function draft(
  classification: Parameters<typeof draftSocialReply>[0]["classification"],
  over: Partial<SocialReplyVoice> = {},
  extra: Partial<Parameters<typeof draftSocialReply>[0]> = {}
) {
  return draftSocialReply({
    voice: { ...VOICE, ...over },
    classification,
    kind: "comment",
    authorName: null,
    ...extra
  });
}

describe("classifySocialEngagement", () => {
  it("treats short praise and positive emoji as simple", () => {
    expect(classifySocialEngagement({ body: "Thank you so much!", kind: "comment" })).toEqual({
      classification: "positive_simple",
      reason: "positive_simple"
    });
    expect(classifySocialEngagement({ body: "😍😍", kind: "comment" }).classification).toBe(
      "positive_simple"
    );
    expect(classifySocialEngagement({ body: "gracias!!", kind: "comment" }).classification).toBe(
      "positive_simple"
    );
  });

  it("keeps questions, complaints, sensitive topics, and mixed signals off auto-post", () => {
    expect(classifySocialEngagement({ body: "Thanks?", kind: "comment" }).classification).toBe("question");
    expect(classifySocialEngagement({ body: "how much is a cleaning", kind: "comment" }).reason).toBe(
      "question"
    );
    expect(classifySocialEngagement({ body: "what is the address", kind: "comment" }).classification).toBe(
      "question"
    );
    expect(classifySocialEngagement({ body: "where is the office", kind: "comment" }).classification).toBe(
      "question"
    );
    expect(classifySocialEngagement({ body: "when is opening", kind: "comment" }).classification).toBe(
      "question"
    );
    expect(classifySocialEngagement({ body: "why is the door locked", kind: "comment" }).classification).toBe(
      "question"
    );
    expect(classifySocialEngagement({ body: "can you call me", kind: "comment" }).classification).toBe(
      "question"
    );
    expect(classifySocialEngagement({ body: "do you take walk-ins", kind: "comment" }).classification).toBe(
      "question"
    );
    expect(classifySocialEngagement({ body: "is there parking", kind: "comment" }).classification).toBe(
      "question"
    );
    expect(classifySocialEngagement({ body: "who is the owner", kind: "comment" }).classification).toBe(
      "question"
    );
    expect(classifySocialEngagement({ body: "¿hola?", kind: "comment" }).classification).toBe("question");
    expect(classifySocialEngagement({ body: "Loved it but I want a refund", kind: "comment" }).classification).toBe(
      "complaint"
    );
    expect(classifySocialEngagement({ body: "this was terrible", kind: "comment" }).classification).toBe(
      "negative"
    );
    expect(classifySocialEngagement({ body: "😡", kind: "comment" }).classification).toBe("negative");
    expect(classifySocialEngagement({ body: "😍😡", kind: "comment" }).reason).toBe("mixed_emoji");
    expect(classifySocialEngagement({ body: "not great", kind: "comment" }).reason).toBe("negation");
    expect(classifySocialEngagement({ body: "love the price", kind: "comment" }).reason).toBe(
      "sensitive_pricing"
    );
    expect(classifySocialEngagement({ body: "costs $20", kind: "comment" }).reason).toBe("sensitive_pricing");
    expect(classifySocialEngagement({ body: "only €10", kind: "comment" }).reason).toBe("sensitive_pricing");
    expect(classifySocialEngagement({ body: "about £5", kind: "comment" }).reason).toBe("sensitive_pricing");
    expect(classifySocialEngagement({ body: "my doctor was nice", kind: "comment" }).reason).toBe(
      "sensitive_medical"
    );
    expect(classifySocialEngagement({ body: "I will sue", kind: "comment" }).reason).toBe("sensitive_legal");
    expect(classifySocialEngagement({ body: "ok", kind: "comment" }).reason).toBe("not_simple_praise");
    expect(classifySocialEngagement({ body: "!!!", kind: "comment" }).reason).toBe("not_simple_praise");
    expect(classifySocialEngagement({ body: "", kind: "comment" }).classification).toBe("empty");
    expect(classifySocialEngagement({ body: "   ", kind: "comment" }).classification).toBe("empty");
    expect(
      classifySocialEngagement({ body: `great ${"x".repeat(180)}`, kind: "comment" }).reason
    ).toBe("too_long");
    expect(
      classifySocialEngagement({ body: Array.from({ length: 23 }, () => "great").join(" "), kind: "comment" })
        .reason
    ).toBe("too_long");
  });

  it("ignores star ratings on comments and combines them on reviews", () => {
    expect(
      classifySocialEngagement({
        body: "Thank you!",
        kind: "comment",
        rating: 1,
        recommendation: "NEGATIVE"
      }).classification
    ).toBe("positive_simple");
    expect(
      classifySocialEngagement({
        body: "",
        kind: "review",
        rating: 5,
        recommendation: "POSITIVE"
      })
    ).toEqual({ classification: "positive_simple", reason: "positive_rating" });
    expect(
      classifySocialEngagement({ body: "", kind: "review", rating: 1, recommendation: "NEGATIVE" }).reason
    ).toBe("negative_rating");
    expect(
      classifySocialEngagement({ body: "", kind: "review", rating: 3 }).reason
    ).toBe("rating_conflict");
    expect(
      classifySocialEngagement({
        body: "Thank you!",
        kind: "review",
        rating: 1,
        recommendation: "POSITIVE"
      }).reason
    ).toBe("rating_conflict");
    expect(
      classifySocialEngagement({
        body: "Thank you!",
        kind: "review",
        rating: 5,
        recommendation: "NEGATIVE"
      }).reason
    ).toBe("rating_conflict");
    expect(
      classifySocialEngagement({ body: "terrible", kind: "review", rating: 5 }).classification
    ).toBe("negative");
    expect(
      classifySocialEngagement({ body: "how much?", kind: "review", rating: 5 }).classification
    ).toBe("question");
    expect(
      classifySocialEngagement({ body: "I want a refund", kind: "review", rating: 5 }).classification
    ).toBe("complaint");
    expect(
      classifySocialEngagement({ body: "what is the price", kind: "review", rating: 5 }).classification
    ).toBe("sensitive");
    expect(
      classifySocialEngagement({ body: "Thank you!", kind: "review", recommendation: "positive" })
        .classification
    ).toBe("positive_simple");
    expect(classifySocialEngagement({ body: "hello", kind: "review", rating: 5 }).reason).toBe(
      "not_simple_praise"
    );
    expect(classifySocialEngagement({ body: "", kind: "review" }).classification).toBe("empty");
    expect(normalizeReviewRating(4)).toBe(4);
    expect(normalizeReviewRating(4.5)).toBeNull();
    expect(normalizeReviewRating(0)).toBeNull();
    expect(normalizeReviewRating("5")).toBeNull();
  });
});

describe("socialReplyDisposition", () => {
  it("auto-posts only simple praise when the owner switch is on", () => {
    expect(socialReplyDisposition("positive_simple", true)).toBe("auto_post"); // pragma: allowlist secret
    expect(socialReplyDisposition("positive_simple", false)).toBe("owner_review");
    expect(socialReplyDisposition("question", true)).toBe("owner_review"); // pragma: allowlist secret
    expect(socialReplyDisposition("negative", false)).toBe("owner_review");
  });
});

describe("socialReplyQueueSummary", () => {
  it("names the surface that is waiting", () => {
    expect(socialReplyQueueSummary("instagram", "comment")).toMatch(/Instagram comment/);
    expect(socialReplyQueueSummary("instagram", "review")).toMatch(/Instagram review/);
    expect(socialReplyQueueSummary("facebook", "review")).toMatch(/Facebook review/);
    expect(socialReplyQueueSummary("facebook", "comment")).toMatch(/Facebook comment/);
  });
});

describe("draftSocialReply", () => {
  it("follows warm, formal, and default tone", () => {
    expect(socialReplyTone("Be warm.")).toBe("warm");
    expect(socialReplyTone("Stay professional, but warm.")).toBe("warm");
    expect(socialReplyTone("Stay professional.")).toBe("formal");
    expect(socialReplyTone("")).toBe("warm");
    expect(draft("positive_simple")).toContain("Oak Dental appreciates you.");
    expect(draft("positive_simple", { soulMd: "Stay professional." })).toContain("kind words");
    expect(draft("positive_simple", { businessName: "" })).toContain("We appreciate you.");
    expect(draft("positive_simple", { businessName: "Oak $ Dental" })).toContain("We appreciate");
    expect(draft("positive_simple", { businessName: "A".repeat(81) })).toContain("We appreciate");
  });

  it("uses a safe name, tagline, and sign-off, and drops unsafe ones", () => {
    const dash = String.fromCharCode(0x2014);
    expect(draft("positive_simple", {}, { authorName: "Jane Smith" })).toContain("Thank you, Jane Smith!");
    expect(draft("positive_simple", {}, { authorName: "jane_doe" })).not.toContain("jane_doe");
    expect(draft("positive_simple", {}, { authorName: "   " })).not.toContain(",");
    expect(draft("positive_simple", {}, { authorName: "A".repeat(41) })).not.toContain("AAAA");
    expect(draft("positive_simple", {}, { authorName: "One Two Three Four" })).not.toContain("Four");
    expect(draft("positive_simple", {}, { authorName: "9lives" })).not.toContain("9lives");
    expect(draft("positive_simple", {}, { authorName: "-Ann" })).not.toContain("-Ann");
    expect(draft("positive_simple", {}, { authorName: null })).toBe(
      "Thank you! Oak Dental appreciates you."
    );
    const withLines = draft("positive_simple", {
      soulMd: `Be warm.\nSign-off: The Oak team ${dash} hello\nPublic tagline: Best smiles in town`,
      emojiIntensity: 2
    });
    expect(withLines).toContain("Best smiles in town");
    expect(withLines).toContain("The Oak team, hello");
    expect(withLines.endsWith("🙂")).toBe(true); // pragma: allowlist secret
    expect(
      draft("positive_simple", {
        soulMd: "Be warm.\nPublic tagline: Ask about our $ specials\nSign-off:",
        identityMd: "Public tagline: Family dentistry",
        emojiIntensity: 5
      })
    ).toContain("Family dentistry");
    expect(
      draft("positive_simple", {
        soulMd: "Be warm.",
        identityMd: "Public tagline: " + "word ".repeat(30),
        profileMd: "Public tagline: Open late"
      })
    ).toContain("Open late");
    expect(draft("question", { soulMd: "Public tagline: Best smiles in town" })).not.toContain(
      "Best smiles"
    );
    expect(draft("question", {}, { authorName: "Jane" })).toContain("Thanks for the note, Jane.");
    expect(draft("complaint")).toContain("sorry this missed the mark");
    expect(draft("negative")).toContain("sorry this missed the mark");
    expect(draft("sensitive")).toContain("right details");
    expect(draft("empty")).toBe("Thank you for writing.");
    expect(draft("ambiguous")).toBe("Thank you for writing.");
    expect(
      draft("positive_simple", { emojiIntensity: 0, soulMd: "Be warm." }, { kind: "review" })
    ).toContain("Thank you for the review!");
    expect(draft("positive_simple", { soulMd: "Stay professional.", emojiIntensity: 3 }, { kind: "review" })).toContain(
      "for the review"
    );
    expect(draft("positive_simple", { emojiIntensity: 1 }).endsWith("🙂")).toBe(true); // pragma: allowlist secret
    expect(draft("positive_simple", { emojiIntensity: 4 })).toContain("😊");
    expect(draft("positive_simple", { emojiIntensity: "nope" }).endsWith("🙂")).toBe(true); // pragma: allowlist secret
    expect(draft("complaint", { emojiIntensity: 5 })).not.toContain("😊");
    const unsafe = [
      "Public tagline: see the doctor",
      "Public tagline: call our lawyer",
      "Public tagline: can you visit?",
      "Public tagline: we want a refund",
      "Public tagline: this was terrible",
      "Public tagline: 😡",
      "Public tagline: ask about precio"
    ];
    for (const line of unsafe) {
      const text = draft("positive_simple", {
        soulMd: "Be warm.\n" + line,
        identityMd: "Public tagline: Family dentistry"
      });
      expect(text).toContain("Family dentistry");
      expect(text).not.toContain(line.replace("Public tagline: ", ""));
    }
    expect(
      draft("positive_simple", { soulMd: "Be warm.\nSign-off: Oak " + String.fromCharCode(0x2013) + " team" })
    ).toContain("Oak, team");
  });
});

describe("definitionPostsPublicCommentReply", () => {
  it("matches only a public reply step on the same comment source", () => {
    const flow = {
      trigger: { source: "instagram_comment" },
      steps: [
        { type: "reply_to_comment", replyMode: "public", body: "Thanks" },
        { type: "send_sms", body: "no" }
      ]
    };
    expect(definitionPostsPublicCommentReply(flow, "instagram_comment")).toBe(true); // pragma: allowlist secret
    expect(definitionPostsPublicCommentReply(flow, "facebook_comment")).toBe(false);
    expect(
      definitionPostsPublicCommentReply(
        { trigger: { source: "instagram_comment" }, steps: [{ type: "reply_to_comment", replyMode: "private" }] },
        "instagram_comment"
      )
    ).toBe(false);
    expect(definitionPostsPublicCommentReply(null, "instagram_comment")).toBe(false);
    expect(
      definitionPostsPublicCommentReply(
        {
          trigger: {
            channel: "webhook",
            conditions: [{ type: "from_matches", value: " instagram_comment " }]
          },
          steps: [{ type: "reply_to_comment", replyMode: "public", body: "Thanks" }]
        },
        "instagram_comment"
      )
    ).toBe(true); // pragma: allowlist secret
    expect(
      definitionPostsPublicCommentReply(
        {
          triggers: [{ conditions: [{ type: "from_matches", value: "facebook_comment" }] }],
          steps: [{ type: "reply_to_comment", replyMode: "public" }]
        },
        "instagram_comment"
      )
    ).toBe(false);
    expect(
      definitionPostsPublicCommentReply(
        {
          trigger: { conditions: [{ type: "from_matches", value: 12 }, { type: "keyword", value: "instagram_comment" }] },
          steps: [{ type: "reply_to_comment" }]
        },
        "instagram_comment"
      )
    ).toBe(false);
    expect(
      definitionPostsPublicCommentReply(
        { trigger: { source: "facebook_comment" }, steps: [{ type: "reply_to_comment" }] },
        "facebook_comment"
      )
    ).toBe(true); // pragma: allowlist secret
  });
});
