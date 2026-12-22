import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClientSpy = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: vi.fn(async () => defaultClientSpy())
}));

import { saveBookingBirthday } from "../src/lib/booking-page/birthday-intake";
import type { BookingIntakeQuestion, IntakeAnswers } from "../src/lib/booking-page/intake";

const BIZ = "00000000-0000-0000-0000-000000000001";
const PHONE = "+16025550121";

function question(overrides: Partial<BookingIntakeQuestion> = {}): BookingIntakeQuestion {
  return {
    id: "q1",
    label: "What is your birthday?",
    type: "text",
    required: false,
    enabled: true,
    ...overrides
  };
}

type Scripted = { data?: unknown; error?: unknown };

function makeDb(results: Scripted[]) {
  const log: Array<{ name: string; args: unknown[] }> = [];
  let idx = 0;
  const next = () => results[idx++] ?? { data: null, error: null };
  const from = () => {
    const builder: Record<string, unknown> = {};
    for (const m of ["select", "update", "eq", "or", "is"]) {
      builder[m] = (...args: unknown[]) => {
        log.push({ name: m, args });
        return builder;
      };
    }
    builder["maybeSingle"] = async () => {
      log.push({ name: "maybeSingle", args: [] });
      return next();
    };
    builder["then"] = (resolve: (v: unknown) => unknown) =>
      Promise.resolve(next()).then(resolve);
    return builder;
  };
  return { db: { from } as never, log };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("birthday question matching (via saveBookingBirthday)", () => {
  it.each([
    "Birthday",
    "What is your birthday?",
    "Birth date",
    "Birthdate",
    "Date of birth",
    "DOB",
    "Your dob (month/day is fine)"
  ])("matches the label %s", async (label) => {
    const { db } = makeDb([
      { data: { id: "c1", birthday: null }, error: null },
      { error: null }
    ]);
    const saved = await saveBookingBirthday(
      BIZ,
      PHONE,
      [question({ label })],
      { q1: "March 5" },
      db
    );
    expect(saved).toBe(true);
  });

  it("ignores non-birthday labels, non-text questions, and blank answers", async () => {
    const cases: Array<[BookingIntakeQuestion[], IntakeAnswers]> = [
      [[question({ label: "Favorite color?" })], { q1: "March 5" }],
      [[question({ type: "choice", options: ["March 5", "June 1"] })], { q1: "March 5" }],
      [[question()], { q1: "   " }],
      [[question()], {}],
      [[question()], { q1: ["March 5"] }]
    ];
    for (const [questions, answers] of cases) {
      const { db, log } = makeDb([]);
      const saved = await saveBookingBirthday(BIZ, PHONE, questions, answers, db);
      expect(saved).toBe(false);
      expect(log).toEqual([]);
    }
  });

  it("skips an unanswered birthday question for a later answered one", async () => {
    const { db, log } = makeDb([
      { data: { id: "c1", birthday: null }, error: null },
      { error: null }
    ]);
    const questions = [question(), question({ id: "q2", label: "DOB" })];
    const saved = await saveBookingBirthday(BIZ, PHONE, questions, { q2: "1990-03-05" }, db);
    expect(saved).toBe(true);
    const update = log.find((c) => c.name === "update");
    expect(update?.args[0]).toMatchObject({ birthday: "1990-03-05" });
  });
});

describe("saveBookingBirthday", () => {
  it("saves a parsed birthday when the contact has none", async () => {
    const { db, log } = makeDb([
      { data: { id: "c1", birthday: null }, error: null },
      { error: null }
    ]);
    const saved = await saveBookingBirthday(BIZ, PHONE, [question()], { q1: "March 5" }, db);
    expect(saved).toBe(true);
    const update = log.find((c) => c.name === "update");
    expect(update?.args[0]).toMatchObject({ birthday: "1600-03-05" });
    expect(log).toContainEqual({ name: "is", args: ["birthday", null] });
  });

  it("never overwrites a birthday already on file", async () => {
    const { db, log } = makeDb([{ data: { id: "c1", birthday: "1985-06-01" }, error: null }]);
    const saved = await saveBookingBirthday(BIZ, PHONE, [question()], { q1: "March 5" }, db);
    expect(saved).toBe(false);
    expect(log.find((c) => c.name === "update")).toBeUndefined();
  });

  it("does nothing for an unparsable answer", async () => {
    const { db, log } = makeDb([]);
    const saved = await saveBookingBirthday(BIZ, PHONE, [question()], { q1: "sometime" }, db);
    expect(saved).toBe(false);
    expect(log).toEqual([]);
  });

  it("does nothing without a birthday question", async () => {
    const { db, log } = makeDb([]);
    const saved = await saveBookingBirthday(
      BIZ,
      PHONE,
      [question({ label: "Notes" })],
      { q1: "March 5" },
      db
    );
    expect(saved).toBe(false);
    expect(log).toEqual([]);
  });

  it("does nothing when the contact row is missing", async () => {
    const { db } = makeDb([{ data: null, error: null }]);
    expect(await saveBookingBirthday(BIZ, PHONE, [question()], { q1: "1990-03-05" }, db)).toBe(
      false
    );
  });

  it("swallows read and update errors (never fails the booking)", async () => {
    const readFail = makeDb([{ data: null, error: { message: "read boom" } }]);
    expect(
      await saveBookingBirthday(BIZ, PHONE, [question()], { q1: "1990-03-05" }, readFail.db)
    ).toBe(false);
    const updateFail = makeDb([
      { data: { id: "c1", birthday: null }, error: null },
      { error: { message: "update boom" } }
    ]);
    expect(
      await saveBookingBirthday(BIZ, PHONE, [question()], { q1: "1990-03-05" }, updateFail.db)
    ).toBe(false);
  });

  it("falls back to the default service client when none is passed", async () => {
    const { db } = makeDb([
      { data: { id: "c1", birthday: null }, error: null },
      { error: null }
    ]);
    defaultClientSpy.mockReturnValue(db);
    expect(await saveBookingBirthday(BIZ, PHONE, [question()], { q1: "1990-03-05" })).toBe(true);
    expect(defaultClientSpy).toHaveBeenCalledTimes(1);
  });
});

describe("saveBookingBirthday non-Error failures", () => {
  it("swallows a non-Error throw from the client", async () => {
    const db = {
      from: () => {
        throw "client exploded";
      }
    } as never;
    expect(await saveBookingBirthday(BIZ, PHONE, [question()], { q1: "1990-03-05" }, db)).toBe(
      false
    );
  });
});
