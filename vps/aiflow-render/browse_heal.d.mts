/**
 * Types for the pure browse-heal decisions in browse_heal.mjs.
 * Hand-written, same reason as actions.d.mts: the file ships as plain
 * JavaScript, and the tests import it under the app tsconfig.
 */

export function normalizeLabel(raw: unknown): string;
export function destructiveVerbs(label: unknown): string[];
export function isDestructiveLabel(label: unknown): boolean;
export function actionWantedLabel(action: unknown): { label: string; mode: string };
export function pageShowsExpected(expectText: unknown, pageText: unknown): boolean;
export function expectedOutcomeNeedles(expectText: unknown): string[];
export function visionEvidenceHolds(pageText: unknown, hint: unknown): boolean;
export function controlsWithVisionHint(
  controls: unknown,
  hint: unknown
): Array<{ role: string; name: string }>;
export function classifyControlMatch(
  wanted: unknown,
  candidateName: unknown,
  mode: unknown
): { kind: string; confidence?: string; to?: string };

export interface BrowseHealDecision {
  decision: string;
  failure: string;
  reason: string;
  configuredTarget: string;
  healedTarget: string;
  confidence: string;
  destructive: boolean;
  applied: boolean;
  suggestionFrom: string;
  suggestionTo: string;
  controls: Array<{ role: string; name: string }>;
}

export interface BrowseHealInput {
  failure?: unknown;
  action?: unknown;
  actions?: unknown;
  pageText?: unknown;
  controls?: unknown;
  expectText?: unknown;
  healClicks?: unknown;
  vision?: unknown;
}

export function decideBrowseHeal(input?: BrowseHealInput): BrowseHealDecision;
