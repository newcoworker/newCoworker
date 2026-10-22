import { describe, expect, it, vi } from "vitest";
import {
  EMPTY_EXTRACT_RETRY_HINT,
  geminiAnswerText,
  recoverEmptyExtraction,
  resolveNotificationMessage
} from "../supabase/functions/_shared/ai_flows/extract_recovery";

/**
 * Empty-extract recovery for the 2026-10-22 KYP Ads run: a complete lead
 * arrived, the model answer parsed to all-empty fields, and the flow kept
 * going. These tests pin the retry, the deterministic raw-lead map, and the
 * owner-alert replacement.
 */

const FIELDS = [
  { name: "lead_name" },
  { name: "lead_phone" },
  { name: "lead_email" },
  { name: "lead_notes" },
  { name: "lead_industry" },
  { name: "lead_form_name" },
  { name: "commit_50" },
  { name: "bad_fit" },
  { name: "followup" }
];

const LEAD_WINDOW = [
  "full_name: Ada Lovelace",
  "email: ada@example.com",
  "phone: +14155550100",
  "company: Analytical Engines",
  "industry: landscaping",
  "monthly_ad_spend: 1500",
  "form_name: Scale Plan"
].join("\n");

function blank(): Record<string, string> {
  return Object.fromEntries(FIELDS.map((f) => [f.name, ""]));
}

function leadTrigger(windowText = LEAD_WINDOW): Record<string, unknown> {
  return { channel: "sms", from: "+14155550999", windowText };
}

describe("EMPTY_EXTRACT_RETRY_HINT", () => {
  it("tells the model to fill fields the content actually states", () => {
    expect(EMPTY_EXTRACT_RETRY_HINT).toBe(
      "The previous answer had no usable field values. Read the content again and return the JSON object with the values that are actually present. Do not leave a field empty when the content states it."
    );
    expect(EMPTY_EXTRACT_RETRY_HINT.includes("\u2014")).toBe(false);
  });
});

