import { describe, expect, it } from "vitest";
import { signupNextStepLine } from "../supabase/functions/_shared/sms_prompt_lines";

/**
 * Signup next step: when the business saved a signup link on its lead
 * follow-up cadence, the AI reply to a lead asking what the business does
 * points at signup as the next step. No link saved means no line, so the
 * preamble stays byte-identical for every other tenant.
 */

const SIGNUP = "https://www.newcoworker.com/signup";

describe("signupNextStepLine", () => {
  it("returns null when no signup link is saved", () => {
    expect(signupNextStepLine(null)).toBeNull();
    expect(signupNextStepLine(undefined)).toBeNull();
    expect(signupNextStepLine("")).toBeNull();
    expect(signupNextStepLine("   ")).toBeNull();
  });

  it("points a what-do-you-do question at the signup link as the next step", () => {
    const line = signupNextStepLine(SIGNUP);
    expect(line).toContain(SIGNUP);
    expect(line).toContain("signup link");
    expect(line).toContain("asks what this business does");
  });

  it("trims the link and never carries an em dash", () => {
    const line = signupNextStepLine(`  ${SIGNUP}  `);
    expect(line).toContain(SIGNUP);
    expect(line).not.toContain("  https");
    expect(line).not.toMatch(/\u2014|\u2013/);
  });
});
