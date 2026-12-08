import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The Node dispatcher and its Deno twin have to agree, and NOTHING ELSE IN
 * THIS REPO CAN TELL YOU WHEN THEY DO NOT.
 *
 * `src/lib/notifications/dispatch.ts` and
 * `supabase/functions/notifications/index.ts` are two implementations of the
 * same fan-out. They declare the channel union separately, they read the
 * preferences row with separate column lists, and `tsconfig.json` excludes
 * `supabase/functions` entirely, so the compiler sees only one of them.
 *
 * The failure that motivated this guard, spelled out because it is quiet in
 * every direction: add a channel, wire it into the Node union and the Node
 * preferences reader, and forget the Deno select string. The owner then
 * switches that channel off. Alerts raised through /api/rowboat respect the
 * toggle. Alerts raised through the edge function keep firing forever,
 * because `prefs.<channel>_urgent` came back `undefined` from a select that
 * never asked for it, and the `?? true` default did the rest. There is no
 * error, no log, and the `notifications` table honestly records `sent` for a
 * channel the owner turned off.
 *
 * These assertions are textual on purpose. A Deno file cannot be imported
 * here, so comparing the source is the only mechanism available; crude beats
 * absent when the alternative is a silent double-send.
 */

const ROOT = join(__dirname, "..");

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), "utf8");
}