describe("recoverEmptyExtraction", () => {
  it("retries once when the model returned nothing and the trigger has the lead, then maps the raw fields", async () => {
    const retry = vi.fn(async () => blank());
    const result = await recoverEmptyExtraction(
      FIELDS,
      blank(),
      { modelRan: true, trigger: leadTrigger(), sourceText: LEAD_WINDOW },
      retry
    );
    expect(retry).toHaveBeenCalledTimes(1);
    expect(result.values.lead_name).toBe("Ada Lovelace");
    expect(result.values.lead_phone).toBe("+14155550100");
    expect(result.values.lead_email).toBe("ada@example.com");
    expect(result.values.lead_industry).toBe("landscaping");
    expect(result.values.lead_form_name).toBe("Scale Plan");
    expect(result.values.lead_notes).toContain("Analytical Engines");
    expect(result.values.lead_notes).toContain("1500");
    expect(result.values.commit_50).toBe("");
    expect(result.values.bad_fit).toBe("");
    expect(result.values.followup).toBe("");
    expect(result.filled).toEqual([
      "lead_name",
      "lead_phone",
      "lead_email",
      "lead_notes",
      "lead_industry",
      "lead_form_name"
    ]);
  });

  it("maps the raw lead when the retry throws", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const retry = vi.fn(async () => {
        throw new Error("gemini 503");
      });
      const result = await recoverEmptyExtraction(
        FIELDS,
        blank(),
        { modelRan: true, trigger: leadTrigger(), sourceText: LEAD_WINDOW },
        retry
      );
      expect(retry).toHaveBeenCalledTimes(1);
      expect(logged).toHaveBeenCalledWith(
        "empty-extract retry failed; using raw lead fallback",
        expect.objectContaining({ message: "gemini 503" })
      );
      expect(result.values.lead_name).toBe("Ada Lovelace");
      expect(result.values.lead_email).toBe("ada@example.com");
      expect(result.filled).toContain("lead_name");
    } finally {
      logged.mockRestore();
    }
  });

  it("keeps a successful retry and does not overwrite it with the raw map", async () => {
    const recovered = blank();
    recovered.lead_name = "Grace Hopper";
    recovered.lead_phone = "+14155550123";
    const retry = vi.fn(async () => recovered);
    const result = await recoverEmptyExtraction(
      FIELDS,
      blank(),
      { modelRan: true, trigger: leadTrigger(), sourceText: LEAD_WINDOW },
      retry
    );
    expect(retry).toHaveBeenCalledTimes(1);
    expect(result.values.lead_name).toBe("Grace Hopper");
    expect(result.values.lead_email).toBe("");
    expect(result.filled).toEqual([]);
  });

  it("does not retry or map when the first answer already has a real value", async () => {
    const first = blank();
    first.commit_50 = "no";
    const retry = vi.fn(async () => blank());
    const result = await recoverEmptyExtraction(
      FIELDS,
      first,
      { modelRan: true, trigger: leadTrigger(), sourceText: LEAD_WINDOW },
      retry
    );
    expect(retry).not.toHaveBeenCalled();
    expect(result.values.commit_50).toBe("no");
    expect(result.values.lead_name).toBe("");
    expect(result.filled).toEqual([]);
  });

  it("treats yes and go as real answers, not missing", async () => {
    const first = blank();
    first.followup = "go";
    first.bad_fit = "yes";
    const retry = vi.fn(async () => blank());
    const result = await recoverEmptyExtraction(
      [{ name: "followup" }, { name: "bad_fit" }],
      first,
      { modelRan: true, trigger: leadTrigger(), sourceText: LEAD_WINDOW },
      retry
    );
    expect(retry).not.toHaveBeenCalled();
    expect(result.filled).toEqual([]);
  });

  it("treats sentinel and placeholder answers as missing", async () => {
    const retry = vi.fn(async () => ({
      lead_name: "customer",
      lead_phone: "none",
      lead_email: "N/A",
      lead_notes: "unknown",
      lead_industry: "null",
      lead_form_name: "na"
    }));
    const result = await recoverEmptyExtraction(
      FIELDS.slice(0, 6),
      {
        lead_name: "there",
        lead_phone: "none",
        lead_email: "n/a",
        lead_notes: "null",
        lead_industry: "unknown",
        lead_form_name: "na"
      },
      { modelRan: true, trigger: leadTrigger(), sourceText: LEAD_WINDOW },
      retry
    );
    expect(retry).toHaveBeenCalledTimes(1);
    expect(result.values.lead_name).toBe("Ada Lovelace");
    expect(result.values.lead_email).toBe("ada@example.com");
  });

  it("maps the raw lead even when no model ran, and does not call the model", async () => {
    const retry = vi.fn(async () => blank());
    const result = await recoverEmptyExtraction(
      FIELDS,
      {},
      { modelRan: false, trigger: leadTrigger(), sourceText: LEAD_WINDOW },
      retry
    );
    expect(retry).not.toHaveBeenCalled();
    expect(result.values.lead_name).toBe("Ada Lovelace");
    expect(result.values.lead_phone).toBe("+14155550100");
  });

  it("does not retry or map when the source text is blank, even if the trigger window has the lead", async () => {
    const retry = vi.fn(async () => blank());
    const result = await recoverEmptyExtraction(
      FIELDS,
      blank(),
      { modelRan: true, trigger: leadTrigger(), sourceText: "   " },
      retry
    );
    expect(retry).not.toHaveBeenCalled();
    expect(result.filled).toEqual([]);
    expect(result.values.lead_email).toBe("");
  });

  it("does nothing when the trigger has no lead data", async () => {
    const retry = vi.fn(async () => blank());
    const prose = "hello from a short note";
    const result = await recoverEmptyExtraction(
      FIELDS,
      blank(),
      { modelRan: true, trigger: { windowText: prose, channel: "sms" }, sourceText: prose },
      retry
    );
    expect(retry).not.toHaveBeenCalled();
    expect(result.filled).toEqual([]);
    expect(result.values.lead_name).toBe("");
  });

  it("does not retry a long unlabeled window", async () => {
    const retry = vi.fn(async () => blank());
    const prose = "a".repeat(40);
    const result = await recoverEmptyExtraction(
      [{ name: "lead_name" }],
      { lead_name: "" },
      { modelRan: true, trigger: { windowText: prose, scheduled_for: "Tuesday" }, sourceText: prose },
      retry
    );
    expect(retry).not.toHaveBeenCalled();
    expect(result.filled).toEqual([]);
    expect(result.values.lead_name).toBe("");
  });

  it("does not treat a bookkeeping label or a 39-character unlabeled window as lead data", async () => {
    const retry = vi.fn(async () => blank());
    const prose = "b".repeat(39);
    const result = await recoverEmptyExtraction(
      [{ name: "lead_name" }],
      { lead_name: "" },
      { modelRan: true, trigger: { windowText: prose }, sourceText: prose },
      retry
    );
    expect(retry).not.toHaveBeenCalled();
    expect(result.filled).toEqual([]);

    const fromOnly = await recoverEmptyExtraction(
      [{ name: "lead_name" }],
      { lead_name: "" },
      { modelRan: false, trigger: { windowText: "From: Ada" }, sourceText: "" },
      async () => ({ lead_name: "" })
    );
    expect(fromOnly.filled).toEqual([]);
    expect(fromOnly.values.lead_name).toBe("");
  });

  it("maps a labeled phone or email in the text being read, and ignores a bare number or address", async () => {
    const phone = await recoverEmptyExtraction(
      [{ name: "lead_phone" }],
      { lead_phone: "" },
      { modelRan: false, trigger: {}, sourceText: "phone: 4155550100" },
      async () => ({ lead_phone: "" })
    );
    expect(phone.values.lead_phone).toBe("4155550100");

    const email = await recoverEmptyExtraction(
      [{ name: "lead_email" }],
      { lead_email: "" },
      { modelRan: false, trigger: {}, sourceText: "email: ada@example.com" },
      async () => ({ lead_email: "" })
    );
    expect(email.values.lead_email).toBe("ada@example.com");

    const retry = vi.fn(async () => ({ lead_phone: "", lead_email: "" }));
    const prosePhone = await recoverEmptyExtraction(
      [{ name: "lead_phone" }],
      { lead_phone: "" },
      {
        modelRan: true,
        trigger: { scheduled_for: "Tuesday", windowText: "Call 4155550100" },
        sourceText: "Call 4155550100"
      },
      retry
    );
    const proseEmail = await recoverEmptyExtraction(
      [{ name: "lead_email" }],
      { lead_email: "" },
      {
        modelRan: true,
        trigger: { windowText: "see ada@example.com" },
        sourceText: "see ada@example.com"
      },
      retry
    );
    expect(retry).not.toHaveBeenCalled();
    expect(prosePhone.filled).toEqual([]);
    expect(proseEmail.filled).toEqual([]);
  });

  it("maps the source text even when the trigger is null or undefined", async () => {
    const retry = vi.fn(async () => blank());
    for (const trigger of [null, undefined]) {
      const result = await recoverEmptyExtraction(
        FIELDS,
        blank(),
        { modelRan: true, trigger, sourceText: LEAD_WINDOW },
        retry
      );
      expect(result.values.lead_name).toBe("Ada Lovelace");
      expect(result.values.lead_email).toBe("ada@example.com");
    }
    expect(retry).toHaveBeenCalledTimes(2);
  });

  it("does not recover when the step declared no fields", async () => {
    const retry = vi.fn(async () => ({}));
    const result = await recoverEmptyExtraction(
      [],
      {},
      { modelRan: true, trigger: leadTrigger(), sourceText: LEAD_WINDOW },
      retry
    );
    expect(retry).not.toHaveBeenCalled();
    expect(result).toEqual({ values: {}, filled: [] });
  });

  it("lets a trigger scalar win over the same labeled line", async () => {
    const result = await recoverEmptyExtraction(
      [{ name: "lead_name" }],
      { lead_name: "" },
      {
        modelRan: false,
        trigger: { full_name: "Grace Hopper", windowText: "full_name: Ada Lovelace" },
        sourceText: "full_name: Alan Turing"
      },
      async () => ({ lead_name: "" })
    );
    expect(result.values.lead_name).toBe("Grace Hopper");
  });

  it("reads source text lines when the trigger has none", async () => {
    const result = await recoverEmptyExtraction(
      [{ name: "lead_email" }],
      { lead_email: "" },
      {
        modelRan: false,
        trigger: { company: "Analytical Engines" },
        sourceText: "email: ADA@Example.com"
      },
      async () => ({ lead_email: "" })
    );
    expect(result.values.lead_email).toBe("ada@example.com");
  });

  it("joins first and last when no full name is present, and either half is enough", async () => {
    const both = await recoverEmptyExtraction(
      [{ name: "lead_name" }],
      { lead_name: "" },
      {
        modelRan: false,
        trigger: {},
        sourceText: "first_name: Ada\r\nlast_name: Lovelace"
      },
      async () => ({ lead_name: "" })
    );
    expect(both.values.lead_name).toBe("Ada Lovelace");

    const firstOnly = await recoverEmptyExtraction(
      [{ name: "lead_name" }],
      { lead_name: "" },
      { modelRan: false, trigger: {}, sourceText: "first_name: Ada" },
      async () => ({ lead_name: "" })
    );
    expect(firstOnly.values.lead_name).toBe("Ada");

    const lastOnly = await recoverEmptyExtraction(
      [{ name: "lead_name" }],
      { lead_name: "" },
      { modelRan: false, trigger: {}, sourceText: "last_name: Lovelace" },
      async () => ({ lead_name: "" })
    );
    expect(lastOnly.values.lead_name).toBe("Lovelace");

    const scalarOnly = await recoverEmptyExtraction(
      [{ name: "lead_name" }],
      { lead_name: "" },
      {
        modelRan: false,
        trigger: { first_name: "Ada", scheduled_for: "Tuesday", contact_name: "Jane" },
        sourceText: "the calendar page was blank"
      },
      async () => ({ lead_name: "" })
    );
    expect(scalarOnly.filled).toEqual([]);
    expect(scalarOnly.values.lead_name).toBe("");
  });

  it("skips a placeholder full name and uses the real first name", async () => {
    const result = await recoverEmptyExtraction(
      [{ name: "lead_name" }],
      { lead_name: "" },
      {
        modelRan: false,
        trigger: { full_name: "there", first_name: "Ada" },
        sourceText: "email: ada@example.com"
      },
      async () => ({ lead_name: "" })
    );
    expect(result.values.lead_name).toBe("Ada");
  });

  it("does not treat the triggering sender as the lead phone", async () => {
    const result = await recoverEmptyExtraction(
      [{ name: "lead_phone" }, { name: "lead_name" }],
      { lead_phone: "", lead_name: "" },
      {
        modelRan: false,
        trigger: { from: "+14155550199", channel: "sms" },
        sourceText: "from: +14155550198\nfull_name: Ada Lovelace"
      },
      async () => ({ lead_phone: "", lead_name: "" })
    );
    expect(result.values.lead_phone).toBe("");
    expect(result.values.lead_name).toBe("Ada Lovelace");
    expect(result.filled).toEqual(["lead_name"]);
  });

  it("rejects an email without @ and a phone without a digit", async () => {
    const result = await recoverEmptyExtraction(
      [{ name: "lead_email" }, { name: "lead_phone" }],
      { lead_email: "", lead_phone: "" },
      {
        modelRan: false,
        trigger: {},
        sourceText: "email: not-an-email\nphone: none"
      },
      async () => ({ lead_email: "", lead_phone: "" })
    );
    expect(result.values.lead_email).toBe("");
    expect(result.values.lead_phone).toBe("");
    expect(result.filled).toEqual([]);
  });

  it("reads phone and email aliases and a spaced name label", async () => {
    const result = await recoverEmptyExtraction(
      [{ name: "lead_phone" }, { name: "lead_email" }, { name: "lead_name" }],
      { lead_phone: "", lead_email: "", lead_name: "" },
      {
        modelRan: false,
        trigger: {},
        sourceText: "mobile_phone: +14155550100\nemail_address: ada@example.com\nfull name: Ada Lovelace"
      },
      async () => ({ lead_phone: "", lead_email: "", lead_name: "" })
    );
    expect(result.values.lead_phone).toBe("+14155550100");
    expect(result.values.lead_email).toBe("ada@example.com");
    expect(result.values.lead_name).toBe("Ada Lovelace");
  });

  it("prefers a direct notes field over leftover lines", async () => {
    const result = await recoverEmptyExtraction(
      [{ name: "lead_notes" }, { name: "lead_name" }],
      { lead_notes: "", lead_name: "" },
      {
        modelRan: false,
        trigger: {},
        sourceText: "notes: Already written\ncompany: Acme\nfull_name: Ada Lovelace"
      },
      async () => ({ lead_notes: "", lead_name: "" })
    );
    expect(result.values.lead_notes).toBe("Already written");
    expect(result.values.lead_notes).not.toContain("Acme");
  });

  it("uses leftover lines when the notes value is a sentinel", async () => {
    const result = await recoverEmptyExtraction(
      [{ name: "lead_notes" }, { name: "lead_email" }],
      { lead_notes: "", lead_email: "" },
      {
        modelRan: false,
        trigger: {},
        sourceText: "See the lead below\nemail: ada@example.com\nnotes: none\ncompany: Acme"
      },
      async () => ({ lead_notes: "", lead_email: "" })
    );
    expect(result.values.lead_email).toBe("ada@example.com");
    expect(result.values.lead_notes).toBe("company: Acme");
  });

  it("caps a long notes blob and leaves a 500-character blob whole", async () => {
    const exactBlob = `x${"y".repeat(490)}`;
    const exact = await recoverEmptyExtraction(
      [{ name: "lead_notes" }, { name: "lead_email" }],
      { lead_notes: "", lead_email: "" },
      {
        modelRan: false,
        trigger: {},
        sourceText: `email: ada@example.com\ncompany: ${exactBlob}`
      },
      async () => ({ lead_notes: "", lead_email: "" })
    );
    expect(exact.values.lead_notes).toBe(`company: ${exactBlob}`);
    expect(exact.values.lead_notes).toHaveLength(500);
    expect(exact.values.lead_notes.endsWith(" (truncated)")).toBe(false);

    const over = await recoverEmptyExtraction(
      [{ name: "lead_notes" }, { name: "lead_email" }],
      { lead_notes: "", lead_email: "" },
      {
        modelRan: false,
        trigger: {},
        sourceText: `email: ada@example.com\ncompany: ${"z".repeat(600)}`
      },
      async () => ({ lead_notes: "", lead_email: "" })
    );
    expect(over.values.lead_notes.endsWith(" (truncated)")).toBe(true);
    expect(over.values.lead_notes).toHaveLength(500 + " (truncated)".length);
    expect(over.values.lead_notes).not.toContain("ada@example.com");
  });

  it("does not treat a schedule, an age, or a false flag as the lead", async () => {
    const retry = vi.fn(async () => ({
      lead_name: "",
      monthly_ad_spend: "",
      bad_fit: ""
    }));
    const result = await recoverEmptyExtraction(
      [{ name: "lead_name" }, { name: "monthly_ad_spend" }, { name: "bad_fit" }],
      { lead_name: "", monthly_ad_spend: "", bad_fit: "" },
      {
        modelRan: true,
        trigger: {
          scheduled_for: "Tuesday",
          age: 40,
          bad_fit: false,
          monthly_ad_spend: 1500,
          contact_name: "Jane"
        },
        sourceText: "the calendar page was blank"
      },
      retry
    );
    expect(retry).not.toHaveBeenCalled();
    expect(result.filled).toEqual([]);
    expect(result.values.bad_fit).toBe("");
    expect(result.values.monthly_ad_spend).toBe("");
  });

  it("copies a numeric phone scalar when the text being read is a labeled lead", async () => {
    const result = await recoverEmptyExtraction(
      [{ name: "lead_phone" }, { name: "lead_email" }],
      { lead_phone: "", lead_email: "" },
      {
        modelRan: false,
        trigger: { phone: 4155550100, scheduled_for: "Tuesday" },
        sourceText: "email: ada@example.com"
      },
      async () => ({ lead_phone: "", lead_email: "" })
    );
    expect(result.values.lead_phone).toBe("4155550100");
    expect(result.values.lead_email).toBe("ada@example.com");
    expect(result.filled).toEqual(["lead_phone", "lead_email"]);
  });

  it("ignores empty strings, objects, arrays, bookkeeping, and hidden keys", async () => {
    const retry = vi.fn(async () => ({ lead_name: "" }));
    const result = await recoverEmptyExtraction(
      [{ name: "lead_name" }],
      { lead_name: "" },
      {
        modelRan: true,
        trigger: {
          windowText: 12,
          company: "   ",
          meta: { a: 1 },
          tags: ["vip"],
          channel: "sms",
          url: "https://example.com/lead",
          from: "+14155550100",
          event_id: "evt",
          test_mode: true,
          image: "pic",
          message_id: "m",
          thread_id: "t",
          __secret: "nope",
          scheduled_for: "Tuesday",
          age: 40
        },
        sourceText: "full_name: Ada Lovelace"
      },
      retry
    );
    // The text being read is a labeled name, so the retry runs and the name
    // is copied from that line. The sender, the schedule, and the hidden key
    // are not the name.
    expect(retry).toHaveBeenCalledTimes(1);
    expect(result.filled).toEqual(["lead_name"]);
    expect(result.values.lead_name).toBe("Ada Lovelace");
  });

  it("covers prefixed field kinds and keys that normalize away", async () => {
    const fields = [
      { name: "note" },
      { name: "extra_notes" },
      { name: "seller_email" },
      { name: "lead_email" },
      { name: "mobile" },
      { name: "cell" },
      { name: "seller_phone" },
      { name: "lead_mobile" },
      { name: "lead_cell" },
      { name: "full_name" },
      { name: "seller_full_name" },
      { name: "lead_name" }
    ];
    const empty = Object.fromEntries(fields.map((field) => [field.name, ""]));
    const result = await recoverEmptyExtraction(
      fields,
      empty,
      {
        modelRan: false,
        trigger: {
          "@@@": "noise",
          name: "Ada Lovelace",
          customer_name: "Someone"
        },
        sourceText: [
          "From: +14155550000",
          "note: hello",
          "extra_notes: more",
          "seller_email: Ada@Example.com",
          "lead_email: ada@example.com",
          "mobile: +14155550101",
          "cell: +14155550102",
          "seller_phone: +14155550103",
          "lead_mobile: +14155550104",
          "lead_cell: +14155550105",
          "full_name: Grace Hopper",
          "seller_full_name: Alan Turing"
        ].join("\n")
      },
      async () => empty
    );
    expect(result.values.note).toBe("hello");
    expect(result.values.extra_notes).toBe("more");
    expect(result.values.seller_email).toBe("ada@example.com");
    expect(result.values.lead_email).toBe("ada@example.com");
    expect(result.values.mobile).toBe("+14155550101");
    expect(result.values.cell).toBe("+14155550102");
    expect(result.values.seller_phone).toBe("+14155550103");
    expect(result.values.lead_mobile).toBe("+14155550104");
    expect(result.values.lead_cell).toBe("+14155550105");
    expect(result.values.full_name).toBe("Grace Hopper");
    expect(result.values.seller_full_name).toBe("Alan Turing");
    // `name` was stored first, so the later customer_name does not replace it.
    expect(result.values.lead_name).toBe("Ada Lovelace");
  });

  it("leaves notes empty when every labeled line was used by another field", async () => {
    const result = await recoverEmptyExtraction(
      [{ name: "lead_name" }, { name: "lead_notes" }],
      { lead_name: "", lead_notes: "" },
      {
        modelRan: false,
        trigger: {},
        sourceText: "full_name: Ada Lovelace"
      },
      async () => ({ lead_name: "", lead_notes: "" })
    );
    expect(result.values.lead_name).toBe("Ada Lovelace");
    expect(result.values.lead_notes).toBe("");
    expect(result.filled).toEqual(["lead_name"]);
  });

  it("skips a blank identity scalar and keeps the next one", async () => {
    const result = await recoverEmptyExtraction(
      [{ name: "lead_name" }, { name: "lead_email" }],
      { lead_name: "", lead_email: "" },
      {
        modelRan: false,
        trigger: {
          full_name: "   ",
          email: "ada@example.com",
          company: "  ",
          meta: { a: 1 },
          cell: false
        },
        sourceText: "email: ada@example.com"
      },
      async () => ({ lead_name: "", lead_email: "" })
    );
    expect(result.values.lead_email).toBe("ada@example.com");
    expect(result.values.lead_name).toBe("");
    expect(result.filled).toEqual(["lead_email"]);
  });

  it("copies an industry line from the text being read, not an industry scalar on a blank page", async () => {
    const missed = await recoverEmptyExtraction(
      [{ name: "lead_industry" }],
      { lead_industry: "" },
      {
        modelRan: false,
        trigger: { industry: "trees", tags: ["vip"] },
        sourceText: ""
      },
      async () => ({ lead_industry: "" })
    );
    expect(missed.filled).toEqual([]);
    expect(missed.values.lead_industry).toBe("");

    const fromText = await recoverEmptyExtraction(
      [{ name: "lead_industry" }],
      { lead_industry: "" },
      {
        modelRan: false,
        trigger: {},
        sourceText: "email: ada@example.com\nindustry: trees"
      },
      async () => ({ lead_industry: "" })
    );
    expect(fromText.values.lead_industry).toBe("trees");
  });
});

