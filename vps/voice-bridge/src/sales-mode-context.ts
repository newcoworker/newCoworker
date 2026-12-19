/**
 * Sales-mode prompt fetch, the voice twin of the SMS worker's block.
 *
 * The playbook, prices, and tool flags live on the platform (plan config
 * is not on the box). The bridge asks
 * POST /api/internal/sales-mode-context with this box's gateway bearer.
 * Off, or any failure, answers null so call setup never waits past the
 * timeout, and a tenant who leaves sales mode off keeps the old prompt.
 *
 * Answers are cached in this process, per business and per surface
 * (inbound and outbound prompts are not the same text). A fresh entry is
 * returned with no network hop. Past the TTL the cached answer is still
 * returned immediately and a refresh runs in the background. A cold miss
 * waits on one fetch, bounded by VOICE_SALES_MODE_TIMEOUT_MS. A failed
 * fetch keeps the last good answer, or null when there has never been one.
 *
 * The app has no channel that can ping this process. Saving Sales mode
 * or the playbook shows up on the refresh after the TTL.
 * invalidateVoiceSalesModeCache drops one business inside this process
 * for a caller that shares it.
 */
export const VOICE_SALES_MODE_TIMEOUT_MS = 5_000

/** How long a stored answer is served with no background refresh. */
export const VOICE_SALES_MODE_CACHE_TTL_MS = 5 * 60 * 1000

export type VoiceSalesSurface = "voice_inbound" | "voice_outbound"

const SURFACES: readonly VoiceSalesSurface[] = ["voice_inbound", "voice_outbound"]

type CacheEntry = {
  prompt: string | null
  fetchedAt: number
}

type LoadParams = {
  appBaseUrl: string | undefined
  gatewayToken: string | undefined
  businessId: string
  surface: VoiceSalesSurface
  fetchImpl?: typeof fetch
  /** Test clock. Production uses Date.now. */
  now?: () => number
  /**
   * Per-conversation brand separation. Undefined is the inactive
   * tenant: the original cache key and request body, byte-identical.
   * A brand key caches that brand's prompt separately so one brand's
   * booking link never serves another brand's call. Null is an active
   * tenant whose call resolved to no brand: the prompt is fetched
   * fresh and never cached, because the server may still resolve a
   * brand from evidence captured mid-call.
   */
  brandCacheKey?: string | null
  /** Call identifiers the server resolves the brand from. Never a brand value. */
  callControlId?: string
  callerE164?: string
  businessNumberE164?: string
}

type FetchOutcome = { ok: true; prompt: string | null } | { ok: false }

const cache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<string | null>>()
const generations = new Map<string, number>()

function cacheKey(
  businessId: string,
  surface: VoiceSalesSurface,
  brandCacheKey?: string | null
): string {
  return brandCacheKey
    ? `${businessId}:${surface}:brand:${brandCacheKey}`
    : `${businessId}:${surface}`
}

function generation(key: string): number {
  return generations.get(key) ?? 0
}

function forget(key: string): void {
  cache.delete(key)
  inflight.delete(key)
  generations.set(key, generation(key) + 1)
}

/**
 * Drop cached sales-mode prompts. With a business id, only that tenant.
 * With none, the whole process. An in-flight response that lands after
 * this does not refill the cache.
 */
export function invalidateVoiceSalesModeCache(businessId?: string): void {
  const prefix = businessId ? `${businessId}:` : null
  const keys = new Set<string>([...cache.keys(), ...inflight.keys()])
  for (const key of keys) {
    if (prefix && !key.startsWith(prefix)) continue
    forget(key)
  }
}

