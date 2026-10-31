import { describe, expect, it } from "vitest";
import {
  dripQueuePhrase,
  type DripQueueView
} from "@/lib/ai-flows/drip-queue-phrase";

const WORDS = { today: "today", tomorrow: "tomorrow" };
const NOW = Date.parse("2026-10-31T14:00:00.000Z");

function view(over: Partial<DripQueueView> = {}): DripQueueView {
  return {
    flowId: "flow-1",
    flowName: "Weightloss Champion Text Follow-up",
    queuedCount: 100,
    firstSendAt: "2026-10-31T15:00:00.000Z",
    lastSendAt: "2026-10-31T16:39:00.000Z",
    timeZone: "America/Toronto",
    estimatedAt: new Date(NOW).toISOString(),
    ...over
  };
}

describe("dripQueuePhrase", () => {
  it("names today on the first send and only the clock on a same-day last send", () => {
    expect(dripQueuePhrase(view(), "en", NOW, WORDS)).toEqual({
      kind: "many",
      count: 100,
      first: "today 11:00 AM ET",
      last: "12:39 PM ET"
    });
  });

  it("uses one sentence when a single send is queued", () => {
    expect(
      dripQueuePhrase(view({ queuedCount: 1, lastSendAt: view().firstSendAt }), "en", NOW, WORDS)
    ).toEqual({ kind: "one", count: 1, when: "today 11:00 AM ET" });
  });

  it("says tomorrow when the last send is the next local day", () => {
    const phrase = dripQueuePhrase(
      view({ queuedCount: 2, lastSendAt: "2026-11-01T16:00:00.000Z" }),
      "en",
      NOW,
      WORDS
    );
    expect(phrase).toEqual({
      kind: "many",
      count: 2,
      first: "today 11:00 AM ET",
      last: "tomorrow 11:00 AM ET"
    });
  });

  it("uses the calendar date when the last send is further out than tomorrow", () => {
    const phrase = dripQueuePhrase(
      view({ queuedCount: 40, lastSendAt: "2026-11-02T16:09:00.000Z" }),
      "en",
      NOW,
      WORDS
    );
    expect(phrase).toMatchObject({
      kind: "many",
      first: "today 11:00 AM ET",
      last: "Mon, Nov 2 11:09 AM ET"
    });
  });

  it("renders Spanish clocks and leaves a bad zone as a UTC clock", () => {
    expect(
      dripQueuePhrase(view(), "es", NOW, { today: "hoy", tomorrow: "mañana" }).kind === "many"
        ? dripQueuePhrase(view(), "es", NOW, { today: "hoy", tomorrow: "mañana" })
        : null
    ).toEqual({
      kind: "many",
      count: 100,
      first: "hoy 11:00 a.m. ET",
      last: "12:39 p.m. ET"
    });
    const broken = dripQueuePhrase(
      view({ timeZone: "Not/AZone" }),
      "en",
      NOW,
      WORDS
    );
    expect(broken).toEqual({
      kind: "many",
      count: 100,
      first: "15:00 UTC",
      last: "16:39 UTC"
    });
  });

  it("keeps an unparseable instant as it was stored", () => {
    expect(dripQueuePhrase(view({ queuedCount: 1, firstSendAt: "nope" }), "en", NOW, WORDS)).toEqual(
      { kind: "one", count: 1, when: "nope" }
    );
    const phrase = dripQueuePhrase(view({ queuedCount: 2, lastSendAt: "nope" }), "en", NOW, WORDS);
    expect(phrase).toMatchObject({ kind: "many", first: "today 11:00 AM ET", last: "nope" });
    expect(
      dripQueuePhrase(view({ queuedCount: 2, firstSendAt: "nope" }), "en", NOW, WORDS)
    ).toMatchObject({ first: "nope" });
  });
});
