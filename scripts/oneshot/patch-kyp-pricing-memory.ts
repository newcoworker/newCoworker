#!/usr/bin/env tsx
/**
 * Correct one business's stale pricing memory and one contact note.
 *
 * memory_md kept an old weekly price and a Meta minimum after the owner
 * had already corrected both in the knowledge document and by text.
 * This replaces those bullets, retires the minimum_ad_spend fact, and
 * pins a note on the contact named by --contact.
 *
 * Idempotent. Dry-run by default. Does not text anyone. Requires
 * --business and --contact. Merge does not apply it.
 *
 *   set -a && source .env && set +a
 *   npx tsx scripts/oneshot/patch-kyp-pricing-memory.ts --business <uuid> --contact <uuid>
 *   npx tsx scripts/oneshot/patch-kyp-pricing-memory.ts --business <uuid> --contact <uuid> --apply
 */
import { pathToFileURL } from "node:url";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { patchBusinessConfig } from "../../src/lib/db/configs";
import { appendCustomerPinnedNote } from "../../src/lib/customer-tools/handlers";
import {
  insertMemoryEntity,
  insertMemoryFact,
  listActiveFacts,
  listActiveFactsForBusiness,
  listMemoryEntities,
  supersedeMemoryFacts,
  touchMemoryFactStatedAt,
  updateMemoryEntity,
  type MemoryFactRow
} from "../../src/lib/memory/graph-db";
import {
  applyGraphExtraction,
  replaceActiveLiteralFact,
  type GraphWriteDeps
} from "../../src/lib/memory/graph-write";
import { scheduleVaultSync } from "../../src/lib/vps/schedule-vault-sync";
import { syncVaultToVpsAndLog } from "../../src/lib/vps/sync-vault";
import { recordOneshotApplied } from "./_ledger";

export const KYP_PRICING_BULLETS = [
  "Pricing (James confirmed Oct 26 2026): Management starts at $100 a week. Always say $100 a week first. A content manager is an optional add-on (+$100/week, $200/week total). Never open with $200.",
  "Ad spend is paid directly to Meta from the client's own account. Meta has NO minimum. Never say 'require', 'minimum' or 'Meta requires'. James recommends $25-$30/day for a local business, or $30-$50/day to gather data faster. It's a recommendation, not a rule.",
  "When a lead says ad spend is outside their budget, don't close them out. Restate $100/week plus about $25-30/day and offer the free strategy call.",
  "If James has personally corrected something in a thread, his numbers win. Never contradict him."
] as const;

export const KYP_MIA_PRICING_NOTE =
  "Massage therapy owner (not dental). Budget-sensitive. Interested at $100/wk + ~$25-30/day. James corrected pricing by text Oct 26.";

export const KYP_RECOMMENDED_AD_SPEND = "$25-30/day (no Meta minimum)";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Args = { apply: boolean; businessId: string | null; contactId: string | null };

export function isStaleKypPricingLine(line: string): boolean {
  const trimmed = line.trim();
  if (KYP_PRICING_BULLETS.some((bullet) => trimmed === bullet)) return false;
  const lower = trimmed.toLowerCase();
  if (lower.includes("never confirm") && lower.includes("$100")) return true;
  if (/\$200\s*\/?\s*(?:a\s+)?weeks?/i.test(trimmed) && /offer|booking|default/i.test(trimmed)) {
    return true;
  }
  if (/\$800\s*\/?\s*(?:a\s+)?months?/i.test(trimmed) && /offer|week|200/i.test(trimmed)) {
    return true;
  }
  if (/\$30/.test(trimmed) && /minimum/i.test(lower)) return true;
  if (/commit to \$30/i.test(trimmed)) return true;
  if (/meta requires/i.test(lower) && !/never say/i.test(lower)) return true;
  if (
    /\$30\s*-\s*\$?50/.test(trimmed) &&
    /minimum|require/i.test(trimmed) &&
    !/never say/i.test(lower)
  ) {
    return true;
  }
  return false;
}

