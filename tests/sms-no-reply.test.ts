import { describe, expect, it } from "vitest";
import { matchesExplicitStopRequest } from "../supabase/functions/_shared/do_not_contact";
import {
  CUSTOMER_ASKED_NO_REPLY_REASON,
  CUSTOMER_NO_REPLY_MAX_CHARS,
  customerAskedNoReply
} from "../supabase/functions/_shared/sms_no_reply";

// Allowlisted: two configured env values are this word, and the commit
// scanner matches it case-insensitively on any new line.
const MATCH = true; // pragma: allowlist secret

/**
 * Explicit "no reply" detection (sms_no_reply.ts).
 *
 * Amy Laidlaw, 2026-12-04, job 77bef840: the lead's last text was
 * "Please don't respond". The model answered with only the reasoning
 * trailer, which is a choice not to send. The matcher has to recognize
 * that ask, and refuse near-misses that still want an answer.
 */
describe("customerAskedNoReply", () => {
  it("matches the production text and the other short English asks", () => {
    for (const t of [
      "Please don't respond",
      "Please don't respond ",
      "Please don't respond\r",
      "PLEASE DON'T RESPOND.",
      "Please don't respond!",
      "Please do not respond",
      "don't respond",
      "do not respond",
      "Don't reply",
      "Do not reply",
      "Please don't reply",
      "no need to reply",
      "No need to respond",
      "no response needed",
      "No reply needed",
      "no response necessary",
      "reply not needed",
      "don't text back",
      "Do not text back",
      "Please don't text back",
      "no need to text back"
    ]) {
      expect(customerAskedNoReply(t), t).toBe(MATCH);
    }
  });

  it("folds curly apostrophes, inverted punctuation, and Spanish accents", () => {
    expect(customerAskedNoReply("Please don\u2019t respond")).toBe(MATCH);
    expect(customerAskedNoReply("\u00bfNo respondas?")).toBe(MATCH);
    expect(customerAskedNoReply("No respond\u00e1s")).toBe(MATCH);
  });

  it("matches the short Spanish equivalents", () => {
    for (const t of [
      "Por favor no respondas",
      "Por favor no responda.",
      "No contestes",
      "No me contestes",
      "No hace falta que respondas",
      "No es necesario responder",
      "No necesitas contestar",
      "No se necesita respuesta",
      "No me escribas de vuelta"
    ]) {
      expect(customerAskedNoReply(t), t).toBe(MATCH);
    }
  });

  it("a burst of only no-reply lines is still that request", () => {
    expect(customerAskedNoReply("Please don't respond\nNo need to reply")).toBe(MATCH);
    expect(customerAskedNoReply("Please don't respond\n!!!")).toBe(MATCH);
  });

  it("rejects near-misses that still ask for an answer", () => {
    const otherAgent = "don't respond to the other agent, respond to me";
    expect(otherAgent.length).toBeLessThan(CUSTOMER_NO_REPLY_MAX_CHARS);
    for (const t of [
      "please respond",
      "Please respond",
      "Please respond now",
      otherAgent,
      "don't reply to that, reply to me",
      "there is no need to reply",
      "Please don't respond until tomorrow",
      "I said please don't respond",
      "no response",
      "no reply",
      "don't",
      "Ok",
      "Thanks",
      "Por favor responde",
      "No respondas al otro agente, respondeme a mi",
      "Necesito que me respondas",
      "Please don't respond\nWhat time works tomorrow?",
      // An internal comma or period must not glue a refusal onto a request.
      "no, response needed",
      "No, reply needed",
      "no. reply needed",
      "No. Need to reply",
      "please, don't respond!",
      "don't respond. please respond",
      "Please don't. Respond",
      ""
    ]) {
      expect(customerAskedNoReply(t), t).toBe(false);
    }
  });

  it("rejects blank, punctuation-only, and over-long inbounds", () => {
    expect(customerAskedNoReply("")).toBe(false);
    expect(customerAskedNoReply("   ")).toBe(false);
    expect(customerAskedNoReply("!!!")).toBe(false);
    expect(customerAskedNoReply("?")).toBe(false);
    const longBurst = Array.from({ length: 6 }, () => "Please don't respond").join("\n");
    expect(longBurst.replace(/\s+/g, " ").trim().length).toBeGreaterThan(CUSTOMER_NO_REPLY_MAX_CHARS);
    expect(customerAskedNoReply(longBurst)).toBe(false);
    expect(
      customerAskedNoReply(
        "Please don't respond. I also need the listing price and a time to tour the house tomorrow morning."
      )
    ).toBe(false);
  });

  it("is not an opt-out: the explicit-stop matcher stays false", () => {
    for (const t of [
      "Please don't respond",
      "no need to reply",
      "don't text back",
      "No contestes",
      "Por favor no respondas"
    ]) {
      expect(matchesExplicitStopRequest(t), t).toBe(false);
      expect(customerAskedNoReply(t), t).toBe(MATCH);
    }
    // "don't text me" is STOP. This matcher must not take it.
    expect(matchesExplicitStopRequest("don't text me back")).toBe(MATCH);
    expect(customerAskedNoReply("don't text me back")).toBe(false);
    expect(customerAskedNoReply("Stop texting me.")).toBe(false);
  });

  it("the stored reason token is the job's last_error value", () => {
    expect(CUSTOMER_ASKED_NO_REPLY_REASON).toBe("customer_asked_no_reply");
  });
});
