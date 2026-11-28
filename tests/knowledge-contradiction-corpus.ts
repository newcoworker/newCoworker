/**
 * The shared day-binding corpus for the knowledge-contradiction
 * tests: the extract table test pins every range's detection key
 * and rewrite bucket, and the end-to-end property test drives
 * every row through the real resolveConflict harness. Kept in one
 * place so the two cannot drift apart.
 */

/** The individual days a fact key names: weekday is Mon-Fri, weekend is Sat+Sun. */
export function daysForKey(key: string): Set<string> {
  if (key === "hours") return new Set<string>();
  const qualifier = key.slice("hours:".length);
  if (qualifier === "weekday") {
    return new Set(["monday", "tuesday", "wednesday", "thursday", "friday"]);
  }
  if (qualifier === "weekend") return new Set(["saturday", "sunday"]);
  return new Set(qualifier.split("+"));
}

export type CorpusRange = { excerpt: string; key: string; ambiguous: boolean; skipped?: boolean };

/**
 * A corpus row is suppressed when the sentence emits no hours fact
 * at all: the conservative rule (round 19, narrowed in round 20)
 * drops a sentence that would bind one key to two values, or the
 * same excerpt with no day (or an unclear day) and tied to a day.
 * Occurrences that each sit inside their own day segment keep their
 * facts, even when they share an excerpt: the same hours for two
 * days is an ordinary sentence, not a stuck shape. The ranges still
 * record what each range would bind to, so the table test can pin
 * the bindings, but detection emits nothing for the sentence and
 * the property test takes no case for it. A missed conflict is
 * acceptable; a stuck conflict, a self-conflict, or a wrong edit
 * is not.
 */
export type CorpusRow = { sentence: string; ranges: CorpusRange[]; suppressed?: boolean };

/**
 * Every hours phrasing from rounds 12 to 20, plus the round 16
 * extras: each range's detection key, and whether its binding is
 * ambiguous (so the rewrite classifier must fail it instead of
 * counting it). A multi-day set keys to the sorted days joined by
 * "+", in week order; Mon to Fri keys weekday, Sat plus Sun keys
 * weekend, and a multi-day set never falls to bare "hours". A range
 * marked skipped is ambiguous with a day set, so detection emits no
 * fact for it at all (round 17, item 3): no conflict we cannot
 * resolve. An ambiguous bare-hours range still emits "hours", and
 * the plain-hours path rewrites it.
 */
