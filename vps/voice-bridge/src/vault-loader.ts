/**
 * Load the Rowboat vault files and expose them as a compact snapshot the
 * Gemini Live system instruction can embed.
 *
 * The vault directory (default `/vault`, mounted read-only from the host's
 * `/opt/rowboat/vault`) is populated by `vps/scripts/deploy-client.sh`:
 *
 *   soul.md, tone + operating rules
 *   identity.md, business facts (name, owner, hours, services)
 *   memory.md, lossless long-form memory
 *   website.md, optional summarized public-website briefing
 *   profile.md, optional structured business profile (hours/address/contact)
 *                  rendered from the Settings → Business profile card
 *   documents.md, optional digest (titles + summaries) of the client-facing
 *                  business documents on file; full contents stay behind the
 *                  business_knowledge_lookup / document_share tools
 *
 * We cap each section aggressively. Gemini Live currently accepts fairly
 * long system prompts, but oversized prompts eat into the context window
 * available for the live conversation and its tool calls. Keeping the full
 * briefing under ~12 KB leaves plenty of headroom for a long call.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { KNOWLEDGE_WINS_LINE, memoryForPrompt } from "./knowledge-precedence.js";
import {
  BRAND_POLICY_GUARD_LINE,
  brandInjectionScopingLine,
  filterBrandSections,
  type BrandIdentity
} from "./brand-sections.js";

export type VaultSnapshot = {
  soul: string;
  identity: string;
  memory: string;
  website: string;
  profile: string;
  documents: string;
  /** Sum of characters after truncation, useful for logs. */
  totalChars: number;
  /** Files that actually had non-empty content after trimming. */
  presentFiles: Array<"soul" | "identity" | "memory" | "website" | "profile" | "documents">;
  /**
   * Brand scoping line for a resolved brand (active tenant only),
   * rendered ahead of the vault sections so the model treats the
   * facts below as that brand's facts for this call.
   */
  brandScopingLine?: string;
  /**
   * Brand guard line for an active tenant whose call resolved to no
   * brand, rendered after the vault sections. Every brand-scoped
   * section was dropped; policy facts are handed to the owner.
   */
  brandGuardLine?: string;
};

export type VaultLoaderOptions = {
  vaultPath?: string;
  maxPerFileChars?: number;
  maxTotalChars?: number;
  /**
   * Per-conversation brand separation. Only when true are vault files
   * filtered to `brandIdentity` (null drops every brand-scoped
   * section, fail-closed). Absent or false loads the vault exactly as
   * before, byte for byte.
   */
  brandActive?: boolean;
  /** The call's resolved brand, or null when none resolved. */
  brandIdentity?: BrandIdentity | null;
};

const DEFAULT_MAX_PER_FILE_CHARS = 4_000;
const DEFAULT_MAX_TOTAL_CHARS = 12_000;

// `keep` picks which end survives truncation. Memory keeps its TAIL: the
// capture path appends new rules newest-LAST, so head-keeping truncation
// (the pre-Jul-2026 behavior) silently dropped the newest rules from every
// call the moment memory.md outgrew the per-file cap.
const FILES = [
  { key: "soul", name: "soul.md", keep: "head" },
  { key: "identity", name: "identity.md", keep: "head" },
  { key: "memory", name: "memory.md", keep: "tail" },
  { key: "website", name: "website.md", keep: "head" },
  { key: "profile", name: "profile.md", keep: "head" },
  { key: "documents", name: "documents.md", keep: "head" }
] as const;

type KeepEnd = (typeof FILES)[number]["keep"];

function truncate(text: string, maxChars: number, keep: KeepEnd = "head"): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (keep === "tail") {
    return `[... older content truncated for prompt size ...]\n\n${trimmed.slice(-maxChars)}`;
  }
  return `${trimmed.slice(0, maxChars)}\n\n[... truncated for prompt size ...]`;
}

