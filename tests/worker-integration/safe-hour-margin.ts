/**
 * Hour-boundary guard for itests that build a fixed 1h window from the
 * current hour in a zone (see the locked quiet-hours gate test in
 * ai-flow-worker.itest.ts): if the clock in `timeZone` is within
 * `marginMinutes` of the next hour, wait until 5 seconds past that hour,
 * then return. A window built after the wait cannot straddle the rollover.
 * When the clock is safely inside the hour, returns immediately and
 * schedules no timer.
 */
export async function awaitSafeHourMargin(
  timeZone: string,
  marginMinutes = 2
): Promise<void> {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23"
  }).formatToParts(new Date());
  const get = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value ?? 0);
  const minute = get("minute");
  if (minute < 60 - marginMinutes) return;
  const msToNextHour = ((60 - minute) * 60 - get("second")) * 1000;
  await new Promise((resolve) => setTimeout(resolve, msToNextHour + 5000));
}

/**
 * The longest awaitSafeHourMargin can wait for a margin: the clock at
 * `marginMinutes` before the hour, on the second, waits the whole margin
 * plus the 5 s pad, so margin * 60_000 + 5_000. The locked-gate itest
 * gives itself a timeout above this plus a run budget (see
 * tests/safe-hour-margin.test.ts); the default margin waits at most
 * 125_000 ms.
 */
export function SAFE_HOUR_MAX_WAIT_MS(marginMinutes = 2): number {
  return marginMinutes * 60_000 + 5_000;
}
