/**
 * Pure logic for scripts/oneshot/cleanup-placeholder-phone-contact-pairs.ts:
 * argument parsing and refusal, placeholder-plus-phone pair finding, the
 * backup payload, and the read-back text. Kept pure so the cleanup rules
 * are testable without a database; the runner script does the live reads
 * and the per-pair fold through the identity core.
 *
 * A foldable pair is one email-keyed placeholder contact and exactly one
 * phone-keyed contact sharing one email in one business. Anything else
 * with a placeholder is skipped, never guessed at: a placeholder with no
 * phone has nothing to fold into, and a placeholder shared by two phones
 * (or two placeholders for one phone) is ambiguous and needs owner review.
 */

import {
  isDialableContactKey,
  isEmailContactKey
} from "../../supabase/functions/_shared/contact_key";

export type CleanupContactRow = {
  id: string;
  business_id: string;
  customer_e164: string;
  email: string | null;
  created_at: string;
  updated_at: string | null;
};

export type PlaceholderPhonePair = {
  email: string;
  placeholder: CleanupContactRow;
  phone: CleanupContactRow;
};

export type SkippedGroup = {
  email: string;
  reason: string;
  rows: CleanupContactRow[];
};

export type CleanupArgs = {
  apply: boolean;
  businessId: string | null;
  backupPath: string | null;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Parse the cleanup argv. --apply requires --business; --all is never
 * accepted (this script folds real contacts, it never runs tenant-wide).
 * Throws on anything invalid; the runner prints the message and exits 1.
 */
export function parseCleanupArgs(argv: string[]): CleanupArgs {
  let apply = false;
  let businessId: string | null = null;
  let backupPath: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--apply") {
      apply = true;
    } else if (arg === "--all") {
      throw new Error("--all is refused: this cleanup folds real contacts, pass --business <id>.");
    } else if (arg === "--business") {
      businessId = argv[++i] ?? "";
      if (!businessId) throw new Error("--business needs a business id value.");
    } else if (arg.startsWith("--business=")) {
      businessId = arg.slice("--business=".length);
    } else if (arg === "--backup") {
      backupPath = argv[++i] ?? "";
      if (!backupPath) throw new Error("--backup needs a file path value.");
    } else if (arg.startsWith("--backup=")) {
      backupPath = arg.slice("--backup=".length);
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  if (businessId === "all") {
    throw new Error("--all is refused: this cleanup folds real contacts, pass --business <id>.");
  }
  if (businessId !== null && !UUID_RE.test(businessId)) {
    throw new Error(`--business must be a business id (UUID), got "${businessId}".`);
  }
  if (apply && !businessId) {
    throw new Error("--apply requires --business <id>: refusing to fold without a business scope.");
  }
  return { apply, businessId, backupPath };
}

/** Find the foldable placeholder-plus-phone pairs in one business's rows. */
export function findPlaceholderPhonePairs(rows: CleanupContactRow[]): {
  pairs: PlaceholderPhonePair[];
  skipped: SkippedGroup[];
} {
  const byEmail = new Map<string, CleanupContactRow[]>();
  for (const row of rows) {
    const email = (row.email ?? "").trim().toLowerCase();
    if (!email) continue;
    const group = byEmail.get(email) ?? [];
    group.push(row);
    byEmail.set(email, group);
  }
  const pairs: PlaceholderPhonePair[] = [];
  const skipped: SkippedGroup[] = [];
  for (const [email, group] of [...byEmail.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const placeholders = group.filter((r) => isEmailContactKey(r.customer_e164));
    if (placeholders.length === 0) continue;
    const phones = group.filter((r) => isDialableContactKey(r.customer_e164));
    if (placeholders.length > 1) {
      skipped.push({
        email,
        reason: `multiple placeholders (${placeholders.length}) for one email, needs owner review`,
        rows: group
      });
      continue;
    }
    if (phones.length === 0) {
      skipped.push({
        email,
        reason: "no phone-keyed contact shares this email, nothing to fold into",
        rows: group
      });
      continue;
    }
    if (phones.length > 1) {
      skipped.push({
        email,
        reason: `multiple phones (${phones.length}) share this email, needs owner review`,
        rows: group
      });
      continue;
    }
    pairs.push({ email, placeholder: placeholders[0] as CleanupContactRow, phone: phones[0] as CleanupContactRow });
  }
  return { pairs, skipped };
}

export type BackupPayload = {
  script: string;
  business_id: string;
  generated_at: string;
  pairs: Array<{
    email: string;
    placeholder: CleanupContactRow;
    phone: CleanupContactRow;
  }>;
};

/** The backup payload: every pair, with both full rows, for rollback. */
export function buildBackupPayload(
  businessId: string,
  pairs: PlaceholderPhonePair[],
  generatedAt: string
): BackupPayload {
  return {
    script: "cleanup-placeholder-phone-contact-pairs.ts",
    business_id: businessId,
    generated_at: generatedAt,
    pairs: pairs.map((p) => ({ email: p.email, placeholder: p.placeholder, phone: p.phone }))
  };
}

export type FoldResult = {
  email: string;
  placeholderKey: string;
  placeholderId: string;
  phoneKey: string;
  phoneId: string;
  status: "folded" | "already_gone" | "failed";
  detail?: string;
};

/** Read-back text: counts plus a sample of what changed, for the operator. */
export function formatReadBack(results: FoldResult[]): string {
  const folded = results.filter((r) => r.status === "folded");
  const gone = results.filter((r) => r.status === "already_gone");
  const failed = results.filter((r) => r.status === "failed");
  const lines = [
    `read-back: folded: ${folded.length}, already gone: ${gone.length}, failed: ${failed.length}`
  ];
  for (const r of results.slice(0, 5)) {
    if (r.status === "folded") {
      lines.push(`  folded ${r.placeholderKey} (id=${r.placeholderId}) into ${r.phoneKey} (id=${r.phoneId})`);
    } else if (r.status === "already_gone") {
      lines.push(`  already gone ${r.placeholderKey} (id=${r.placeholderId}), phone ${r.phoneKey} kept`);
    } else {
      lines.push(
        `  failed ${r.placeholderKey} into ${r.phoneKey}${r.detail ? `: ${r.detail}` : ""}`
      );
    }
  }
  if (results.length > 5) lines.push(`  ... and ${results.length - 5} more`);
  return lines.join("\n");
}
