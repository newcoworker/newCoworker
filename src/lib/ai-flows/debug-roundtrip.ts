/**
 * Debug fields a dashboard save may echo.
 *
 * Only an existing `max` window is round-tripped, so a tenant save of a flow
 * that already has one does not strip it. `off` and `screens` are omitted:
 * an explicit level overrides the screenshot checkbox, and the checkbox is
 * the control tenants have. A new draft passes nothing, so max is not copied
 * onto a flow that has no window to preserve.
 */
export function preservedDebugMax(
  options: { debugLevel?: string | null; debugMaxUntil?: string | null } | null | undefined
): { debugLevel: "max"; debugMaxUntil?: string } | Record<string, never> {
  if (options?.debugLevel !== "max") return {};
  const until = options.debugMaxUntil;
  if (typeof until === "string" && until.length > 0) {
    return { debugLevel: "max", debugMaxUntil: until };
  }
  return { debugLevel: "max" };
}
