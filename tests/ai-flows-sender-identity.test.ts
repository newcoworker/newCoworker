import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/businesses", () => ({
  getBusiness: vi.fn()
}));

import { getBusiness } from "@/lib/db/businesses";
import {
  findSenderIdentityWarnings,
  senderIdentityWarningsForBusiness
} from "@/lib/ai-flows/sender-identity";
import type { AiFlowDefinition } from "@/lib/ai-flows/schema";

function defWithSteps(steps: unknown[]): AiFlowDefinition {
  return {
    version: 1,
    trigger: { channel: "sms", conditions: [{ type: "has_url" }] },
    steps
  } as unknown as AiFlowDefinition;
}

const SMS = (id: string, body: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: "send_sms",
  to: "{{vars.lead_phone}}",
  body,
  ...extra
});

const EMAIL = (id: string, subject: string, body: string) => ({
  id,
  type: "send_email",
  to: "{{vars.lead_email}}",
  subject,
  body
});

describe("findSenderIdentityWarnings", () => {
  it("warns on a customer-facing sms that never says who it is from", () => {
    const warnings = findSenderIdentityWarnings(
      defWithSteps([SMS("s1", "Hi, your appointment is tomorrow at 2pm.")]),
      { businessName: "Acme Dental" }
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Step s1 (send_sms)");
    expect(warnings[0]).toContain("does not say who it is from");
  });

  it("stays quiet when the sms names the business", () => {
    expect(
      findSenderIdentityWarnings(
        defWithSteps([SMS("s1", "Hi from Acme Dental, your appointment is tomorrow.")]),
        { businessName: "Acme Dental" }
      )
    ).toEqual([]);
  });

  it("matches the business name case-insensitively", () => {
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi from ACME DENTAL!")]), {
        businessName: "Acme Dental"
      })
    ).toEqual([]);
  });

  it("stays quiet when the sms names the owner", () => {
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi, this is Brian.")]), {
        businessName: "Acme Dental",
        ownerName: "Brian Lane"
      })
    ).toEqual([]);
  });

  it("never counts a one- or two-letter name as identification", () => {
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi, also available tomorrow.")]), {
        businessName: "Al"
      })
    ).toHaveLength(1);
  });

  it("stays quiet when the sms carries an identity variable", () => {
    expect(
      findSenderIdentityWarnings(
        defWithSteps([SMS("s1", "Hi from {{vars.business_name}}, see you tomorrow.")]),
        { businessName: "Acme Dental" }
      )
    ).toEqual([]);
  });

  it("counts an agent-scope variable as an identity variable", () => {
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi, {{agent.name}} here.")]), {})
    ).toEqual([]);
  });

  it("does not count a lead variable as an identity variable", () => {
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi {{vars.lead_name}}!")]), {
        businessName: "Acme Dental"
      })
    ).toHaveLength(1);
  });

  it("warns on an email whose subject and body never identify the sender", () => {
    const warnings = findSenderIdentityWarnings(
      defWithSteps([EMAIL("e1", "Your appointment", "Just confirming tomorrow at 2pm.")]),
      { businessName: "Acme Dental" }
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Step e1 (send_email)");
  });

  it("stays quiet when the email subject alone identifies the sender", () => {
    expect(
      findSenderIdentityWarnings(
        defWithSteps([EMAIL("e1", "Acme Dental: your appointment", "See you tomorrow.")]),
        { businessName: "Acme Dental" }
      )
    ).toEqual([]);
  });

  it("skips a sms addressed to a named teammate", () => {
    expect(
      findSenderIdentityWarnings(
        defWithSteps([
          SMS("s1", "New lead came in.", { toAgentName: "Dana", to: undefined })
        ]),
        { businessName: "Acme Dental" }
      )
    ).toEqual([]);
  });

  it("skips a sms addressed through a teammate variable", () => {
    expect(
      findSenderIdentityWarnings(
        defWithSteps([
          SMS("s1", "New lead came in.", { toAgentNameVar: "claimed_agent", to: undefined })
        ]),
        { businessName: "Acme Dental" }
      )
    ).toEqual([]);
  });

  it("skips a sms addressed through an employee contact ref", () => {
    expect(
      findSenderIdentityWarnings(
        defWithSteps([
          SMS("s1", "New lead came in.", {
            toRef: { source: "employee", id: "aaaaaaaa-1111-4111-8111-111111111111" },
            to: undefined
          })
        ]),
        { businessName: "Acme Dental" }
      )
    ).toEqual([]);
  });

  it("skips an owner-facing sms alert", () => {
    // Bugbot PRRT_kwDOOKLE_c66we8-: an owner-alert SMS is an internal note
    // and usually has no business name, so it must not earn the sender
    // warning, or the dashboard keeps the editor open on a flow that
    // mixes identified customer texts with owner alerts.
    expect(
      findSenderIdentityWarnings(
        defWithSteps([
          SMS("s1", "New lead came in.", { ownerFacing: true, to: undefined })
        ]),
        { businessName: "Acme Dental" }
      )
    ).toEqual([]);
  });

  it("warns on a sms addressed through a customer contact ref", () => {
    // A toRef with source "contact" is a saved CRM contact, a customer,
    // not a teammate, so the warning still applies.
    const warnings = findSenderIdentityWarnings(
      defWithSteps([
        SMS("s1", "New lead came in.", {
          toRef: { source: "contact", id: "aaaaaaaa-1111-4111-8111-111111111111" },
          to: undefined
        })
      ]),
      { businessName: "Acme Dental" }
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Step s1 (send_sms)");
  });

  it("does not count a business_hours variable as an identity variable", () => {
    expect(
      findSenderIdentityWarnings(
        defWithSteps([SMS("s1", "We are open {{vars.business_hours}} today.")]),
        { businessName: "Acme Dental" }
      )
    ).toHaveLength(1);
  });

  it("does not count a lead_agent variable as an identity variable", () => {
    expect(
      findSenderIdentityWarnings(
        defWithSteps([SMS("s1", "Hi, {{vars.lead_agent}} will call you.")]),
        { businessName: "Acme Dental" }
      )
    ).toHaveLength(1);
  });

  it("counts a sender_name variable as an identity variable", () => {
    expect(
      findSenderIdentityWarnings(
        defWithSteps([SMS("s1", "Hi, {{vars.sender_name}} here.")]),
        { businessName: "Acme Dental" }
      )
    ).toEqual([]);
  });

  it("counts an owner_name variable as an identity variable", () => {
    expect(
      findSenderIdentityWarnings(
        defWithSteps([SMS("s1", "Hi, {{vars.owner_name}} here.")]),
        { businessName: "Acme Dental" }
      )
    ).toEqual([]);
  });

  it("does not count a stop word from the business name as identification", () => {
    // "New Day Dental": "New" is a stop word, so a message that merely
    // says "new" must still warn.
    expect(
      findSenderIdentityWarnings(
        defWithSteps([SMS("s1", "We have a new opening tomorrow.")]),
        { businessName: "New Day Dental" }
      )
    ).toHaveLength(1);
  });

  it("still identifies the sender from the distinctive words of a name with stop words", () => {
    expect(
      findSenderIdentityWarnings(
        defWithSteps([SMS("s1", "Hi from New Day Dental, see you tomorrow.")]),
        { businessName: "New Day Dental" }
      )
    ).toEqual([]);
  });

  it("does not count a stop word from the owner name as identification", () => {
    expect(
      findSenderIdentityWarnings(
        defWithSteps([SMS("s1", "Hi, this is the owner speaking.")]),
        { businessName: "Acme Dental", ownerName: "The Smith" }
      )
    ).toHaveLength(1);
  });

  it("warns when only a common word of the name appears (bank, dental, name, today, people)", () => {
    // Issue #2315: a single common English word from the name is not
    // distinctive evidence. "your bank statement" does not identify
    // First National Bank, and neither do the other rows.
    const rows: Array<[string, string]> = [
      ["First National Bank", "Hi, your bank statement is ready."],
      ["Smile Dental", "Hi, your dental appointment is tomorrow."],
      ["Company Name LLC", "Please confirm your name to continue."],
      ["Today's Homes", "We will see you today."],
      ["People's Bank", "We help people like you every day."],
      ["Smile Dental", "Hi, smile and have a great day."],
      ["Brian Lane", "Hi, this is Lane."],
      ["New Day Dental", "Have a great day."],
      ["Five-Star Roofing", "Your roofing estimate is ready."],
      ["Acme Dental", "Your dental appointment is tomorrow."],
      ["Smile Dental", "Dental appointment tomorrow."],
      ["Smile Dental", "Hi there."],
      ["Dental", "Hi there."],
      ["Al Dental", "Hi from Dental."],
      ["LLC", "Hi from LLC."]
    ];
    for (const [businessName, body] of rows) {
      expect(
        findSenderIdentityWarnings(defWithSteps([SMS("s1", body)]), { businessName }),
        `${businessName} / ${body}`
      ).toHaveLength(1);
    }
  });

  it("applies the common-word rule to the owner name too", () => {
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi, this is Lane.")]), {
        businessName: "Acme Dental",
        ownerName: "Brian Lane"
      })
    ).toHaveLength(1);
  });

  it("warns when common name words appear but not next to each other", () => {
    // Two common words of the name identify only in a row.
    expect(
      findSenderIdentityWarnings(
        defWithSteps([SMS("s1", "Smile today, your dental visit is tomorrow.")]),
        { businessName: "Smile Dental" }
      )
    ).toHaveLength(1);
  });

  it("identifies from two common name words in a row", () => {
    const rows: Array<[string, string]> = [
      ["Smile Dental", "Hi, Smile Dental here."],
      ["First National Bank", "Hi from First National Bank."],
      ["First National Bank", "Hi from National Bank."],
      ["Today's Homes", "Hi from Today's Homes."],
      ["People's Bank", "Hi from People's Bank."],
      ["Company Name LLC", "Hi from Company Name LLC."],
      ["Brian Lane", "Hi, Brian Lane here."],
      ["Five-Star Roofing", "Hi from Five-Star Roofing."],
      ["Smile Dental", "Hi, Dental Smile here."],
      ["Al Dental", "Hi from Al Dental."]
    ];
    for (const [businessName, body] of rows) {
      expect(
        findSenderIdentityWarnings(defWithSteps([SMS("s1", body)]), { businessName }),
        `${businessName} / ${body}`
      ).toEqual([]);
    }
  });

  it("identifies from a distinctive word alone, and from a common word that is the whole name", () => {
    const rows: Array<[string, string]> = [
      ["Acme", "Hi from Acme."],
      ["Acme Dental", "Hi from Acme."],
      ["McDonald's", "Hi from McDonald's."],
      ["O'Brien", "Hi, O'Brien here."],
      ["RE/MAX", "Hi from RE/MAX."],
      ["Brian Lane", "Hi, this is Brian."],
      // A common word that is the name's only word still counts.
      ["Dental", "Hi from Dental."],
      ["The Dental", "Hi from The Dental."]
    ];
    for (const [businessName, body] of rows) {
      expect(
        findSenderIdentityWarnings(defWithSteps([SMS("s1", body)]), { businessName }),
        `${businessName} / ${body}`
      ).toEqual([]);
    }
  });

  it("matches a business name with punctuation (Acme, Inc.)", () => {
    // Bugbot c66yB4M, #2308 round 6: the whitespace split plus ASCII \b
    // turned "Acme, Inc." into "Acme," and "Inc.", so "this is Acme."
    // never matched.
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi, this is Acme.")]), {
        businessName: "Acme, Inc."
      })
    ).toEqual([]);
  });

  it("matches accented names with or without the accent (Zoë / Zoe)", () => {
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi, Zoë here.")]), {
        businessName: "Zoë Spa"
      })
    ).toEqual([]);
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi, Zoe here.")]), {
        businessName: "Zoë Spa"
      })
    ).toEqual([]);
  });

  it("matches accented names with or without the accent (José / Jose)", () => {
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hola, soy José.")]), {
        businessName: "José Ruiz"
      })
    ).toEqual([]);
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hola, soy Jose.")]), {
        businessName: "José Ruiz"
      })
    ).toEqual([]);
  });

  it("matches a straight apostrophe in the name against a curly one in the message (O’Brien)", () => {
    // NCPO round 7: the round-6 test had curly apostrophes in both
    // the name and the message, so it passed on 6433df5f and did not
    // test the bug. The name here uses a straight apostrophe and the
    // message a curly one, plus an accented given name.
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi, O’Brien here.")]), {
        businessName: "Seán O'Brien"
      })
    ).toEqual([]);
    // Curly in both still matches.
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi, O’Brien here.")]), {
        businessName: "O’Brien"
      })
    ).toEqual([]);
  });

  it("matches a hyphenated name across the hyphen (Mary-Jane)", () => {
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi, Mary Jane here.")]), {
        businessName: "Mary-Jane"
      })
    ).toEqual([]);
  });

  it("does not identify RE/MAX from the word max alone", () => {
    // NCPO round 7: the hyphen/slash split turned RE/MAX into the
    // tokens re and max, so "max 2 offers per person" wrongly counted
    // as identification. A multi-part word only matches when all its
    // parts appear consecutively in the message.
    expect(
      findSenderIdentityWarnings(
        defWithSteps([SMS("s1", "We have max 2 offers per person.")]),
        { businessName: "RE/MAX" }
      )
    ).toHaveLength(1);
  });

  it("does not identify Five-Star Roofing from the word five alone", () => {
    expect(
      findSenderIdentityWarnings(
        defWithSteps([SMS("s1", "We will be there in five minutes.")]),
        { businessName: "Five-Star Roofing" }
      )
    ).toHaveLength(1);
  });

  it("matches Smith from Smith’s", () => {
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi, Smith’s here.")]), {
        businessName: "Smith"
      })
    ).toEqual([]);
  });

  it("matches a possessive name without the possessive (McDonald's)", () => {
    // Bugbot on the round-7 head (c661WQ9): the word-group change split
    // "McDonald's" into [mcdonald, s] and required both, so a message
    // that says "McDonald" no longer counted as identification, even
    // though round 6 identified it on the "mcdonald" token alone. A
    // trailing possessive 's is not a name part.
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi from McDonald.")]), {
        businessName: "McDonald's"
      })
    ).toEqual([]);
    // With the possessive in the message still matches.
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi from McDonald's.")]), {
        businessName: "McDonald's"
      })
    ).toEqual([]);
  });

  it("matches a possessive name without the possessive (Joe's)", () => {
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi, I'm Joe.")]), {
        businessName: "Joe's"
      })
    ).toEqual([]);
  });

  it("matches a multi-part name whose possessive s is not the final part", () => {
    // Bugbot on PR #2594 (PRRT_kwDOOKLE_c7KlYh3): the message side
    // deleted every possessive 's before tokenizing, but a multi-part
    // name word keeps a non-final s ("Joe's-Diner" is [joe, s, diner]),
    // so a message with the full name no longer matched. The message
    // is now also compared without the possessive stripping.
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi from Joe's-Diner.")]), {
        businessName: "Joe's-Diner"
      })
    ).toEqual([]);
    // Dropping the s from the message still does not identify it: the
    // group requires all three parts in a row.
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi from Joe Diner.")]), {
        businessName: "Joe's-Diner"
      })
    ).toHaveLength(1);
  });

  it("matches a name whose apostrophe is outside the name-side possessive check", () => {
    // Same thread: a left single quote (U+2018) before the s is not
    // one of the apostrophes the name-side check recognizes, so the
    // name keeps its final s part ([mcdonald, s]) while the message
    // side stripped the regular possessive and the full name failed.
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Hi from McDonald's.")]), {
        businessName: "McDonald\u2018s"
      })
    ).toEqual([]);
  });

  it("does not let a raw possessive s satisfy a lone neighboring name part", () => {
    // Bugbot on PR #2594 (PRRT_kwDOOKLE_c7Km2le): comparing raw message
    // tokens let an ordinary possessive beside a common name word count
    // as the neighboring s part from Joe's-Diner, clearing the warning
    // even though the business name is absent. Raw tokens may satisfy
    // only a full multi-part name group, never a lone neighboring part.
    expect(
      findSenderIdentityWarnings(
        defWithSteps([SMS("s1", "Your dental's appointment is tomorrow.")]),
        { businessName: "Joe's-Diner Dental" }
      )
    ).toHaveLength(1);
  });

  it("does not match Lane inside plane", () => {
    expect(
      findSenderIdentityWarnings(
        defWithSteps([SMS("s1", "We have a plane ticket for you.")]),
        { businessName: "Brian Lane" }
      )
    ).toHaveLength(1);
  });

  it("does not count Inc. alone as identification for Acme, Inc.", () => {
    expect(
      findSenderIdentityWarnings(defWithSteps([SMS("s1", "Inc. is the word.")]), {
        businessName: "Acme, Inc."
      })
    ).toHaveLength(1);
  });

  it("returns empty for a missing definition instead of crashing", () => {
    expect(findSenderIdentityWarnings(undefined as never)).toEqual([]);
    expect(findSenderIdentityWarnings({} as never)).toEqual([]);
  });

  it("ignores non-send steps", () => {
    expect(
      findSenderIdentityWarnings(
        defWithSteps([{ id: "n1", type: "notify_owner", message: "got one" }])
      )
    ).toEqual([]);
  });

  it("checks sends nested inside branch arms and the else arm", () => {
    const warnings = findSenderIdentityWarnings(
      defWithSteps([
        {
          id: "b1",
          type: "branch",
          question: "Is it a buyer?",
          branches: [
            {
              id: "arm-1",
              label: "Buyer",
              condition: { all: [{ field: "vars.lead_type", op: "equals", value: "buyer" }] },
              steps: [SMS("s-arm", "Hi, thanks for reaching out.")]
            }
          ],
          else: [SMS("s-else", "Hi from Acme Dental, thanks for reaching out.")]
        }
      ]),
      { businessName: "Acme Dental" }
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Step s-arm (send_sms)");
  });

  it("warns once per offending step", () => {
    const warnings = findSenderIdentityWarnings(
      defWithSteps([
        SMS("s1", "First message."),
        EMAIL("e1", "Subject", "Second message."),
        SMS("s2", "Hi from Acme Dental.")
      ]),
      { businessName: "Acme Dental" }
    );
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("Step s1");
    expect(warnings[1]).toContain("Step e1");
  });
});

