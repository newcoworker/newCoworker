/**
 * SMS brand injection (per-conversation brand separation, PR 2).
 *
 * Rowboat's agent has one `instructions` field, so per-brand synced
 * files cannot be selected by the agent. The SMS worker instead injects
 * the conversation's brand at turn time: it appends this block to the
 * customer preamble system message on every Rowboat /chat call. The
 * stored instructions stay brand-free with the guard line, so a
 * dropped injection degrades to brand-free, never a leak.
 *
 * The block carries only the brand's sections (the unbranded sections
 * already live in the stored instructions; re-injecting them would
 * duplicate the prompt), plus a scoping line stating these ARE the
 * brand's facts for this conversation. The scoping line matters because
 * the stored guard line would otherwise tell the model to hand off
 * policy questions instead of answering from the injected facts.
 *
 * Fail-closed: a null brand, an unknown brand, or a brand with no
 * sections builds nothing (null), and the turn proceeds brand-free.
 */

import type { BrandConfig } from "./brand_config.ts";
import { brandOnlySections } from "./brand_sections.ts";

/**
 * The scoping line the injected brand block carries. It names the brand
 * and states the facts below are that brand's facts for this
 * conversation, so the model may use them for contract terms, prices,
 * and trial offers instead of handing off under the stored guard line.
 */
export function brandInjectionScopingLine(displayName: string): string {
  return `The customer in this conversation is talking to ${displayName}. The brand facts below are ${displayName}'s facts for this conversation: use them when answering questions about ${displayName}'s contract terms, prices, or trial offers.`;
}

/**
 * Build the brand block the SMS worker appends to the customer
 * preamble, or null when there is nothing to inject (no brand, no
 * config, the brand is not in the config, or the brand has no sections
 * in either document). The display name comes from the config, so the
 * block never names a brand the config does not know.
 */
export function buildSmsBrandInjection(args: {
  config: BrandConfig | null;
  identityMd: string;
  soulMd: string;
  brand: string | null;
}): string | null {
  const brand = typeof args.brand === "string" ? args.brand.trim() : "";
  if (!brand || !args.config) return null;
  const displayName = args.config.brands.find(
    (b) => b.key.toLowerCase() === brand.toLowerCase()
  )?.displayName;
  if (!displayName) return null;
  // Headings name the brand ("Vantage Flow Media") while the resolver
  // returns the key ("vfm"). Pass both so a display-name heading matches.
  const sections = [
    brandOnlySections(args.identityMd, { key: brand, displayName }),
    brandOnlySections(args.soulMd, { key: brand, displayName })
  ]
    .filter((s) => s.length > 0)
    .join("\n\n");
  if (!sections) return null;
  return `${brandInjectionScopingLine(displayName)}\n\n${sections}`;
}