async function fetchSalesMode(params: {
  base: string
  token: string
  businessId: string
  surface: VoiceSalesSurface
  fetchImpl: typeof fetch
  callControlId?: string
  callerE164?: string
  businessNumberE164?: string
}): Promise<FetchOutcome> {
  try {
    const res = await params.fetchImpl(`${params.base}/api/internal/sales-mode-context`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${params.token}`
      },
      body: JSON.stringify({
        businessId: params.businessId,
        surface: params.surface,
        ...(params.callControlId ? { callControlId: params.callControlId } : {}),
        ...(params.callerE164 ? { callerE164: params.callerE164 } : {}),
        ...(params.businessNumberE164
          ? { businessNumberE164: params.businessNumberE164 }
          : {})
      }),
      signal: AbortSignal.timeout(VOICE_SALES_MODE_TIMEOUT_MS)
    })
    if (!res.ok) {
      console.warn("voice-bridge: sales mode context answered", res.status)
      return { ok: false }
    }
    const payload = (await res.json().catch(() => null)) as {
      data?: { prompt?: string | null }
    } | null
    if (!payload || typeof payload !== "object") {
      console.warn("voice-bridge: sales mode context answered", res.status)
      return { ok: false }
    }
    const prompt = payload.data?.prompt
    const text = typeof prompt === "string" ? prompt.trim() : ""
    return { ok: true, prompt: text.length > 0 ? text : null }
  } catch (err) {
    console.warn(
      "voice-bridge: sales mode context unreachable (continuing without)",
      err instanceof Error ? err.message : String(err)
    )
    return { ok: false }
  }
}

async function fetchAndMaybeStore(params: LoadParams, key: string, gen: number): Promise<string | null> {
  const base = (params.appBaseUrl ?? "").trim().replace(/\/+$/, "")
  const token = (params.gatewayToken ?? "").trim()
  const result = await fetchSalesMode({
    base,
    token,
    businessId: params.businessId,
    surface: params.surface,
    fetchImpl: params.fetchImpl ?? fetch,
    callControlId: params.callControlId,
    callerE164: params.callerE164,
    businessNumberE164: params.businessNumberE164
  })
  if (generation(key) !== gen) {
    return result.ok ? result.prompt : null
  }
  if (!result.ok) {
    return cache.get(key)?.prompt ?? null
  }
  const fetchedAt = (params.now ?? Date.now)()
  cache.set(key, { prompt: result.prompt, fetchedAt })
  return result.prompt
}

function ensureFetch(params: LoadParams, key: string): Promise<string | null> {
  const existing = inflight.get(key)
  if (existing) return existing
  const gen = generation(key)
  const job = fetchAndMaybeStore(params, key, gen).finally(() => {
    if (inflight.get(key) === job) inflight.delete(key)
  })
  inflight.set(key, job)
  return job
}

export async function loadVoiceSalesModePrompt(params: LoadParams): Promise<string | null> {
  const base = (params.appBaseUrl ?? "").trim().replace(/\/+$/, "")
  const token = (params.gatewayToken ?? "").trim()
  if (!base || !token) return null

  // Active tenant, unresolved brand: fetch fresh, cache nothing.
  if (params.brandCacheKey === null) {
    const result = await fetchSalesMode({
      base,
      token,
      businessId: params.businessId,
      surface: params.surface,
      fetchImpl: params.fetchImpl ?? fetch,
      callControlId: params.callControlId,
      callerE164: params.callerE164,
      businessNumberE164: params.businessNumberE164
    })
    return result.ok ? result.prompt : null
  }

  const key = cacheKey(params.businessId, params.surface, params.brandCacheKey)
  const nowMs = (params.now ?? Date.now)()
  const entry = cache.get(key)
  if (entry && nowMs - entry.fetchedAt < VOICE_SALES_MODE_CACHE_TTL_MS) {
    return entry.prompt
  }
  if (entry) {
    void ensureFetch(params, key)
    return entry.prompt
  }
  return ensureFetch(params, key)
}

/** Fetch both surfaces once so the first call of each is usually a hit. */
export function prewarmVoiceSalesMode(params: Omit<LoadParams, "surface">): void {
  for (const surface of SURFACES) {
    void loadVoiceSalesModePrompt({ ...params, surface })
  }
}