describe("senderIdentityWarningsForBusiness", () => {
  it("uses the business row names", async () => {
    vi.mocked(getBusiness).mockResolvedValue({
      name: "Acme Dental",
      owner_name: "Brian Lane"
    } as never);
    const warnings = await senderIdentityWarningsForBusiness(
      "biz-1",
      defWithSteps([SMS("s1", "Hi from Acme Dental.")])
    );
    expect(warnings).toEqual([]);
    expect(getBusiness).toHaveBeenCalledWith("biz-1");
  });

  it("uses the business name when the row has no owner name", async () => {
    vi.mocked(getBusiness).mockResolvedValue({
      name: "Acme Dental",
      owner_name: null
    } as never);
    const warnings = await senderIdentityWarningsForBusiness(
      "biz-1",
      defWithSteps([SMS("s1", "Hi from Acme.")])
    );
    expect(warnings).toEqual([]);
  });

  it("degrades to the no-name check when the business row is missing", async () => {
    vi.mocked(getBusiness).mockResolvedValue(null);
    const warnings = await senderIdentityWarningsForBusiness(
      "biz-1",
      defWithSteps([SMS("s1", "Hi, see you tomorrow.")])
    );
    expect(warnings).toHaveLength(1);
  });

  it("degrades to the no-name check when the lookup throws", async () => {
    vi.mocked(getBusiness).mockRejectedValue(new Error("db down"));
    const warnings = await senderIdentityWarningsForBusiness(
      "biz-1",
      defWithSteps([SMS("s1", "Hi from {{vars.business_name}}.")])
    );
    expect(warnings).toEqual([]);
  });
});
