/**
 * SMS brand separation end to end (per-conversation brand separation,
 * PR 2): the REAL sms-inbound-worker against the local Supabase stack,
 * with the fake Rowboat wire.
 *
 * A table name, a column name, or a filter predicate cannot be proved
 * by a unit test (a mocked query builder happily passes against a table
 * that does not exist), so the wire truth lives here: the worker reads
 * `businesses.brand_config`, `business_configs` identity/soul, the
 * contact's tags/lead_source, and the inbound `to` number, injects the
 * brand's sections into the customer preamble, and persists the brand
 * on `sms_rowboat_threads`.
 *
 * Rowboat itself is the fake in tests/worker-integration/fake-rowboat.ts;
 * everything else in the loop, the worker bundle and Postgres, is real. // pragma: allowlist secret // pragma: allowlist secret
 * Terminal job state in this harness is dead_letter /
 * missing_telnyx_messaging_env (no Telnyx credentials); the assertions
 * here run on the Rowboat wire and the thread row, both written before
 * the Telnyx send attempt.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { brandInjectionScopingLine } from "../../supabase/functions/_shared/sms_brand";
import {
  enqueueSmsJob,
  seedBusiness,
  seedContact,
  serviceDb,
  tickSmsWorker
} from "./harness";
import { startFakeRowboat, type FakeRowboat } from "./fake-rowboat";

const LEAD = "+16025550199";
const FILLRATE_NUMBER = "+16025550142";
const HQ_NUMBER = "+16025550100";

const BRAND_CONFIG = {
  brands: [
    {
      key: "fillrate",
      displayName: "Fillrate",
      tagMapping: { "fillrate-lead": "fillrate" },
      numbers: [FILLRATE_NUMBER],
      personaNames: ["Samantha"]
    },
    { key: "hq", displayName: "HQ", numbers: [HQ_NUMBER] }
  ]
};

const IDENTITY_MD = [
  "Business Name: HQ",
  "We help businesses grow.",
  "",
  "<!-- fillrate-brand:identity:start -->",
  "## Second business: Fillrate",
  "",
  "Fillrate books fit calls. Samantha from Fillrate handles them.",
  "<!-- fillrate-brand:identity:end -->"
].join("\n");

const SOUL_MD = [
  "You are the owner's assistant: warm, concise, helpful.",
  "",
  "<!-- fillrate-brand:soul:start -->",
  "## Second business: Fillrate",
  "",
  "Samantha from Fillrate speaks first on Fillrate calls.",
  "<!-- fillrate-brand:soul:end -->"
].join("\n");

let db: SupabaseClient;
let rowboat: FakeRowboat;

beforeAll(async () => {
  db = serviceDb();
  rowboat = await startFakeRowboat();
});

// Same isolation as the reply-pipeline suite: park every pending job
// and drop unconsumed scripts before each test so every scenario
// starts from a clean claimable set and an empty queue.
beforeEach(async () => {
  await db
    .from("sms_inbound_jobs")
    .update({ status: "dead_letter", last_error: "itest_isolation_sweep" })
    .eq("status", "pending");
  rowboat.clearScript();
});

afterAll(async () => {
  await rowboat.close();
});

/** Business with the two-brand config and Fillrate sections in its knowledge. */
async function seedBrandedBusiness(name: string): Promise<string> {
  const biz = await seedBusiness(db, name);
  const { error: configErr } = await db
    .from("businesses")
    .update({ brand_config: BRAND_CONFIG })
    .eq("id", biz);
  if (configErr) throw new Error(configErr.message);
  const { error: vaultErr } = await db.from("business_configs").insert({
    business_id: biz,
    rowboat_project_id: "itest-project",
    identity_md: IDENTITY_MD,
    soul_md: SOUL_MD,
    memory_md: ""
  });
  if (vaultErr) throw new Error(vaultErr.message);
  return biz;
}

async function threadBrand(biz: string, e164: string): Promise<string | null> {
  const { data, error } = await db
    .from("sms_rowboat_threads")
    .select("brand")
    .eq("business_id", biz)
    .eq("customer_e164", e164)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as { brand?: string | null } | null)?.brand ?? null;
}