/** The string literals in a `type X = "a" | "b";` declaration, in order. */
function unionMembers(source: string, declaration: RegExp): string[] {
  const match = source.match(declaration);
  if (!match) throw new Error(`could not find the declaration ${declaration}`);
  return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

/**
 * The columns named in a `.select("a, b, c")` column list that names
 * `anchor`. Matched against whole column names in a comma-separated string
 * rather than the first textual hit: every one of these names also appears
 * in the file as a type field and as a property read, and anchoring on
 * those would silently measure the wrong thing.
 */
function selectColumns(source: string, anchor: string): string[] {
  const lists = [...source.matchAll(/"([^"\n]*)"/g)]
    .map((m) => m[1].split(",").map((c) => c.trim()).filter(Boolean))
    .filter((cols) => cols.length > 1);
  const hit = lists.find((cols) => cols.includes(anchor));
  if (!hit) throw new Error(`could not find a select column list naming ${anchor}`);
  return hit;
}

const NODE_NOTIFICATIONS = read("src/lib/db/notifications.ts");
const NODE_PREFERENCES = read("src/lib/db/notification-preferences.ts");
const DENO_DISPATCH = read("supabase/functions/notifications/index.ts");
const DENO_DIGEST = read("supabase/functions/notifications-digest/index.ts");
const DIGEST_BUILDER = read("supabase/functions/_shared/digest_builder.ts");

const NODE_CHANNELS = unionMembers(
  NODE_NOTIFICATIONS,
  /export type NotificationDeliveryChannel =([^;]+);/
);
const DENO_CHANNELS = unionMembers(DENO_DISPATCH, /\ntype DeliveryChannel =([^;]+);/);

describe("the two dispatchers declare the same channels", () => {
  it("has found a real channel list on both sides", () => {
    // Guards the guard: a rename that made either regex miss would otherwise
    // leave this file comparing two empty arrays and passing forever.
    expect(NODE_CHANNELS.length).toBeGreaterThanOrEqual(5);
    expect(NODE_CHANNELS).toContain("dashboard");
  });

  it("agrees on the channel union, member for member and in the same order", () => {
    expect(DENO_CHANNELS).toEqual(NODE_CHANNELS);
  });

  it("agrees on the delivery status union too", () => {
    const node = unionMembers(NODE_NOTIFICATIONS, /export type NotificationStatus =([^;]+);/);
    const deno = unionMembers(DENO_DISPATCH, /\ntype DeliveryStatus =([^;]+);/);
    expect(deno).toEqual(node);
  });

  it("keeps the database CHECK constraint in step with the union", () => {
    // A channel the code can produce but the constraint rejects turns every
    // send on it into a failed insert, and `notifications` is a residency
    // moved table, so on a residency tenant a rejected row stops the write
    // journal and queues every later write behind it.
    //
    // The LATEST migration that re-adds the constraint is the one in force,
    // found rather than named: pinning a filename here would have made this
    // assertion go stale the first time a channel widened it, which is
    // precisely when it needs to be right.
    const dir = join(ROOT, "supabase/migrations");
    const defining = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort()
      .filter((f) =>
        readFileSync(join(dir, f), "utf8").includes(
          "add constraint notifications_delivery_channel_check"
        )
      );
    expect(defining.length, "no migration defines the delivery_channel CHECK").toBeGreaterThan(0);

    const inForce = readFileSync(join(dir, defining[defining.length - 1]), "utf8");
    const allowed = [...inForce.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    for (const channel of NODE_CHANNELS) {
      expect(
        allowed,
        `${channel} is missing from the delivery_channel CHECK in ${defining[defining.length - 1]}`
      ).toContain(channel);
    }
  });
});

describe("the Deno reader asks for every preference column it honours", () => {
  /**
   * Every per-channel toggle the Node writer can persist. Derived from the
   * update type rather than hand-listed, so a new channel's column is
   * covered the day it is added rather than the day someone remembers to
   * extend this array.
   *
   * Scoped to the `Pick<>` block specifically, not the whole file. A
   * file-wide scan reads PROSE: the doc comment on `push_urgent` explains
   * why there is deliberately no `push_digest`, and a bare token match turned
   * that sentence into a demand that the digest dispatcher select a column
   * which does not exist. A guard must read the declaration, never the
   * commentary about it.
   */
  const nodeToggles = [
    ...(/export type NotificationPreferencesUpdate = Partial<\s*Pick<[\s\S]*?>\s*>;/
      .exec(NODE_PREFERENCES)?.[0] ?? "").matchAll(/"(\w+_(?:urgent|digest))"/g)
  ]
    .map((m) => m[1])
    .filter((name, i, all) => all.indexOf(name) === i)
    .sort();

  it("has found the toggle columns it is meant to be checking", () => {
    expect(nodeToggles).toContain("sms_urgent");
    expect(nodeToggles).toContain("slack_urgent");
    expect(nodeToggles).toContain("email_digest");
  });

  it("selects every *_urgent toggle in the urgent dispatcher", () => {
    const selected = selectColumns(DENO_DISPATCH, "sms_urgent");
    for (const column of nodeToggles.filter((c) => c.endsWith("_urgent"))) {
      expect(
        selected,
        `${column} is honoured by the Node dispatcher but never read by the Deno one, so it silently defaults to ON there`
      ).toContain(column);
    }
  });

  it("selects every *_digest toggle in the digest dispatcher", () => {
    const selected = selectColumns(DENO_DIGEST, "slack_digest");
    for (const column of nodeToggles.filter((c) => c.endsWith("_digest"))) {
      expect(
        selected,
        `${column} is honoured by the Node digest but never read by the Deno one`
      ).toContain(column);
    }
  });
});

describe("both dispatchers actually have a leg for every channel", () => {
  const NODE_DISPATCH = read("src/lib/notifications/dispatch.ts");

  /**
   * Agreeing on the union is not the same as acting on it. A channel declared
   * in both files but wired into only one still means every alert down the
   * other pipeline silently skips it, which looks identical to "that tenant
   * has not connected it".
   */
  it("writes a row for every declared channel, on both sides", () => {
    const nodeLegs = new Set(
      [...NODE_DISPATCH.matchAll(/recordRow\(\s*input\.businessId,\s*"([a-z_]+)"/g)].map(
        (m) => m[1]
      )
    );
    const denoLegs = new Set(
      [
        ...DENO_DISPATCH.matchAll(
          /recordRow\(\s*ctx,\s*record\.business_id,\s*"([a-z_]+)"/g
        )
      ].map((m) => m[1])
    );
    expect(nodeLegs.size, "found no Node legs, so this assertion is vacuous").toBeGreaterThan(1);

    for (const channel of NODE_CHANNELS) {
      expect(nodeLegs.has(channel), `${channel} has no leg in dispatch.ts`).toBe(true);
      expect(
        denoLegs.has(channel),
        `${channel} has no leg in the Deno mirror, so alerts routed through the edge function silently skip it`
      ).toBe(true);
    }
  });

  /**
   * The Deno side cannot do Node crypto, so the channels needing it reach back
   * through an /api/internal route. A renamed or moved route is a 404 that
   * shows up as a bridge failure on every single alert.
   */
  it.each(["slack-send", "whatsapp-send", "push-send", "push-target-state"])(
    "calls /api/internal/%s, and that route exists",
    (bridge) => {
      expect(DENO_DISPATCH).toContain(`/api/internal/${bridge}`);
      expect(() => read(`src/app/api/internal/${bridge}/route.ts`)).not.toThrow();
    }
  );

  /**
   * THE SMS-SUPPRESSION HOLE. Deno used to set pushDeliverable from any live
   * push_subscriptions row (limit 1, no roster check). A leftover HQ view-as
   * device then tripped push_replaces_sms, after which push-send dropped that
   * row and the owner got neither push nor SMS. Eligibility lives in src/lib
   * and cannot be imported here, so the mirror must ask the Node helper.
   *
   * Connected is still derived from a local existence check: a tenant who
   * never subscribed must not collect a phantom skip row when Node is
   * unreachable (worker-integration has no Next app). Deliverable must not
   * follow that same live flag.
   */
  it("does not treat an unfiltered live push row as deliverable", () => {
    expect(DENO_DISPATCH).toContain("/api/internal/push-target-state");
    expect(DENO_DISPATCH).not.toMatch(/pushDeliverable\s*=\s*live/);
    expect(DENO_DISPATCH).not.toMatch(/pushDeliverable\s*=\s*\(pushSubs/);
    expect(DENO_DISPATCH).toMatch(/pushConnected\s*=\s*\(pushSubs/);
  });
});

describe("a push carries the id of the row it is about, on both sides", () => {
  const NODE_DISPATCH = read("src/lib/notifications/dispatch.ts");

  /**
   * Push is the only channel where a tap is a real read receipt, and that
   * rests entirely on one thing: the id the service worker posts back has to
   * name the `notifications` row the push was about. Which means the id must
   * be minted BEFORE the send and reused for the row, in both pipelines.
   *
   * This shipped broken on the Deno side. The edge leg posted no
   * notificationId at all, so a tap on an edge-dispatched alert reported a
   * click bound to nothing: markNotificationRead never fired, the alert
   * stayed unread forever, and the click row landed with a null
   * notification_id. Delivery still worked, the row still said `sent`, and
   * the channel-liveness sweep still counted the tap, so every signal
   * available said the feature was healthy.
   *
   * tests/notifications-dispatch proves the Node half behaviourally. The Deno
   * half cannot be imported here, so this reads the source, which is the same
   * trade the rest of this file makes.
   */

  /** The argument text of a call, scanned with balanced delimiters. */
  function callArgs(source: string, openParenIndex: number): string {
    let depth = 0;
    for (let i = openParenIndex; i < source.length; i += 1) {
      const char = source[i];
      if (char === "(" || char === "[" || char === "{") depth += 1;
      else if (char === ")" || char === "]" || char === "}") {
        depth -= 1;
        if (depth === 0) return source.slice(openParenIndex + 1, i);
      }
    }
    throw new Error("unbalanced call, could not find the closing paren");
  }

  /** The `recordRow(...)` call in this file that writes the SENT push row. */
  function sentPushRecordRowArgs(source: string, label: string): string {
    for (const match of source.matchAll(/recordRow\(/g)) {
      const args = callArgs(source, match.index + "recordRow".length);
      if (/"push"/.test(args) && /"sent"/.test(args)) return args;
    }
    throw new Error(`${label} has no recordRow call writing a sent push row`);
  }

  it.each([
    ["the Node dispatcher", NODE_DISPATCH],
    ["the Deno mirror", DENO_DISPATCH]
  ])("%s sends a notificationId and writes the row under that same id", (label, source) => {
    /**
     * The variable has to be BOTH freshly minted and sent, matched as a pair
     * rather than taken as the first textual hit of either. `notificationId:`
     * alone also matches a type field and the DeliveryResult it builds, and
     * anchoring on those would have made this assertion measure the wrong
     * thing and then fail for the wrong reason.
     */
    const minted = [
      ...source.matchAll(/(?:const|let)\s+(\w+)\s*=\s*(?:crypto\.)?randomUUID\(\)/g)
    ].map((m) => m[1]);
    const sent = [...source.matchAll(/notificationId:\s*(\w+)/g)].map((m) => m[1]);
    const idVar = sent.find((name) => minted.includes(name));

    expect(
      idVar,
      `${label} never sends a freshly minted notificationId with its push, so every tap on one of its alerts records a click bound to no row`
    ).toBeTruthy();

    expect(
      sentPushRecordRowArgs(source, label),
      `${label} sends ${idVar} to the push but does not write the notifications row under it, so the receipt names a row that does not exist`
    ).toContain(idVar);
  });
});

describe("both dispatchers raise the admin alarm when a channel fails", () => {
  const NODE_DISPATCH = read("src/lib/notifications/dispatch.ts");

  /**
   * `alert_delivery_failed` is the row that says "a customer may not have
   * heard us", and it is the only thing that turns a failed send into
   * something a human is told about.
   *
   * The edge pipeline had no such alarm at all. It accumulated an `errors`
   * array, returned it in the HTTP response, and dropped it: the caller is
   * pg_net or a VPS script, and nothing reads what it answers. An alert
   * raised through the edge function that failed on EVERY channel told
   * nobody, while its `notifications` rows sat there honestly recording
   * `failed` on a page no one had a reason to open. Every signal available
   * said the alert had been handled.
   */
  it.each([
    ["the Node dispatcher", NODE_DISPATCH],
    ["the Deno mirror", DENO_DISPATCH]
  ])("%s raises alert_delivery_failed from its recorded outcomes", (label, source) => {
    expect(source, `${label} never raises alert_delivery_failed`).toContain(
      'event: "alert_delivery_failed"'
    );

    // Derived from what each leg RECORDED, never from a side list of error
    // strings: those are pushed on transport failures only, so a leg that
    // records a failed row through a structured-outcome branch would be
    // missing from the alarm while present on the card.
    expect(
      source,
      `${label} does not decide the alarm by filtering recorded outcomes on "failed"`
    ).toMatch(/filter\(\([\w.]+\) => [\w.]+\.status === "failed"\)/);

    // Both write the same payload shape, because both land on the same card.
    expect(source).toContain("failedChannels");
    expect(source).toContain("deliveredChannels");

    // Declared AND CALLED. A reporter nothing invokes is the same silence it
    // was written to end.
    //
    // Matched as a call, not as a mention: counting occurrences of the bare
    // name passed even with the call deleted, because the doc comment above
    // it names the function too. A guard that a comment can satisfy is not a
    // guard.
    expect(
      source,
      `${label} declares reportFailedChannels but never calls it`
    ).toMatch(/await reportFailedChannels\(/);
  });
});

describe("the digest mails each address on its own", () => {
  it("does not put the whole list on one message", () => {
    const send = DENO_DIGEST.slice(DENO_DIGEST.indexOf("if (emailWanted)"));
    expect(send).toContain("for (const recipient of recipients)");
    expect(send).toContain("recipientEmail: recipient");
    expect(send).not.toMatch(/to:\s*recipients\b/);
    expect(send).not.toContain("recipientEmail: recipientLog");
    const loopStart = send.indexOf("for (const recipient of recipients)");
    const loopEnd = send.indexOf("if (emailDelivered > 0)", loopStart);
    expect(send.slice(loopStart, loopEnd)).not.toContain("failed += 1");
    expect(send).toContain("if (emailDelivered > 0) sent += 1;");
    expect(send).toContain("else if (emailBounced > 0) failed += 1;");
  });
});

describe("the digest lists contact opt-outs (STOP)", () => {
  /**
   * The stopped-flows try/catch block: from its `try {` to just past the
   * attach call, so the assertions pin THIS block (the contacts block above
   * also has a try/catch, and its catch resets contactOptOuts to []). The
   * query itself lives in loadStoppedRuns (digest_builder.ts); this block
   * pins the wiring: the paged load, the attach, and the catch shape.
   */
  function stoppedFlowsBlock(): string {
    // Anchor on the loader call (unique to the runs block), then walk back
    // to its try: the file has an earlier .from("ai_flow_runs") for the
    // recap section, so anchoring on the query would find the wrong one.
    const l = DENO_DIGEST.indexOf("loadStoppedRuns(");
    expect(l, "no loadStoppedRuns call found, so this assertion is vacuous").toBeGreaterThan(-1);
    const t = DENO_DIGEST.lastIndexOf("try {", l);
    expect(t, "no try around the stopped-flows runs query").toBeGreaterThan(-1);
    const a = DENO_DIGEST.indexOf("attachStoppedFlows(", l);
    expect(a, "no attachStoppedFlows call found, so this assertion is vacuous").toBeGreaterThan(-1);
    return DENO_DIGEST.slice(t, a + 400);
  }
  /**
   * The paged loader itself, in digest_builder.ts: from its export to the
   * end of the function, so the assertions pin the query (tenant scope,
   * window, cancel-time order with the id tie-break, paging).
   */
  function stoppedRunsLoaderBlock(): string {
    const start = DIGEST_BUILDER.indexOf("export async function loadStoppedRuns");
    expect(start, "no loadStoppedRuns found, so this assertion is vacuous").toBeGreaterThan(-1);
    const end = DIGEST_BUILDER.indexOf("\n}\n", start);
    expect(end, "no end to loadStoppedRuns found").toBeGreaterThan(-1);
    return DIGEST_BUILDER.slice(start, end + 3);
  }
  /**
   * (g) Textual on purpose, like the rest of this file: the digest IO is
   * Deno and cannot be imported here, so comparing the source is the only
   * mechanism available. The mapper itself is unit tested in
   * tests/digest-builder.test.ts; this pins the query and the wiring.
   */
  it("queries the contacts do_not_contact flag in the window", () => {
    // Scope to the opt-out block so the assertions pin THIS query, not a
    // same-named string elsewhere in the file (the delivered-count query
    // below also reads notifications). The mapper call is the anchor: the
    // query sits just above it.
    const start = DENO_DIGEST.indexOf("contactOptOutsFromRows(");
    expect(start, "no contact opt-out query found, so this assertion is vacuous").toBeGreaterThan(-1);
    const block = DENO_DIGEST.slice(Math.max(0, start - 1400), start + 40);
    expect(block).toContain('.from("contacts")');
    expect(block).toContain('.eq("do_not_contact", true)');
    expect(block).toContain('.gte("do_not_contact_at", sinceIso)');
    expect(block).toContain(".limit(25)");
    expect(block).toContain("contactOptOutsFromRows(");
    // The aliases travel with the opt-out so a merged contact whose run
    // context holds the alias still gets its Stopped list.
    expect(block).toContain("alias_e164s");
    // No notification filter in the block: the section must not depend on
    // dashboard delivery, the opt_out_sms_alerts toggle, or the category.
    expect(block).not.toContain('.eq("kind", "do_not_contact")');
    expect(block).not.toContain('.eq("delivery_channel", "dashboard")');
    expect(block).not.toContain('.eq("status", "sent")');
    // The mapped opt-outs reach the activity the email model renders.
    expect(DENO_DIGEST).toMatch(/contactOptOuts[,\s]/);
  });

  it("treats a failed opt-out query like the failed prospect query: log it and keep sending", () => {
    // The outreach block is the pattern: a try/catch whose catch logs and
    // resets to []. The contact block must have the same shape, so a failed
    // read never fails the digest.
    const start = DENO_DIGEST.indexOf("contactOptOutsFromRows(");
    expect(start, "no contact opt-out query found, so this assertion is vacuous").toBeGreaterThan(-1);
    const block = DENO_DIGEST.slice(Math.max(0, start - 1200), start + 400);
    expect(block).toContain("try {");
    expect(block).toContain("catch (err)");
    expect(block).toContain("contactOptOuts = []");
  });

  it("filters both opt-out queries by business and orders newest first", () => {
    // Contacts query: the business filter is the tenant scope, and the
    // newest-first order is what the dedupe in contactOptOutsFromRows relies
    // on to keep the most recent flag time.
    const cStart = DENO_DIGEST.indexOf("contactOptOutsFromRows(");
    expect(cStart, "no contact opt-out query found, so this assertion is vacuous").toBeGreaterThan(-1);
    const cBlock = DENO_DIGEST.slice(Math.max(0, cStart - 1400), cStart + 40);
    expect(cBlock).toContain('.eq("business_id", businessId)');
    expect(cBlock).toContain('.order("do_not_contact_at", { ascending: false })');
    // Runs query (in the loader, digest_builder.ts): same tenant scope,
    // newest cancel first so the Stopped list reads most recent first,
    // with the id tie-break so paging never skips or repeats a row.
    const rBlock = stoppedRunsLoaderBlock();
    expect(rBlock).toContain('.eq("business_id", businessId)');
    expect(rBlock).toContain('.order("context->canceled->>at", { ascending: false })');
    expect(rBlock).toContain('.order("id", { ascending: false })');
  });

  it("loads the stopped flows from canceled runs, not from a notice", () => {
    const block = stoppedFlowsBlock();
    expect(block).toContain("loadStoppedRuns(supa, businessId, sinceIso)");
    expect(block).toContain("attachStoppedFlows(");
    // No silent cap on the read: the old .limit(100) dropped long-running
    // flows canceled inside the window, so it must not come back.
    expect(block).not.toContain(".limit(100)");
    const loader = stoppedRunsLoaderBlock();
    expect(loader).toContain('.from("ai_flow_runs")');
    expect(loader).toContain("ai_flows(name)");
    expect(loader).toContain('.eq("status", "canceled")');
    expect(loader).toContain('.eq("context->canceled->>by", "do_not_contact")');
    expect(loader).toContain('.gte("context->canceled->>at", sinceIso)');
    // No notification filter in the loader: the Stopped list must not depend
    // on dashboard delivery, so dashboard alerts off cannot suppress it.
    expect(loader).not.toContain('.eq("kind", "do_not_contact")');
    expect(loader).not.toContain('.eq("delivery_channel", "dashboard")');
    expect(loader).not.toContain('.eq("status", "sent")');
  });

  it("pages the stopped-flows load until exhausted", () => {
    const loader = stoppedRunsLoaderBlock();
    expect(loader).toContain(".range(");
    expect(loader).toContain("STOPPED_RUNS_PAGE_SIZE");
    // A short page ends the loop; a full page fetches the next one.
    expect(loader).toMatch(/batch\.length < pageSize/);
  });

  it("marks the Stopped list incomplete when the ceiling is hit", () => {
    const loader = stoppedRunsLoaderBlock();
    expect(loader).toContain("STOPPED_RUNS_CEILING");
    expect(loader).toContain("incomplete");
    // The Deno shell logs the hit and hands the flag to the attach, so
    // the owner sees it on the Stopped lines.
    const block = stoppedFlowsBlock();
    expect(block).toContain("incomplete");
  });

  it("treats a failed stopped-flows read like a missing list, not a failed digest", () => {
    // The runs read has its own try/catch, but unlike the contacts block
    // its catch must NOT reset contactOptOuts: the contacts are already
    // parsed, and a failed runs read sends the digest without Stopped lines.
    const block = stoppedFlowsBlock();
    expect(block).toContain("try {");
    expect(block).toContain("catch (err)");
    expect(block).not.toContain("contactOptOuts = []");
  });
});

describe("urgent owner alerts are never skipped by a recent team-notify", () => {
  it("has no recent_team_notify transport suppression", () => {
    // Joseph Fellenz (Amy Laidlaw, Dec 2 2026): a sms_team_notify went out
    // at 6:19 PM and the urgent sms_needs_human page that followed had its
    // SMS and email legs skipped with recent_team_notify, so the owner never
    // heard about it. An urgent owner alert must never be suppressed
    // because the team was just notified; the dedupe that caused it is
    // removed, not narrowed.
    expect(DENO_DISPATCH).not.toContain("suppressTransports");
    expect(DENO_DISPATCH).not.toContain("recent_team_notify");
  });
});
