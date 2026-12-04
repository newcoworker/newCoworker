/**
 * Page filter for the flow editor: which flows listen to Meta events for a
 * given connected Page.
 *
 * A flow matches a Page when it has a webhook trigger pinned to a Meta
 * source (a from_matches condition naming facebook_lead_ads, a comment
 * source, or a DM source) AND either it names no Page at all (it fires for
 * every Page's leads and comments) or one of its text conditions mentions
 * this Page.
 *
 * "Mentions" is read the way the engine reads it: a contains/regex
 * condition tests the flattened event text, and the event text carries the
 * Page id, Page name, connection label, and linked IG account. So a
 * condition value mentions a Page when it appears inside one of those
 * fields ("Acme" inside "Acme Bakery", "p1" inside the page id). A
 * condition about lead content ("Jane") mentions no Page, so the flow stays
 * unscoped and matches every Page.
 *
 * Deciding scope needs the whole Page list, not just the selected one: a
 * condition naming "Acme Bakery" scopes the flow to Acme, which only
 * reads as "not this Page" for Second Shop when Acme is known to exist.
 * Conditions on a non-Meta trigger never scope the Meta one.
 */

export const META_PAGE_SOURCES: ReadonlySet<string> = new Set([
  "facebook_lead_ads",
  "facebook_comment",
  "instagram_comment",
  "facebook_messenger",
  "instagram_dm"
]);

export type MetaPageFilterOption = {
  pageId: string;
  pageName: string | null;
  label: string | null;
  instagramAccountId?: string | null;
};

type ConditionLike = { type?: string | null; value?: string | null };
type TriggerLike = {
  channel?: string | null;
  conditions?: ReadonlyArray<ConditionLike> | null;
};
type DefinitionLike = {
  trigger?: TriggerLike | null;
  triggers?: ReadonlyArray<TriggerLike> | null;
};

function webhookTriggers(definition: DefinitionLike | null | undefined): TriggerLike[] {
  if (!definition) return [];
  return [definition.trigger, ...(definition.triggers ?? [])].filter(
    (t): t is TriggerLike => !!t && t.channel === "webhook"
  );
}

function isMetaTrigger(trigger: TriggerLike): boolean {
  return (trigger.conditions ?? []).some(
    (c) =>
      c.type === "from_matches" &&
      typeof c.value === "string" &&
      META_PAGE_SOURCES.has(c.value.trim())
  );
}

function textConditions(trigger: TriggerLike): string[] {
  return (trigger.conditions ?? [])
    .filter(
      (c): c is ConditionLike & { value: string } =>
        (c.type === "contains" || c.type === "regex") &&
        typeof c.value === "string" &&
        c.value.trim().length > 0
    )
    .map((c) => c.value.trim().toLowerCase());
}

function pageFields(page: MetaPageFilterOption): string[] {
  return [page.pageId, page.pageName, page.label, page.instagramAccountId ?? null]
    .filter((field): field is string => typeof field === "string" && field.length > 0)
    .map((field) => field.toLowerCase());
}

function mentionsPage(conditionValue: string, page: MetaPageFilterOption): boolean {
  return pageFields(page).some((field) => field.includes(conditionValue));
}

export function flowMatchesMetaPage(
  definition: DefinitionLike | null | undefined,
  page: MetaPageFilterOption,
  pages: ReadonlyArray<MetaPageFilterOption>
): boolean {
  const metaTriggers = webhookTriggers(definition).filter(isMetaTrigger);
  if (metaTriggers.length === 0) return false;
  const values = metaTriggers.flatMap(textConditions);
  // No condition names any Page: the flow fires for every Page's events.
  if (!values.some((value) => pages.some((candidate) => mentionsPage(value, candidate)))) {
    return true;
  }
  return values.some((value) => mentionsPage(value, page));
}