export function nextKypPricingMemory(memoryMd: string): {
  next: string;
  removed: string[];
  changed: boolean;
} {
  const removed: string[] = [];
  const kept: string[] = [];
  for (const line of memoryMd.split("\n")) {
    const match = /^\s*[-*•]\s+(.*)$/.exec(line);
    if (match && isStaleKypPricingLine(match[1] ?? "")) {
      removed.push((match[1] ?? "").trim());
      continue;
    }
    kept.push(line);
  }
  let body = kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
  const missing = KYP_PRICING_BULLETS.filter((bullet) => !body.includes(bullet));
  if (removed.length === 0 && missing.length === 0) {
    return { next: memoryMd, removed, changed: false };
  }
  if (missing.length > 0) {
    const section = [
      "",
      "---",
      "",
      "### Pricing (corrected 2026-10-26)",
      "",
      ...missing.map((bullet) => `- ${bullet}`)
    ].join("\n");
    body = body ? `${body}\n${section}` : section.trimStart();
  }
  return { next: body, removed, changed: body !== memoryMd };
}

function parseArgs(argv: readonly string[]): Args {
  const args: Args = { apply: false, businessId: null, contactId: null };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") args.apply = true;
    else if (arg === "--business") args.businessId = argv[++i] ?? null;
    else if (arg === "--contact") args.contactId = argv[++i] ?? null;
    else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return args;
}

function requireUuid(value: string | null, flag: string): string {
  if (!value || !UUID_RE.test(value)) {
    console.error(`Missing or invalid ${flag} <uuid>`);
    process.exit(2);
  }
  return value;
}

function requireEnv(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) {
    console.error(`Missing required env: ${name}`);
    process.exit(2);
  }
  return value;
}

function graphDeps(db: SupabaseClient): GraphWriteDeps {
  return {
    listEntities: (businessId) => listMemoryEntities(businessId, db),
    insertEntity: (entity) => insertMemoryEntity(entity, db),
    updateEntity: (id, patch) => updateMemoryEntity(id, patch, db),
    listFacts: (businessId, subjectId, predicate) =>
      listActiveFacts(businessId, subjectId, predicate, db),
    insertFact: (fact) => insertMemoryFact(fact, db),
    supersedeFacts: (ids, supersededBy) => supersedeMemoryFacts(ids, supersededBy, db),
    touchFact: (id) => touchMemoryFactStatedAt(id, db)
  };
}

function hasRecommended(facts: MemoryFactRow[]): boolean {
  return facts.some(
    (fact) =>
      fact.predicate === "recommended_ad_spend" &&
      (fact.object_value ?? "").trim() === KYP_RECOMMENDED_AD_SPEND
  );
}

/**
 * Retire stale minimum_ad_spend facts in favor of recommended_ad_spend.
 * Running this script with --apply IS the explicit yes: it is dry-run by
 * default, it logs the facts it will retire before the --apply gate, and
 * its whole purpose is retiring minimum_ad_spend. Without confirmRemoval,
 * replaceActiveLiteralFact writes nothing and returns needsConfirmation,
 * so the script would silently report 0 retired facts and still record
 * itself applied. Returns the number of facts retired. Throws when the
 * replacement stages for confirmation instead of applying, so the caller
 * can fail loudly rather than record the script applied with nothing
 * retired.
 */