export const DAY_BINDING_CORPUS: Array<CorpusRow> = [
  // Round 12: a later segment with its own hours never binds a day-less range.
  {
    sentence: "Open 9am-5pm, Saturdays 10am-2pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: true },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "Hours: 9am-5pm, closed Sundays",
    ranges: [{ excerpt: "9am-5pm", key: "hours", ambiguous: true }]
  },
  {
    sentence: "open 9am-5pm, except Sundays",
    ranges: [{ excerpt: "9am-5pm", key: "hours", ambiguous: true }]
  },
  // Round 19 (blocker 1), narrowed in round 20: the same excerpt
  // appears with no day of its own (the first range borrows
  // weekday from the bare "Mon-Fri" list after it) and tied to
  // Saturday, so neither conflict can resolve. Suppressed: the
  // sentence emits no hours fact at all.
  // Round 20: the borrowed binding still counts as appearing
  // with no day, so this row stays suppressed, unlike the
  // round-20 rows where every occurrence sits inside its own
  // day segment.
  {
    sentence: "Open 9am-5pm, Mon-Fri; Saturdays 9am-5pm",
    suppressed: true,
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  // Round 19 (blockers 1 and 3): the same excerpt stated for plain
  // hours, the weekday, and Saturday, so a day-keyed confirm would
  // rewrite the plain hours too. Suppressed: the sentence emits no
  // hours fact at all.
  {
    sentence: "Open 9am-5pm; Mon-Fri 9am-5pm, Saturdays 9am-5pm",
    suppressed: true,
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  // Round 19 (blocker 1): the same excerpt stated for plain hours
  // and for a day, so neither conflict can resolve. Suppressed: the
  // sentence emits no hours fact at all.
  {
    sentence: "Open 9am-5pm, Mon-Fri 9am-5pm",
    suppressed: true,
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: true },
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }
    ]
  },
  {
    sentence: "Open 9am-5pm, Mon-Fri",
    ranges: [{ excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }]
  },
  {
    sentence: "Open 9am-5pm, Mon-Fri, holidays",
    ranges: [{ excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }]
  },
  {
    sentence: "Mon-Fri 9am-5pm, open 9am-5pm, weekdays",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }
    ]
  },
  {
    sentence: "Mon-Fri 9am-5pm, open 9am-5pm, Sat",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      {
        excerpt: "9am-5pm",
        key: "hours:monday+tuesday+wednesday+thursday+friday+saturday",
        ambiguous: true,
        skipped: true
      }
    ]
  },
  // Round 14: each range binds to the day in its own segment.
  {
    sentence: "We are open 9am-5pm weekdays and 10am-2pm Saturdays",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "Open 9am-5pm weekdays, 10am-2pm Saturdays",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "Saturdays 10am-2pm, weekdays 9am-5pm",
    ranges: [
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }
    ]
  },
  // Round 19 (blocker 2): a bare "open <hours>" after a day range
  // states general hours, so it must not inherit the range's days.
  // The second range keys bare hours, not weekday, and each fact
  // resolves on its own.
  {
    sentence: "Mon-Fri 9am-5pm, open 10am-2pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours", ambiguous: false }
    ]
  },
  // Round 15: the bare-day-list fallback, and day ranges as one span.
  {
    sentence: "Hours: 9am-5pm, Mon-Fri",
    ranges: [{ excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }]
  },
  {
    sentence: "Open 9am-5pm and Saturdays 10am-2pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: true },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "Open 9am-5pm; Mon-Fri",
    ranges: [{ excerpt: "9am-5pm", key: "hours", ambiguous: false }]
  },
  // Round 19 (blocker 2): the same bare-open shape joined by
  // "and": the second range keys bare hours, not weekday.
  {
    sentence: "Weekdays 9am-5pm and open 10am-2pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours", ambiguous: false }
    ]
  },
  {
    sentence: "Monday through Friday 9am-5pm",
    ranges: [{ excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }]
  },
  {
    sentence: "Mon to Fri 9am-5pm",
    ranges: [{ excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }]
  },
  {
    sentence: "9am-5pm Monday through Friday",
    ranges: [{ excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }]
  },
  {
    sentence: "Monday and Tuesday 9am-5pm",
    ranges: [{ excerpt: "9am-5pm", key: "hours:monday+tuesday", ambiguous: false }]
  },
  {
    sentence: "9am-5pm Monday and Tuesday",
    ranges: [{ excerpt: "9am-5pm", key: "hours:monday+tuesday", ambiguous: false }]
  },
  {
    sentence: "Mon-Fri 9am-5pm",
    ranges: [{ excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }]
  },
  {
    sentence: "9am-5pm weekdays 10am-2pm Saturdays",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  // Round 16: multi-day sets never fall to bare hours, and the
  // later-day lookup stops at any semicolon after the range.
  {
    sentence: "We open at 9am-5pm daily, Saturdays and Sundays 10am-4pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: true },
      { excerpt: "10am-4pm", key: "hours:weekend", ambiguous: false }
    ]
  },
  {
    sentence: "Open 9am-5pm",
    ranges: [{ excerpt: "9am-5pm", key: "hours", ambiguous: false }]
  },
  {
    sentence: "Sat and Sun 10am-2pm",
    ranges: [{ excerpt: "10am-2pm", key: "hours:weekend", ambiguous: false }]
  },
  {
    sentence: "Monday and Tuesday 10am-2pm",
    ranges: [{ excerpt: "10am-2pm", key: "hours:monday+tuesday", ambiguous: false }]
  },
  {
    sentence: "Monday and Tuesday, 9am-5pm",
    ranges: [{ excerpt: "9am-5pm", key: "hours:monday+tuesday", ambiguous: false }]
  },
  {
    sentence: "Open 9am-5pm; call first, Mon-Fri",
    ranges: [{ excerpt: "9am-5pm", key: "hours", ambiguous: false }]
  },
  {
    sentence: "Monday through Saturday 9am-5pm",
    ranges: [
      {
        excerpt: "9am-5pm",
        key: "hours:monday+tuesday+wednesday+thursday+friday+saturday",
        ambiguous: false
      }
    ]
  },
  {
    sentence: "Tuesday-Thursday 9am-5pm",
    ranges: [
      {
        excerpt: "9am-5pm",
        key: "hours:tuesday+wednesday+thursday",
        ambiguous: false
      }
    ]
  },
  {
    sentence: "Open 7am-7pm, except Sundays 10am-2pm",
    ranges: [
      { excerpt: "7am-7pm", key: "hours", ambiguous: true },
      { excerpt: "10am-2pm", key: "hours:sunday", ambiguous: false }
    ]
  },
  {
    sentence: "Mon to Fri 8am-6pm, Sat 9am-1pm, closed Sunday",
    ranges: [
      { excerpt: "8am-6pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "9am-1pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  // The own-segment fallback: a range whose segment names a day but
  // puts it beside another range still takes the segment's day, so
  // detection agrees with the rewrite classifier.
  // Round 19 (blocker 2): one segment states two values for one
  // key, so the sentence emits no hours fact at all. The ranges
  // still bind Saturday; detection drops the sentence because the
  // key carries two values.
  {
    sentence: "Saturdays 9am-5pm 10am-2pm",
    suppressed: true,
    ranges: [
      { excerpt: "9am-5pm", key: "hours:saturday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "9am-5pm 10am-2pm Saturdays",
    suppressed: true,
    ranges: [
      { excerpt: "9am-5pm", key: "hours:saturday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  // Round 17 (item 1): a day range expands to every day in it,
  // wrapping past Sunday. Two days joined by "and" stay two days,
  // not a range.
  {
    sentence: "Sunday through Thursday 9am-5pm",
    ranges: [
      {
        excerpt: "9am-5pm",
        key: "hours:monday+tuesday+wednesday+thursday+sunday",
        ambiguous: false
      }
    ]
  },
  {
    sentence: "Fri-Sun 9am-5pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:friday+saturday+sunday", ambiguous: false }
    ]
  },
  {
    sentence: "Tue-Sun 9am-5pm",
    ranges: [
      {
        excerpt: "9am-5pm",
        key: "hours:tuesday+wednesday+thursday+friday+saturday+sunday",
        ambiguous: false
      }
    ]
  },
  {
    sentence: "Monday and Saturday 9am-5pm",
    ranges: [{ excerpt: "9am-5pm", key: "hours:monday+saturday", ambiguous: false }]
  },
  {
    sentence: "Wednesday 9am-5pm",
    ranges: [{ excerpt: "9am-5pm", key: "hours:wednesday", ambiguous: false }]
  },
  {
    sentence: "Tuesday through Thursday 10am-2pm",
    ranges: [
      { excerpt: "10am-2pm", key: "hours:tuesday+wednesday+thursday", ambiguous: false }
    ]
  },
  // Round 17 (item 2): a group-word sentence is not a single-day
  // sentence. "Weekends" states weekend hours, not Saturday hours,
  // so a Saturday confirm rewrites only the Saturday sentence.
  {
    sentence: "Weekends 9am-5pm. Saturday 9am-5pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekend", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "Weekdays 9am-5pm. Monday 9am-5pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours:monday", ambiguous: false }
    ]
  },
  // Round 17 (item 3): an ambiguous range with a day set gets a key
  // no confirm can resolve, so detection emits no fact for it.
  {
    sentence: "Weekdays, 9am-5pm, Saturday.",
    ranges: [
      {
        excerpt: "9am-5pm",
        key: "hours:monday+tuesday+wednesday+thursday+friday+saturday",
        ambiguous: true,
        skipped: true
      }
    ]
  },
  {
    sentence: "Open Monday, 9am-5pm, Sat.",
    ranges: [
      {
        excerpt: "9am-5pm",
        key: "hours:monday+saturday",
        ambiguous: true,
        skipped: true
      }
    ]
  },
  // Round 17 (non-blocking): a day list continues across comma,
  // "&", and "and" boundaries, so every day in the list binds the
  // range, not just the one beside it.
  {
    sentence: "Mon, Wed & Fri 9am-5pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:monday+wednesday+friday", ambiguous: false }
    ]
  },
  {
    sentence: "Open 9am-5pm Monday, Wednesday, and Friday.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:monday+wednesday+friday", ambiguous: false }
    ]
  },
  // Round 18 (item 1): a day after except, excluding, closed, or
  // "not on" never binds the range before it, with or without a
  // comma: the range is plain hours, like the comma form. The
  // exception's own hours still bind the day that follows the
  // marker, and the second sources below are the other side of the
  // false conflict the no-comma form used to raise.
  {
    sentence: "Open 9am-5pm except Sundays",
    ranges: [{ excerpt: "9am-5pm", key: "hours", ambiguous: true }]
  },
  {
    sentence: "Open 9am-5pm (closed Sundays)",
    ranges: [{ excerpt: "9am-5pm", key: "hours", ambiguous: true }]
  },
  {
    sentence: "Open 9am-5pm but closed Sundays",
    ranges: [{ excerpt: "9am-5pm", key: "hours", ambiguous: true }]
  },
  {
    sentence: "We are open 9am-5pm except on Saturdays",
    ranges: [{ excerpt: "9am-5pm", key: "hours", ambiguous: true }]
  },
  {
    sentence: "Open 9am-5pm excluding Sundays",
    ranges: [{ excerpt: "9am-5pm", key: "hours", ambiguous: true }]
  },
  {
    sentence: "Open 9am-5pm not on Sundays",
    ranges: [{ excerpt: "9am-5pm", key: "hours", ambiguous: true }]
  },
  {
    sentence: "We are open 9am-5pm except Sundays",
    ranges: [{ excerpt: "9am-5pm", key: "hours", ambiguous: true }]
  },
  {
    sentence: "Open 9am-5pm except on Sunday",
    ranges: [{ excerpt: "9am-5pm", key: "hours", ambiguous: true }]
  },
  {
    sentence: "Sundays 10am-2pm",
    ranges: [{ excerpt: "10am-2pm", key: "hours:sunday", ambiguous: false }]
  },
  {
    sentence: "Saturday 10am-2pm",
    ranges: [{ excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }]
  },
  {
    sentence: "Open 9am-5pm except Sundays 10am-2pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: true },
      { excerpt: "10am-2pm", key: "hours:sunday", ambiguous: false }
    ]
  },
  // Round 18 (item 3): a weekend sentence states weekend hours, so
  // it keys weekend on its own; the redaction still hides it for
  // Saturday, because its bound days overlap the Saturday set.
  {
    sentence: "Weekends 9am-5pm",
    ranges: [{ excerpt: "9am-5pm", key: "hours:weekend", ambiguous: false }]
  },
  // Round 19 (blocker 4): the Fridays part keys friday, not the
  // whole weekday set. "Weekdays" before the except marker must not
  // bind the range after it, and the plural "Fridays" must
  // canonicalize to friday, not leak as "fridays" into the key.
  {
    sentence: "Weekdays 8am-6pm except Fridays 8am-2pm",
    ranges: [
      { excerpt: "8am-6pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "8am-2pm", key: "hours:friday", ambiguous: false }
    ]
  },
  // Round 20 (item 1): the narrowed suppression. Two days sharing
  // the same hours is an ordinary sentence: each occurrence sits
  // inside its own day segment and keeps its fact. Round 19
  // dropped all of these, because the same excerpt bound to two
  // day sets; the sentence is suppressed only when the excerpt
  // also appears with no day, or an unclear day.
  {
    sentence: "Mon-Fri 9am-5pm, Sat 9am-5pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "Monday-Friday 8am-5pm, Saturday 8am-5pm",
    ranges: [
      { excerpt: "8am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "8am-5pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "Weekdays 8am-6pm, weekends 8am-6pm",
    ranges: [
      { excerpt: "8am-6pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "8am-6pm", key: "hours:weekend", ambiguous: false }
    ]
  },
  {
    sentence: "Weekdays 9am-5pm and Saturdays 9am-5pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "Open Mon-Sat 9am-5pm, Sun 9am-5pm",
    ranges: [
      {
        excerpt: "9am-5pm",
        key: "hours:monday+tuesday+wednesday+thursday+friday+saturday",
        ambiguous: false
      },
      { excerpt: "9am-5pm", key: "hours:sunday", ambiguous: false }
    ]
  },
  {
    sentence: "Sundays 11am-3pm, Saturdays 11am-3pm",
    ranges: [
      { excerpt: "11am-3pm", key: "hours:sunday", ambiguous: false },
      { excerpt: "11am-3pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "Mon 9am-5pm, Tue 9am-5pm, Wed 9am-5pm, Thu 9am-5pm, Fri 9am-5pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:monday", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours:tuesday", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours:wednesday", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours:thursday", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours:friday", ambiguous: false }
    ]
  },
  {
    sentence: "Mon-Thu 9am-5pm, Fri 9am-5pm, Sat 10am-2pm",
    ranges: [
      {
        excerpt: "9am-5pm",
        key: "hours:monday+tuesday+wednesday+thursday",
        ambiguous: false
      },
      { excerpt: "9am-5pm", key: "hours:friday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  // Round 20 (item 2): a segment naming something other than a
  // day ("holidays", "lunch", "dinner", "by appointment") states
  // no day's hours: only that range is skipped, and it never
  // inherits a neighbouring day. The weekday and Saturday facts
  // are kept. The r10 resolve test still passes with the same
  // expected output: the weekday confirm leaves the holidays
  // range alone.
  {
    sentence: "Mon-Fri 9am-5pm, Sat 10am-2pm, holidays 9am-5pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  // Round 20 (item 4): "|" is a segment separator like ";", so a
  // pipe-separated list never binds one range to every day in the
  // sentence. A day after a pipe does not bind a day-less range
  // before it, just as after a semicolon.
  {
    sentence: "Mon: 9am-5pm | Tue: 9am-5pm | Sat: 10am-2pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:monday", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours:tuesday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  // Round 21 (blocker 2): a bare day list right after a pipe and
  // after a day-less range leaves the binding unclear (round 19
  // gave the weekday, round 20 gave plain hours), so the sentence
  // is dropped instead of emitting either reading.
  {
    sentence: "Open 9am-5pm | Mon-Fri",
    ranges: [{ excerpt: "9am-5pm", key: "hours", ambiguous: false }],
    suppressed: true
  },
  // Round 21 (blocker 1): the same excerpt tied to two overlapping
  // day sets where one contains the other is a stuck shape: a
  // confirm for the inner day fails at the wider occurrence, so
  // the sentence emits no hours fact at all. Separate day sets
  // with the same hours (see the row above the round 18 block)
  // keep emitting.
  {
    sentence: "Weekdays 9am-5pm, Monday 9am-5pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours:monday", ambiguous: false }
    ],
    suppressed: true
  },
  {
    sentence: "Mon-Fri 9am-5pm, Fri 9am-5pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours:friday", ambiguous: false }
    ],
    suppressed: true
  },
  {
    sentence: "Mon-Sat 9am-5pm, Saturday 9am-5pm",
    ranges: [
      {
        excerpt: "9am-5pm",
        key: "hours:monday+tuesday+wednesday+thursday+friday+saturday",
        ambiguous: false
      },
      { excerpt: "9am-5pm", key: "hours:saturday", ambiguous: false }
    ],
    suppressed: true
  },
  {
    sentence: "Weekends 10am-4pm, Sunday 10am-4pm",
    ranges: [
      { excerpt: "10am-4pm", key: "hours:weekend", ambiguous: false },
      { excerpt: "10am-4pm", key: "hours:sunday", ambiguous: false }
    ],
    suppressed: true
  },
  // Round 21 (blocker 2): a bare day list must never merge with the
  // next segment's day into a combined key, whether the separator
  // is a pipe or a comma; where the day-less range leaves the
  // binding unclear the sentence is dropped.
  {
    sentence: "Open 9am-5pm | Mon-Fri | Sat 10am-2pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ],
    suppressed: true
  },
  {
    sentence: "9am-5pm | Mon-Fri, Sat 10am-2pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ],
    suppressed: true
  },
  {
    sentence: "Open 9am-5pm, Mon-Fri | Sat 10am-2pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  // Round 21 (blocker 3): the same rule without a pipe: a trailing
  // bare day list must never merge with the next segment's day, so
  // the Saturday range keys Saturday and the weekday range keeps
  // its weekday key from the later bare list.
  {
    sentence: "Open 9am-5pm, Mon-Fri, Sat 10am-2pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  // Round 21 (blocker 4): a range whose own segment names a
  // non-day qualifier (lunch, dinner, brunch, happy hour, phones,
  // kitchen, holidays, by appointment) is skipped even when that
  // segment also names a day, and it never becomes plain hours.
  {
    sentence: "Mon-Fri lunch 11am-2pm, dinner 5pm-9pm",
    ranges: [
      { excerpt: "11am-2pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "5pm-9pm", key: "hours", ambiguous: false, skipped: true }
    ],
    suppressed: true
  },
  {
    sentence: "Weekdays 9am-5pm, happy hour 4pm-6pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "4pm-6pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Mon-Fri 9am-5pm, phones 8am-6pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "8am-6pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  // Round 22 (part 1): a plain-hours confirm must never rewrite a
  // skipped range that shares the excerpt: the first range states
  // plain hours and the holidays range is skipped, so a confirm
  // rewrites only the first occurrence.
  {
    sentence: "Open 9am-5pm, holidays 9am-5pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  // Round 22 (part 1): the weekday confirm rewrites the weekday
  // range and leaves the skipped lunch range byte-identical.
  {
    sentence: "Mon-Fri 9am-5pm, closed for lunch 12pm-1pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "12pm-1pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  // Round 22 (part 2): "except holidays" is an exclusion that keeps
  // the range's own day binding, the same way ", closed holidays"
  // already works. Only a range that is holidays' own hours is
  // skipped.
  {
    sentence: "Mon-Fri 9am-5pm except holidays",
    ranges: [{ excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }]
  },
  {
    sentence: "Fridays 8am-2pm except holidays",
    ranges: [{ excerpt: "8am-2pm", key: "hours:friday", ambiguous: false }]
  },
  {
    sentence: "Mon-Fri 9am-5pm except major holidays, Sat 10am-2pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "Open 9am-5pm except holidays",
    ranges: [{ excerpt: "9am-5pm", key: "hours", ambiguous: false }]
  },
  {
    sentence: "We are open 9am-5pm except on holidays",
    ranges: [{ excerpt: "9am-5pm", key: "hours", ambiguous: false }]
  },
  {
    sentence: "Mon-Fri 9am-5pm, holidays 9am-5pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "9am-5pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  // Round 22 (part 2): amenity ranges are skipped like the other
  // non-day qualifiers: the pool hours never become plain hours.
  {
    sentence: "Front desk 24 hours, pool 8am-8pm",
    suppressed: true,
    ranges: [{ excerpt: "8am-8pm", key: "hours", ambiguous: false, skipped: true }]
  },
  // Round 22 (part 2): a label after a range in its own segment
  // names that range, up to the next range: "lunch" after the
  // first range skips it just as "lunch" before the second range
  // skips that one, so the sentence states no day's hours.
  {
    sentence: "Open 9am-5pm lunch 12pm-1pm",
    suppressed: true,
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "12pm-1pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  // Round 22 (part 2): a label past the next range belongs to
  // that later range, not to the range before it: only the lunch
  // range is skipped, and the first range still states plain
  // hours.
  {
    sentence: "Open 9am-5pm 10am-2pm lunch",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  // Round 23 (item 1): a bare day list after a range that already
  // names its own day belongs to the next range, not the earlier
  // one. Monday binds the first range, so Tue and Wed state the
  // second range's hours; a confirm on them must leave Monday's
  // hours byte-identical.
  {
    sentence: "Mon 9am-5pm, Tue, Wed 10am-2pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:monday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:tuesday+wednesday", ambiguous: false }
    ]
  },
  {
    sentence: "Mon-Fri 9am-5pm, Sat, Sun 10am-2pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:weekend", ambiguous: false }
    ]
  },
  {
    sentence: "Tue, Wed, Thu 9am-5pm, Fri, Sat 10am-2pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:tuesday+wednesday+thursday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:friday+saturday", ambiguous: false }
    ]
  },
  // Round 23 (item 1): the list after the range is one list
  // headed by the day beside the range ("Monday, Wednesday,
  // Friday"), so it all belongs to the first range and Saturday
  // keeps its own hours.
  {
    sentence: "Open 9am-5pm Monday, Wednesday, Friday, Sat 10am-2pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:monday+wednesday+friday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  // Round 23 (item 2): gym, spa, pool, and delivery switch off
  // hours only when they label a secondary range next to the main
  // business hours. A sentence whose only hours are the amenity's
  // still states them.
  {
    sentence: "Gym open 5am-11pm daily",
    ranges: [{ excerpt: "5am-11pm", key: "hours", ambiguous: false }]
  },
  {
    sentence: "The gym is open Mon-Fri 5am-11pm",
    ranges: [{ excerpt: "5am-11pm", key: "hours:weekday", ambiguous: false }]
  },
  {
    sentence: "Our spa is open Mon-Fri 9am-5pm",
    ranges: [{ excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }]
  },
  {
    sentence: "Spa hours: Tue-Sat 10am-6pm",
    ranges: [
      {
        excerpt: "10am-6pm",
        key: "hours:tuesday+wednesday+thursday+friday+saturday",
        ambiguous: false
      }
    ]
  },
  {
    sentence: "Our gym hours are Mon-Fri 5am-10pm, Sat-Sun 7am-7pm",
    ranges: [
      { excerpt: "5am-10pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "7am-7pm", key: "hours:weekend", ambiguous: false }
    ]
  },
  {
    sentence: "Delivery available Mon-Fri 9am-5pm",
    ranges: [{ excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }]
  },
  {
    sentence: "Pool open Mon-Sun 8am-8pm",
    ranges: [
      {
        excerpt: "8am-8pm",
        key: "hours:monday+tuesday+wednesday+thursday+friday+saturday+sunday",
        ambiguous: false
      }
    ]
  },
  // Round 23 (item 3): a leading label applies only to the next
  // range. "lunch" labels 12pm-1pm, so that range is skipped and
  // the Mon-Fri range still states the weekday hours.
  {
    sentence: "lunch 12pm-1pm Mon-Fri 9am-5pm",
    ranges: [
      { excerpt: "12pm-1pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }
    ]
  },
  // Round 24: the backward list walk ends at a segment stating no
  // hours ("holidays"), so the walk reports no next range and the
  // day list before the range still binds to it: "holidays, Mon,
  // Tue 9am-5pm" states Monday and Tuesday hours.
  {
    sentence: "holidays, Mon, Tue 9am-5pm",
    ranges: [{ excerpt: "9am-5pm", key: "hours:monday+tuesday", ambiguous: false }]
  },
  // Round 23 (item 2, lupe follow-up): unlabeled main hours count
  // too. "Open 9am-5pm" and "Mon-Fri 9am-5pm" state the main
  // business hours with no naming word, so the gym range next to
  // them is secondary and skipped; the main range still emits.
  {
    sentence: "Open 9am-5pm; gym 5am-10pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "5am-10pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Mon-Fri 9am-5pm, gym 5am-10pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "5am-10pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  // Round 25 (item 1, lupe 688N3h): the amenity main-hours check is
  // source level, not sentence level. Main hours stated in another
  // sentence still make the amenity range secondary, so only the
  // main range emits and the source never conflicts with itself.
  {
    sentence: "Open 9am-5pm. Gym 5am-11pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "5am-11pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Hours: 9am-5pm.\nDelivery: 11am-9pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "11am-9pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "We are open 9am-5pm. The pool is open 7am-9pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "7am-9pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Mon-Fri 9am-5pm.\nPool 8am-8pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "8am-8pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "- Mon-Fri: 9am-5pm\n- Pool: 8am-8pm",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "8am-8pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  // Round 25 (item 1, keep as is): a lone amenity label with no
  // main hours anywhere still states the hours: "Open 9am-5pm for
  // delivery." is plain hours, not delivery hours.
  {
    sentence: "Open 9am-5pm for delivery.",
    ranges: [{ excerpt: "9am-5pm", key: "hours", ambiguous: false }]
  },
  // Round 25 (item 2): a segment led by "open", "hours", or "we're
  // open" states main hours and is never a bare continuation, so
  // the amenity range before it is skipped. A day-less amenity
  // range followed by a range that names days is not a continuation
  // either, so it fails closed the same way.
  {
    sentence: "Delivery 11am-9pm, open Mon-Fri 9am-5pm.",
    ranges: [
      { excerpt: "11am-9pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }
    ]
  },
  {
    sentence: "Spa 10am-6pm, open Mon-Sat 9am-5pm.",
    ranges: [
      { excerpt: "10am-6pm", key: "hours", ambiguous: false, skipped: true },
      {
        excerpt: "9am-5pm",
        key: "hours:monday+tuesday+wednesday+thursday+friday+saturday",
        ambiguous: false
      }
    ]
  },
  {
    sentence: "Gym 5am-11pm, Mon-Fri 9am-5pm.",
    ranges: [
      { excerpt: "5am-11pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }
    ]
  },
  // Round 25 (item 3): a range alone in its own segment takes a day
  // list whole or not at all. The list before a range continues
  // across its comma run, and a list after a range stops at the
  // segment stating the next range's hours.
  {
    sentence: "Mon, Tue 9am-5pm, Wed, Thu, 10am-2pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:monday+tuesday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:wednesday+thursday", ambiguous: false }
    ]
  },
  {
    sentence: "Mon-Fri, 9am-5pm, Sat, Sun, 10am-2pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:weekend", ambiguous: false }
    ]
  },
  {
    sentence: "9am-5pm Mon, Tue, 10am-2pm Sat.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:monday+tuesday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "Open 9am-5pm, Mon-Fri, and 10am-2pm, Sat.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      {
        excerpt: "10am-2pm",
        key: "hours:monday+tuesday+wednesday+thursday+friday+saturday",
        ambiguous: true,
        skipped: true
      }
    ]
  },
  {
    sentence: "9am-5pm, Mon-Fri, 10am-2pm, Sat.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      {
        excerpt: "10am-2pm",
        key: "hours:monday+tuesday+wednesday+thursday+friday+saturday",
        ambiguous: true,
        skipped: true
      }
    ]
  },
  // Round 25 (item 3): a semicolon ends the backward list walk, so
  // the range takes only the list on its own side of it.
  {
    sentence: "Mon, Tue; Wed, Thu, 10am-2pm",
    ranges: [{ excerpt: "10am-2pm", key: "hours:wednesday+thursday", ambiguous: false }]
  },
  // Round 25 (item 3): the backward list walk continues past the
  // filler segment an "and" split leaves behind, so the whole list
  // still binds.
  {
    sentence: "Mon, Tue, Wed, and Thu, 10am-2pm",
    ranges: [
      {
        excerpt: "10am-2pm",
        key: "hours:monday+tuesday+wednesday+thursday",
        ambiguous: false
      }
    ]
  },
  // Round 25 (item 3): a range with a day after its hours in a
  // segment holding two ranges still does not need the list before
  // it, so the first range takes Monday plus Tuesday.
  {
    sentence: "9am-5pm Mon, Tue, 10am-2pm Sat 3pm-4pm Sun",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:monday+tuesday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false },
      { excerpt: "3pm-4pm", key: "hours:sunday", ambiguous: false }
    ]
  },
  // Round 26 (item 4): a bare list before a segment holding two
  // ranges belongs to that segment's first range, not to the range
  // before it: Friday stays with 11am-1pm, so 10am-2pm keeps
  // Wednesday plus Thursday. Both ranges in the last segment bind
  // Friday with different values, so the sentence is suppressed and
  // emits no hours fact at all.
  {
    sentence: "Mon, Tue 9am-5pm, Wed, Thu, 10am-2pm, Fri, 11am-1pm 2pm-3pm.",
    suppressed: true,
    ranges: [
      { excerpt: "9am-5pm", key: "hours:monday+tuesday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:wednesday+thursday", ambiguous: false },
      { excerpt: "11am-1pm", key: "hours:friday", ambiguous: false },
      { excerpt: "2pm-3pm", key: "hours:friday", ambiguous: false }
    ]
  },
  // Round 26 (item 4): the mirror image: the first range in the
  // last segment already names Saturday, so it does not need the
  // Friday list and the list falls back to 10am-2pm. Its earlier
  // days (Wednesday, Thursday) and its later day (Friday) differ,
  // so the binding is ambiguous and detection skips it. Both ranges
  // in the last segment bind Saturday with different values, so the
  // sentence is suppressed and emits no hours fact at all.
  {
    sentence: "Mon, Tue 9am-5pm, Wed, Thu, 10am-2pm, Fri, 11am-1pm Sat 2pm-3pm.",
    suppressed: true,
    ranges: [
      { excerpt: "9am-5pm", key: "hours:monday+tuesday", ambiguous: false },
      {
        excerpt: "10am-2pm",
        key: "hours:wednesday+thursday+friday",
        ambiguous: true,
        skipped: true
      },
      { excerpt: "11am-1pm", key: "hours:saturday", ambiguous: false },
      { excerpt: "2pm-3pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  // Round 26 (item 2): an amenity-labeled range counts as business
  // hours only when the source states no other hours range outside
  // its own bare continuations. Two amenity sentences with no main
  // hours never state the business hours, so neither emits a fact
  // and the source never conflicts with itself.
  {
    sentence: "Gym 5am-11pm.\nSpa 10am-6pm.",
    ranges: [
      { excerpt: "5am-11pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "10am-6pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Our gym is open 5am-11pm. Our spa is open 10am-6pm.",
    ranges: [
      { excerpt: "5am-11pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "10am-6pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  // Round 26 (item 2): the same two amenities in one sentence state
  // two amenities' hours, not one amenity's restated hours, so the
  // spa range is not the gym range's bare continuation and neither
  // emits a fact.
  {
    sentence: "Gym 5am-11pm, Spa 10am-6pm.",
    ranges: [
      { excerpt: "5am-11pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "10am-6pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  // Round 26 (item 3): when main hours are stated elsewhere, every
  // range in an amenity-led sentence or comma run is secondary,
  // including its continuations, so only the main fact emits.
  {
    sentence: "Open 9am-5pm. Our gym hours are Mon-Fri 5am-10pm, Sat-Sun 7am-7pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "5am-10pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "7am-7pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Open 9am-5pm; our gym hours are Mon-Fri 5am-10pm, Sat-Sun 7am-7pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "5am-10pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "7am-7pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Open 9am-5pm. Gym 5am-11pm, Sat-Sun 7am-7pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "5am-11pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "7am-7pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Mon-Fri 9am-5pm. Pool Mon-Fri 8am-8pm, Sat 9am-1pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "8am-8pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-1pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  // Round 26 (item 4): a list headed by an earlier range's hours
  // belongs to that range whole, and a day-less range after the
  // list is ambiguous instead of taking the list's tail. Never a
  // partial list: a Monday confirm fails at the whole-list range
  // instead of rewriting the list's head alone.
  {
    sentence: "Open 9am-5pm Monday, Wednesday, Friday, 10am-2pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:monday+wednesday+friday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours", ambiguous: true }
    ]
  },
  {
    sentence: "Open 9am-5pm Mon, Tue, Wed, 10am-2pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:monday+tuesday+wednesday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours", ambiguous: true }
    ]
  },
  // Round 26 (item 4): the backward list walk still takes the whole
  // list when the segment before it states no hours at all, so the
  // headed-list rule only fires where a range heads the list.
  {
    sentence: "call first, Mon, Tue, Wed, 10am-2pm.",
    ranges: [
      { excerpt: "10am-2pm", key: "hours:monday+tuesday+wednesday", ambiguous: false }
    ]
  },
  // Round 26 (item 4, keep as is): a list split by a range that
  // names its own day keeps both bindings.
  {
    sentence: "9am-5pm Mon, Tue, Wed, 10am-2pm Thu, Fri.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:monday+tuesday+wednesday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:thursday+friday", ambiguous: false }
    ]
  },
  // Round 27 (item 2, Bugbot 69AKVa): a segment stating main hours
  // is never an amenity continuation, so the amenity-led comma-run
  // walk stops there: the main-hours range after the amenity range
  // binds its own days, and the Saturday range after it binds
  // Saturday, instead of the whole run collapsing to Saturday only.
  {
    sentence: "Delivery 11am-9pm, open Mon-Fri 9am-5pm. Sat 10am-2pm.",
    ranges: [
      { excerpt: "11am-9pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "Delivery 11am-9pm, we are open Mon-Fri 9am-5pm. Sat 10am-2pm.",
    ranges: [
      { excerpt: "11am-9pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "Pool 8am-8pm, hours 9am-5pm. Sat 10am-2pm.",
    ranges: [
      { excerpt: "8am-8pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  // Round 27 (item 2, keep green): a semicolon already ends the run,
  // so the spa range is not the open range's continuation either.
  {
    sentence: "Spa 10am-6pm; open Mon-Fri 9am-5pm. Sat 10am-2pm.",
    ranges: [
      { excerpt: "10am-6pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  // Round 27 (item 2): a segment naming something other than an
  // amenity ("office") states main hours too, so the walk stops
  // there as well: the office range is bare hours, ambiguous for
  // Saturday, and the Saturday range after it binds Saturday.
  {
    sentence: "Gym 5am-11pm, office 9am-5pm, Sat 10am-2pm.",
    ranges: [
      { excerpt: "5am-11pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours", ambiguous: true },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  // Round 28 (item 1, Bugbot 69BtYH): the amenity-led comma-run
  // walk checks the amenity label before any main-hours stop, and
  // an open/hours lead counts only when followed directly by a
  // time range, a day word or day range, "daily", or "every day".
  // A verb after the amenity ("Gym opens", "Pool available",
  // "Gym staffed", "Spa runs") is still the amenity's hours, and
  // "open late Fri" / "hours vary Sat" are continuation fragments,
  // not fresh statements of main hours.
  {
    sentence: "Open 9am-5pm. Gym opens 5am-11pm, Sat-Sun 7am-7pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "5am-11pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "7am-7pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Open 9am-5pm. Pool available 8am-8pm, Sat 9am-1pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "8am-8pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-1pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Mon-Fri 9am-5pm. Pool available Mon-Fri 8am-8pm, Sat 9am-1pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "8am-8pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-1pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Mon-Fri 9am-5pm. Gym staffed 5am-11pm, Sat-Sun 7am-7pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "5am-11pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "7am-7pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Open 9am-5pm. Spa runs 10am-6pm, Sat 9am-1pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "10am-6pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-1pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Open 9am-5pm. The gym is available 5am-11pm, Sat-Sun 7am-7pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "5am-11pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "7am-7pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Open 9am-5pm. Gym 5am-11pm, open late Fri 5am-1am.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "5am-11pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "5am-1am", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Open 9am-5pm. Gym 5am-11pm, hours vary Sat 7am-7pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "5am-11pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "7am-7pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  // Round 28 (keep green): the office row names its own days, the
  // we're-open lead still qualifies, the comma spa row still splits
  // weekday and Saturday, "Pool open" still reads as the pool's
  // hours, "open 9am-5pm" after the gym still states plain hours,
  // and "open weekends" keys the weekend.
  {
    sentence: "Gym 5am-11pm, office Mon-Fri 9am-5pm. Sat 10am-2pm.",
    ranges: [
      { excerpt: "5am-11pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "Delivery 11am-9pm, we're open Mon-Fri 9am-5pm. Sat 10am-2pm.",
    ranges: [
      { excerpt: "11am-9pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "Spa 10am-6pm, open Mon-Fri 9am-5pm, Sat 10am-2pm.",
    ranges: [
      { excerpt: "10am-6pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "Open 9am-5pm. Pool open 8am-8pm, Sat-Sun 9am-6pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "8am-8pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-6pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Gym 5am-11pm, open 9am-5pm.",
    ranges: [
      { excerpt: "5am-11pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours", ambiguous: false }
    ]
  },
  {
    sentence: "Pool 8am-8pm, open weekends 9am-6pm.",
    ranges: [
      { excerpt: "8am-8pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-6pm", key: "hours:weekend", ambiguous: false }
    ]
  },
  // Round 29 (item 1, Bugbot 69CI73): the open/hours lead may be
  // followed by a short run of connector words ("are", "is",
  // "from", "our", "the", "all", "N days" with an optional "a
  // week") before the time range or day. The three repro rows
  // dropped their main hours on 8a3fe2287: the Saturday sentence
  // arms the amenity-led walk, which reached the pool and marked
  // the business hours skipped.
  {
    sentence: "Pool 8am-8pm, hours are Mon-Fri 9am-5pm. Sat 10am-2pm.",
    ranges: [
      { excerpt: "8am-8pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "Pool 8am-8pm, open from 9am-5pm. Sat 10am-2pm.",
    ranges: [
      { excerpt: "8am-8pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  {
    sentence: "Pool 8am-8pm, we are open 7 days 9am-5pm. Sat 10am-2pm.",
    ranges: [
      { excerpt: "8am-8pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "10am-2pm", key: "hours:saturday", ambiguous: false }
    ]
  },
  // Round 29 (keep green): the round 28 loose leads still do not
  // state main hours ("open late Fri", "hours vary Sat"), the
  // amenity verbs still bind the amenity ("Pool open", "Gym open
  // daily"), and "Hours vary." states nothing on its own.
  {
    sentence: "Open 9am-5pm. Pool open Mon-Fri 8am-8pm, Sat 9am-1pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "8am-8pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-1pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Open 9am-5pm. Gym open daily 5am-11pm, Sat 7am-7pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "5am-11pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "7am-7pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Open daily 9am-5pm. Pool open Sat 9am-1pm.",
    ranges: [
      { excerpt: "9am-5pm", key: "hours", ambiguous: false },
      { excerpt: "9am-1pm", key: "hours", ambiguous: false, skipped: true }
    ]
  },
  {
    sentence: "Hours vary. Open Mon-Fri 9am-5pm.",
    ranges: [{ excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }]
  },
  // Round 29 (new phrasings): the connector words keep the main
  // hours, with the range binding the day or plain hours as the
  // lead states it.
  {
    sentence: "Gym 5am-11pm, hours are 9am-5pm.",
    ranges: [
      { excerpt: "5am-11pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours", ambiguous: false }
    ]
  },
  {
    sentence: "Delivery 11am-9pm, we are open from Mon-Fri 9am-5pm.",
    ranges: [
      { excerpt: "11am-9pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }
    ]
  },
  {
    sentence: "Pool 8am-8pm, our hours: Mon-Fri 9am-5pm.",
    ranges: [
      { excerpt: "8am-8pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours:weekday", ambiguous: false }
    ]
  },
  {
    sentence: "Pool 8am-8pm, open: 9am-5pm.",
    ranges: [
      { excerpt: "8am-8pm", key: "hours", ambiguous: false, skipped: true },
      { excerpt: "9am-5pm", key: "hours", ambiguous: false }
    ]
  }
];