export async function loadVaultForPrompt(
  options: VaultLoaderOptions = {}
): Promise<VaultSnapshot> {
  const vaultPath = options.vaultPath ?? process.env.VAULT_PATH ?? "/vault";
  const maxPerFile = Math.max(500, options.maxPerFileChars ?? DEFAULT_MAX_PER_FILE_CHARS);
  const maxTotal = Math.max(maxPerFile, options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS);

  const snapshot: VaultSnapshot = {
    soul: "",
    identity: "",
    memory: "",
    website: "",
    profile: "",
    documents: "",
    totalChars: 0,
    presentFiles: []
  };

  const brandActive = options.brandActive === true;
  const brandIdentity = brandActive ? (options.brandIdentity ?? null) : null;
  if (brandActive) {
    if (brandIdentity) {
      snapshot.brandScopingLine = brandInjectionScopingLine(brandIdentity.displayName);
    } else {
      snapshot.brandGuardLine = BRAND_POLICY_GUARD_LINE;
    }
  }

  for (const file of FILES) {
    try {
      const raw = await fs.readFile(join(vaultPath, file.name), "utf8");
      // Filter before truncation: another brand's text must never eat
      // the cap and cut this brand's section away.
      const scoped = brandActive ? filterBrandSections(raw, brandIdentity) : raw;
      const truncated = truncate(scoped, maxPerFile, file.keep);
      if (truncated.length > 0) {
        snapshot[file.key] = truncated;
        snapshot.totalChars += truncated.length;
        snapshot.presentFiles.push(file.key);
      }
    } catch {
      // Missing files are expected (website.md is optional; identity.md may
      // not exist on brand-new accounts). Keep the section empty.
    }
  }

  // Global cap across all sections, trim longest first if we overshoot.
  if (snapshot.totalChars > maxTotal) {
    const entries = FILES.map((f) => ({ key: f.key, keep: f.keep, length: snapshot[f.key].length }));
    entries.sort((a, b) => b.length - a.length);
    let remaining = snapshot.totalChars - maxTotal;
    for (const entry of entries) {
      if (remaining <= 0) break;
      const current = snapshot[entry.key];
      if (!current) continue;
      const shrinkTo = Math.max(500, current.length - remaining);
      const next = truncate(current, shrinkTo, entry.keep);
      snapshot[entry.key] = next;
      remaining -= current.length - next.length;
    }
    snapshot.totalChars = FILES.reduce((sum, f) => sum + snapshot[f.key].length, 0);
  }

  return snapshot;
}

export function composeVaultPromptSection(snapshot: VaultSnapshot): string {
  if (snapshot.presentFiles.length === 0 && !snapshot.brandGuardLine) return "";
  const sections: string[] = [
    "Below is your business-specific knowledge. Treat it as the source of truth for anything specific to this business. Do not invent facts outside of it."
  ];
  if (snapshot.brandScopingLine) sections.push(snapshot.brandScopingLine);
  if (snapshot.identity) {
    sections.push("=== identity.md (who the business is) ===", snapshot.identity);
  }
  if (snapshot.profile) {
    sections.push(
      "=== profile.md (structured business profile: hours, address, contact) ===",
      snapshot.profile
    );
  }
  if (snapshot.soul) {
    sections.push("=== soul.md (tone and operating rules) ===", snapshot.soul);
  }
  if (snapshot.website) {
    sections.push(
      "=== website.md (summarized public website, may be outdated; prefer live tool lookups when available) ===",
      snapshot.website
    );
  }
  if (snapshot.documents) {
    sections.push(
      "=== documents.md (business documents on file, offer to text a link via document_share when the caller wants a copy; answer detail questions via business_knowledge_lookup) ===",
      snapshot.documents
    );
  }
  if (snapshot.memory) {
    // Same filter the Rowboat instructions use: a memory escalation line
    // does not outvote the knowledge document or soul. The raw file on
    // disk stays the owner's document.
    const safeMemory = memoryForPrompt(snapshot.identity, snapshot.memory, snapshot.soul).trim();
    if (safeMemory) {
      sections.push("=== memory.md (relevant long-form memory) ===", safeMemory);
    }
  }
  if ((snapshot.identity.trim() || snapshot.soul.trim()) && snapshot.memory.trim()) {
    sections.push(KNOWLEDGE_WINS_LINE);
  }
  if (snapshot.brandGuardLine) sections.push(snapshot.brandGuardLine);
  return sections.join("\n\n");
}