describe("geminiAnswerText", () => {
  it("returns empty when there are no parts", () => {
    expect(geminiAnswerText(undefined)).toBe("");
    expect(geminiAnswerText([])).toBe("");
  });

  it("prefers non-thought text and does not prepend a thought", () => {
    expect(
      geminiAnswerText([
        { thought: true, text: '{"scratch":true}' },
        {},
        { text: '{"lead_name":"Ada"}' }
      ])
    ).toBe('{"lead_name":"Ada"}');
  });

  it("falls back to thought text when the answer parts are blank", () => {
    expect(
      geminiAnswerText([
        { text: "  " },
        { thought: true, text: '{"lead_name":"Ada"}' },
        { thought: true }
      ])
    ).toBe('  {"lead_name":"Ada"}');
  });
});

describe("resolveNotificationMessage", () => {
  const kyp =
    "New lead: {{vars.lead_name}}, {{vars.lead_phone}} / {{vars.lead_email}}. Industry: {{vars.lead_industry}}.";

  it("replaces an all-empty template with a manual alert that includes the raw lead", () => {
    const resolved = resolveNotificationMessage(kyp, {
      vars: {
        lead_name: "",
        lead_phone: "",
        lead_email: "",
        lead_industry: ""
      },
      trigger: { windowText: LEAD_WINDOW, from: "+14155550999", channel: "sms" }
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.message).toContain("Please handle this lead yourself.");
    expect(resolved.message).toContain("Raw lead data:");
    expect(resolved.message).toContain("full_name: Ada Lovelace");
    expect(resolved.message).not.toContain("+14155550999");
    expect(resolved.message).not.toContain("New lead:");
    expect(resolved.message.includes("\u2014")).toBe(false);
  });

  it("keeps the rendered template when any placeholder has a value", () => {
    const resolved = resolveNotificationMessage("Hi {{vars.lead_name}} / {{vars.lead_phone}}", {
      vars: { lead_name: "Ada", lead_phone: "" }
    });
    expect(resolved).toEqual({ ok: true, message: "Hi Ada /" });
  });

  it("fails a whitespace-only message that has no placeholders", () => {
    expect(resolveNotificationMessage("   ", { vars: {} })).toEqual({ ok: false });
  });

  it("keeps a static message", () => {
    expect(resolveNotificationMessage("Sales email", { vars: {} })).toEqual({
      ok: true,
      message: "Sales email"
    });
  });

  it("keeps a scheduled alert whose placeholder is empty", () => {
    expect(
      resolveNotificationMessage("Weekly update: {{vars.summary}}. Review the dashboard.", {
        vars: { summary: "" },
        trigger: { scheduled_for: "Tuesday", contact_name: "Jane" }
      })
    ).toEqual({ ok: true, message: "Weekly update:. Review the dashboard." });

    expect(
      resolveNotificationMessage("Review the lead: {{vars.summary}}", { vars: { summary: "" } })
    ).toEqual({ ok: true, message: "Review the lead:" });

    expect(resolveNotificationMessage("{{vars.summary}}", { vars: { summary: " " } })).toEqual({
      ok: false
    });
    expect(resolveNotificationMessage("Hello {{vars.}}", { vars: {} })).toEqual({
      ok: true,
      message: "Hello"
    });
  });

  it("says when no raw lead was attached", () => {
    const resolved = resolveNotificationMessage("{{vars.lead_name}}", {});
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.message).toContain("No raw lead fields were attached to this run.");

    const bookkeepingOnly = resolveNotificationMessage("{{vars.lead_name}}", {
      trigger: { windowText: 12, channel: "sms", from: "+14155550100", meta: { a: 1 }, empty: " " }
    });
    expect(bookkeepingOnly.ok).toBe(true);
    if (!bookkeepingOnly.ok) return;
    expect(bookkeepingOnly.message).toContain("No raw lead fields were attached to this run.");
  });

  it("truncates a long window at 1200 characters and leaves 1200 whole", () => {
    const exact = "e".repeat(1200);
    const exactResolved = resolveNotificationMessage("{{vars.lead_name}}", {
      vars: { lead_name: "" },
      trigger: { windowText: exact }
    });
    expect(exactResolved.ok).toBe(true);
    if (!exactResolved.ok) return;
    expect(exactResolved.message.endsWith(exact)).toBe(true);
    expect(exactResolved.message).not.toContain("(truncated)");

    const long = "e".repeat(1201);
    const longResolved = resolveNotificationMessage("{{vars.lead_name}}", {
      vars: { lead_name: " " },
      trigger: { windowText: `  ${long}  ` }
    });
    expect(longResolved.ok).toBe(true);
    if (!longResolved.ok) return;
    expect(longResolved.message.endsWith(`${"e".repeat(1200)}\n(truncated)`)).toBe(true);
  });

  it("lists raw scalars when there is no window text, including false", () => {
    const resolved = resolveNotificationMessage("{{vars.lead_name}}", {
      vars: { lead_name: "" },
      trigger: {
        windowText: "   ",
        from: "+14155550100",
        channel: "sms",
        company: "Acme",
        spend: 1500,
        ready: false,
        empty: "  ",
        meta: { a: 1 },
        __secret: "nope"
      }
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.message).toContain("company: Acme");
    expect(resolved.message).toContain("spend: 1500");
    expect(resolved.message).toContain("ready: false");
    expect(resolved.message).not.toContain("+14155550100");
    expect(resolved.message).not.toContain("nope");
    expect(resolved.message).not.toContain("meta:");
  });
});