/** Enqueue an inbound SMS job whose Telnyx envelope carries a `to` number. */
async function enqueueSmsJobWithTo(
  biz: string,
  fromE164: string,
  toE164: string,
  text: string
): Promise<string> {
  const { data, error } = await db
    .from("sms_inbound_jobs")
    .insert({
      business_id: biz,
      status: "pending",
      // Seeds bypass the webhook, so the reply decision is already final:
      // without the stamp the claim gate holds the job for 60 seconds.
      reply_decision_final_at: new Date().toISOString(),
      payload: {
        data: {
          payload: {
            from: { phone_number: fromE164 },
            to: { phone_number: toE164 },
            text
          }
        }
      }
    })
    .select("id")
    .single();
  if (error) throw new Error(`enqueueSmsJobWithTo: ${error.message}`);
  return (data as { id: string }).id;
}

/** The system preamble the worker sent to Rowboat on its latest call. */
async function preambleForLastCall(): Promise<string> {
  const call = rowboat.calls[rowboat.calls.length - 1];
  expect(call).toBeDefined();
  return call.body.messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
}

describe("sms brand separation (real worker, fake Rowboat wire)", () => {
  it("a Fillrate-tagged contact gets the Fillrate sections and the thread brand sticks", async () => {
    const biz = await seedBrandedBusiness("IT sms brand fillrate tag");
    await seedContact(db, biz, LEAD, { tags: ["fillrate-lead"] });
    rowboat.scriptReply("Happy to help with your fit call.");
    const callsBefore = rowboat.calls.length;
    await enqueueSmsJob(db, biz, LEAD, "Tell me about a fit call.");
    await tickSmsWorker();

    expect(rowboat.calls.length).toBe(callsBefore + 1);
    const preamble = await preambleForLastCall();
    expect(preamble).toContain(brandInjectionScopingLine("Fillrate"));
    expect(preamble).toContain("Fillrate books fit calls");
    expect(preamble).toContain("Samantha from Fillrate speaks first");
    expect(preamble).not.toContain("Business Name: HQ");
    expect(await threadBrand(biz, LEAD)).toBe("fillrate");
  });

  it("an HQ contact never sees Fillrate text and the thread stays unbranded", async () => {
    const biz = await seedBrandedBusiness("IT sms brand hq");
    await seedContact(db, biz, LEAD, { tags: [] });
    rowboat.scriptReply("Happy to help.");
    const callsBefore = rowboat.calls.length;
    await enqueueSmsJob(db, biz, LEAD, "Tell me about your services.");
    await tickSmsWorker();

    expect(rowboat.calls.length).toBe(callsBefore + 1);
    const preamble = await preambleForLastCall();
    expect(preamble).not.toContain("Fillrate");
    expect(preamble).not.toContain("Samantha");
    expect(preamble).not.toContain("Second business:");
    expect(await threadBrand(biz, LEAD)).toBeNull();
  });

  it("a stored thread brand sticks on later turns with no live evidence", async () => {
    const biz = await seedBrandedBusiness("IT sms brand stored");
    await seedContact(db, biz, LEAD, { tags: [] });
    const { error: threadErr } = await db.from("sms_rowboat_threads").insert({
      business_id: biz,
      customer_e164: LEAD,
      // rowboat_conversation_id is NOT NULL: seed a real id, not null.
      // The value is opaque to the worker (the fake Rowboat returns its
      // own conversation id); only the stored brand is under test here.
      rowboat_conversation_id: "itest-rowboat-conversation",
      rowboat_state: null,
      brand: "fillrate"
    });
    if (threadErr) throw new Error(threadErr.message);
    rowboat.scriptReply("Happy to help with your fit call.");
    const callsBefore = rowboat.calls.length;
    await enqueueSmsJob(db, biz, LEAD, "Tell me about a fit call.");
    await tickSmsWorker();

    expect(rowboat.calls.length).toBe(callsBefore + 1);
    const preamble = await preambleForLastCall();
    expect(preamble).toContain("Fillrate books fit calls");
    expect(preamble).toContain("Samantha from Fillrate speaks first");
    expect(await threadBrand(biz, LEAD)).toBe("fillrate");
  });

  it("the inbound to number resolves the brand without a tag", async () => {
    const biz = await seedBrandedBusiness("IT sms brand inbound number");
    await seedContact(db, biz, LEAD, { tags: [] });
    rowboat.scriptReply("Happy to help with your fit call.");
    const callsBefore = rowboat.calls.length;
    await enqueueSmsJobWithTo(biz, LEAD, FILLRATE_NUMBER, "Tell me about a fit call.");
    await tickSmsWorker();

    expect(rowboat.calls.length).toBe(callsBefore + 1);
    const preamble = await preambleForLastCall();
    expect(preamble).toContain("Fillrate books fit calls");
    expect(await threadBrand(biz, LEAD)).toBe("fillrate");
  });
});