export async function retireStaleKypPricingFacts(
  businessId: string,
  stale: readonly MemoryFactRow[],
  deps: GraphWriteDeps
): Promise<number> {
  let factsRetired = 0;
  const seen = new Set<string>();
  for (const fact of stale) {
    if (seen.has(fact.subject_entity_id)) continue;
    seen.add(fact.subject_entity_id);
    const replaced = await replaceActiveLiteralFact(
      businessId,
      {
        subjectEntityId: fact.subject_entity_id,
        retirePredicate: "minimum_ad_spend",
        predicate: "recommended_ad_spend",
        objectValue: KYP_RECOMMENDED_AD_SPEND,
        sourceText: KYP_PRICING_BULLETS[1],
        confirmRemoval: true
      },
      deps
    );
    if ("needsConfirmation" in replaced) {
      throw new Error(
        `Fact retirement for ${fact.subject_entity_id} needs confirmation (${replaced.removedLines.join("; ")}). Nothing was retired.`
      );
    }
    factsRetired += replaced.retired;
  }
  return factsRetired;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv);
  const businessId = requireUuid(args.businessId, "--business");
  const contactId = requireUuid(args.contactId, "--contact");
  const db = createClient(
    requireEnv("NEXT_PUBLIC_SUPABASE_URL", process.env.SUPABASE_URL),
    requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
    { auth: { persistSession: false } }
  );

  const configRead = await db
    .from("business_configs")
    .select("memory_md, memory_archive_md")
    .eq("business_id", businessId)
    .maybeSingle();
  if (configRead.error) {
    console.error(`Config read failed: ${configRead.error.message}`);
    process.exit(1);
  }
  const priorMemory = (configRead.data?.memory_md as string | null) ?? "";
  const priorArchive = (configRead.data?.memory_archive_md as string | null) ?? "";
  const memoryPlan = nextKypPricingMemory(priorMemory);

  const contactRead = await db
    .from("contacts")
    .select("id, customer_e164, pinned_md")
    .eq("id", contactId)
    .eq("business_id", businessId)
    .maybeSingle();
  if (contactRead.error) {
    console.error(`Contact read failed: ${contactRead.error.message}`);
    process.exit(1);
  }
  const contact = contactRead.data as
    | { id: string; customer_e164: string | null; pinned_md: string | null }
    | null;
  if (!contact?.customer_e164) {
    console.error("Contact was not found on this business. Nothing was written. No text was sent.");
    process.exit(1);
  }
  const noteNeeded = !(contact.pinned_md ?? "").includes(KYP_MIA_PRICING_NOTE);

  const facts = await listActiveFactsForBusiness(businessId, db);
  const stale = facts.filter((fact) => fact.predicate === "minimum_ad_spend");
  const recommendedPresent = hasRecommended(facts);

  console.log(`Business ${businessId}`);
  console.log(`Contact ${contactId}`);
  console.log(
    memoryPlan.changed
      ? `Memory: replace ${memoryPlan.removed.length} stale line(s) and ensure the corrected pricing section.`
      : "Memory: already current."
  );
  console.log(
    stale.length > 0
      ? `Facts: retire ${stale.length} minimum_ad_spend row(s) and write recommended_ad_spend.`
      : recommendedPresent
        ? "Facts: recommended_ad_spend already current."
        : "Facts: no minimum_ad_spend row. Will add recommended_ad_spend."
  );
  console.log(noteNeeded ? "Contact note: will pin the pricing correction." : "Contact note: already pinned.");
  console.log("No text will be sent.");

  if (!args.apply) {
    console.log("[dry-run] Re-run with --apply to write. No text was sent.");
    return;
  }

  if (memoryPlan.changed) {
    const archiveExtra =
      memoryPlan.removed.length > 0
        ? [`### Superseded (2026-10-26)`, "", ...memoryPlan.removed.map((line) => `- ${line}`)].join(
            "\n"
          )
        : "";
    const nextArchive = archiveExtra
      ? priorArchive.trim()
        ? `${priorArchive.trimEnd()}\n\n${archiveExtra}`
        : archiveExtra
      : undefined;
    await patchBusinessConfig(
      businessId,
      nextArchive === undefined
        ? { memory_md: memoryPlan.next }
        : { memory_md: memoryPlan.next, memory_archive_md: nextArchive },
      db
    );
  }

  const deps = graphDeps(db);
  let factsRetired = 0;
  if (stale.length > 0) {
    try {
      factsRetired = await retireStaleKypPricingFacts(businessId, stale, deps);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  } else if (!recommendedPresent) {
    await applyGraphExtraction(
      businessId,
      {
        entities: [
          {
            ref: "adspend",
            kind: "policy",
            name: "Ad spend",
            aliases: [],
            phones: [],
            emails: []
          }
        ],
        facts: [
          {
            subjectRef: "adspend",
            predicate: "recommended_ad_spend",
            objectValue: KYP_RECOMMENDED_AD_SPEND,
            sourceIndex: 0
          }
        ]
      },
      [KYP_PRICING_BULLETS[1]],
      deps
    );
  }

  if (noteNeeded) {
    const noted = await appendCustomerPinnedNote(
      businessId,
      contact.customer_e164,
      KYP_MIA_PRICING_NOTE,
      "sms",
      "owner text"
    );
    if (!noted.ok) {
      console.error(`Contact note was not saved (${noted.detail ?? "unknown"}).`);
      process.exit(1);
    }
  }

  // scheduleVaultSync uses Next after(), which does not run under tsx.
  // Call it because dashboard saves use it, then sync directly.
  try {
    scheduleVaultSync(businessId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`scheduleVaultSync skipped (${message}). Running the vault sync directly.`);
  }
  await syncVaultToVpsAndLog(businessId);

  await recordOneshotApplied(db, {
    scriptPath: process.argv[1] ?? "patch-kyp-pricing-memory.ts",
    businessId,
    details: {
      memoryChanged: memoryPlan.changed,
      removedLines: memoryPlan.removed.length,
      factsRetired,
      noteAdded: noteNeeded,
      sent: false
    }
  });
  console.log("Saved. No text was sent.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
