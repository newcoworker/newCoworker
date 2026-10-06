/**
 * A free/busy read, and whether it is the WHOLE answer.
 *
 * `complete: false` means paging was cut short, or a selected account's
 * calendar could not be read, so `busy` is a real but partial list:
 * everything in it is genuinely busy, and there is more that was not read.
 * That distinction has to survive the return, because the two kinds of
 * caller need opposite things from it and neither answer is safe for both.
 *
 * A caller with no other availability signal (the `calendar_find_slots` tool,
 * waitlist fill) must REFUSE an incomplete read. It would otherwise offer a
 * time that only looks free because the event covering it was never read, and
 * unread always reads as free.
 *
 * The public booking page must USE it. There, provider busy is additive on top
 * of the booking ledger and a cached snapshot, and an unreadable provider
 * degrades to those instead of taking the page down. A partial list is strictly
 * more conservative than that degradation, so discarding it would hand out MORE
 * taken slots, not fewer. What it must not do is persist an under-report as
 * last-known-good.
 *
 * The budget is reachable by a real tenant, not just a pathological one: a
 * booking window runs to `max_advance_days + 2` and max_advance_days caps at
 * 60, so a clinic or salon at 20 to 40 appointments a day clears 1000 events
 * inside one window. Raising the budget instead would put twenty-odd sequential
 * Graph round trips in front of a public page load, which is why the answer is
 * to report incompleteness rather than to page harder.
 */
export type WorkspaceBusyRead = {
  busy: Array<{ start: Date; end: Date }>;
  complete: boolean;
};
