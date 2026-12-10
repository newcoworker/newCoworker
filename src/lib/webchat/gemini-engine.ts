/**
 * Platform-side direct-Gemini responder for the website chat widget
 * (chat_widget_settings.reply_engine = 'gemini').
 *
 * Produces one webchat reply CENTRALLY, no tenant VPS involved, with
 * structural parity to the box-hosted WebchatCoworker path:
 *
 *   * GROUNDING: the system prompt is buildAgentInstructions() over the
 *     SAME business_configs vault fields (identity → profile → soul →
 *     website → documents digest → memory) that deploy-client.sh seeds
 *     into the Rowboat agent, plus the SAME per-turn system blocks the
 *     enqueue route pre-built into webchat_jobs.input_messages (webchat
 *     preamble, datetime line, sessionRef, visitor context, history tail).
 *   * TOOLS: the identical restricted webchat_* surface, executed by
 *     src/lib/webchat/engine-tools.ts against the same cores and the same
 *     per-tool owner Settings gates as /api/rowboat/tool-call.
 *   * BUDGET: the shared AI spend fuse is checked BEFORE calling Google
 *     (over-cap → the owner's over_cap_behavior choice, read via
 *     getOverCapBehavior with a 'local' fallback on any read error: pause
 *     ends the job with no message, local sends the short handoff line
 *     once per session per cap period and then nothing; there is no local
 *     model centrally, so every over-cap local turn gets the handoff
 *     instead of a local reply), and every billed token meters into
 *     owner_chat_model_spend via meterGeminiSpendForBusiness, the fuse,
 *     credit grants, and the spend-velocity watchdog all see one number.
 *
 * Invoked inline by /api/widget/poll after it claims a queued job (see
 * claimWebchatJobForPlatform). Kept engine-only: job/session persistence
 * stays in the route + db helpers.
 */

import {
  buildFunctionResponseContent,
  geminiChatStep,
  type GeminiChatContent,
  type GeminiChatStepParams,
  type GeminiChatStepResult
} from "@/lib/gemini-chat";
import { buildAgentInstructions } from "@/lib/vps/sync-vault";
import {
  listOpenConflicts,
  type KnowledgeConflictRow
} from "@/lib/knowledge-contradictions/store";
import { customerLanguageLine } from "@/lib/i18n/customer-language";
import {
  AVAILABILITY_CONFIRMATION_PROMPT_LINE,
  NO_EM_DASH_PROMPT_LINE,
  US_SPELLING_PROMPT_LINE
} from "../../../supabase/functions/_shared/sms_prompt_lines";
import {
  customerTextWithHistory,
  guardOutgoingTimeConfirmation
} from "@/lib/calendar-tools/availability-guard";
import {
  getBusinessCustomerLanguages,
  type BusinessCustomerLanguages
} from "@/lib/db/business-language";
import { getBusinessConfig, type ConfigRow } from "@/lib/db/configs";
import { getBusinessBrandConfig, getOverCapBehavior } from "@/lib/db/businesses";
import {
  getContactBrandSignals,
  type ContactBrandSignals
} from "@/lib/db/contact-brand";
import { resolveConversationBrand } from "@/lib/brand-resolver";
import type { BrandConfig } from "@/lib/brand-config";
import type { BrandIdentity } from "@/lib/brand-sections";
import { coerceOwnerPhoneToE164 } from "@/lib/phone/e164";
import {
  getWebchatSessionById,
  updateWebchatSessionBrand,
  type WebchatSessionRow
} from "@/lib/webchat/db";
import { LOCAL_HANDOFF_LINE, type OverCapBehavior } from "@/lib/dashboard-chat/local-gate";
import { sendCapAlertOnce } from "../../../supabase/functions/_shared/cap_alerts";
import { createSupabaseServiceClient } from "@/lib/supabase/server";
import { notificationsWebhookBearer } from "@/lib/notifications/webhook-bearer";
import { getChatSpendSnapshotForBusiness, type ChatSpendSnapshot } from "@/lib/db/chat-usage";
import { listBusinessDocuments, type BusinessDocumentRow } from "@/lib/documents/db";
import { buildDocumentsDigestMd } from "@/lib/documents/core";
import {
  estimateGeminiCostMicrosFromChars,
  geminiCostMicrosFromUsage,
  meterGeminiSpendForBusiness
} from "@/lib/billing/ai-spend-meter";
import type { GeminiUsage } from "@/lib/gemini-generate-content";
import {
  executeWebchatEngineTool,
  WEBCHAT_TOOL_DECLARATIONS,
  type WebchatToolExecutorDeps,
  type WebchatToolResult
} from "@/lib/webchat/engine-tools";
import { appendSpokenTurn, appendToolOffer } from "@/lib/calendar-tools/booking-slot-conversation";
import type { SlotReplayEvent } from "@/lib/calendar-tools/booking-slot-choice";
import type { PlanTier } from "@/lib/plans/tier";
import { logger } from "@/lib/logger";

/**
 * Default model matches the box path: WebchatCoworker is seeded with
 * $smsModel = SMS_CHAT_MODEL (default gemini-2.5-flash-lite in
 * deploy-client.sh), same model, same answers.
 */
export const WEBCHAT_ENGINE_DEFAULT_MODEL = "gemini-2.5-flash-lite";

export function webchatEngineModel(
  env: Record<string, string | undefined> = process.env
): string {
  return env.WEBCHAT_GEMINI_ENGINE_MODEL?.trim() || WEBCHAT_ENGINE_DEFAULT_MODEL;
}

/** Tool rounds per turn (each round may carry several parallel calls). */
export const WEBCHAT_ENGINE_MAX_TOOL_ROUNDS = 4;

/** Whole-turn deadline, poll route maxDuration is 60s; leave headroom. */
export const WEBCHAT_ENGINE_TURN_TIMEOUT_MS = 30_000;

export type WebchatJobInputMessage = {
  role: "user" | "assistant" | "system";
  content: string;
};

/**
 * Split the enqueue route's pre-built Rowboat input into the system blocks
 * (preamble, datetime, sessionRef, visitor, history tail) and the new
 * `[Webchat]` user turn. Rowboat consumed these as a messages array;
 * Gemini gets the system blocks in systemInstruction and the user turn as
 * the sole content, semantically identical (every system block was
 * turn-independent context).
 */
export function splitWebchatJobInput(messages: WebchatJobInputMessage[]): {
  systemBlocks: string[];
  userTurn: string | null;
} {
  const systemBlocks: string[] = [];
  let userTurn: string | null = null;
  for (const m of messages) {
    if (!m || typeof m.content !== "string") continue;
    if (m.role === "system" && m.content.trim().length > 0) {
      systemBlocks.push(m.content);
    } else if (m.role === "user") {
      // Last user entry wins, the builder emits exactly one.
      userTurn = m.content;
    }
  }
  return { systemBlocks, userTurn };
}

export type RunWebchatGeminiTurnArgs = {
  businessId: string;
  /**
   * The job's pre-built input. Callers pass stateless_input_messages when
   * present, else input_messages, the same precedence the chat-worker
   * uses for its always-stateless turns.
   */
  inputMessages: WebchatJobInputMessage[];
  tier: PlanTier | null;
  /** Widget session. Offered slots are stored against this so the next turn still has them. */
  sessionId?: string | null;
};

export type WebchatGeminiTurnDeps = {
  fetchConfig?: (businessId: string) => Promise<ConfigRow | null>;
  fetchDocuments?: (businessId: string) => Promise<BusinessDocumentRow[]>;
  fetchConflicts?: (businessId: string) => Promise<KnowledgeConflictRow[]>;
  getSpendSnapshot?: (
    businessId: string,
    tier: PlanTier | null
  ) => Promise<ChatSpendSnapshot>;
  chatStep?: (params: GeminiChatStepParams) => Promise<GeminiChatStepResult>;
  executeTool?: (
    businessId: string,
    name: string,
    args: unknown,
    deps?: Pick<WebchatToolExecutorDeps, "slotGuard">
  ) => Promise<WebchatToolResult>;
  loadSlotEvents?: (businessId: string, sessionId: string) => Promise<SlotReplayEvent[]>;
  saveSlotEvents?: (
    businessId: string,
    sessionId: string,
    events: SlotReplayEvent[]
  ) => Promise<boolean>;
  meter?: typeof meterGeminiSpendForBusiness;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  getCustomerLanguages?: (businessId: string) => Promise<BusinessCustomerLanguages>;
  /** Injectable over-cap choice read (tests). Defaults to the real read. */
  getOverCapBehavior?: (businessId: string) => Promise<OverCapBehavior>;
  /**
   * Injectable cap-reached alert (tests). Defaults to the real
   * sendCapAlertOnce call (kind chat_spend, once per period).
   */
  fireCapAlert?: (alert: {
    businessId: string;
    periodStart: string;
    overCapBehavior: OverCapBehavior;
    spendMicros: number;
  }) => Promise<void>;
  /**
   * Injectable once-per-session-per-period handoff check (tests).
   * Defaults to the real webchat_messages lookup: a handoff line
   * already delivered to this session in this cap period. Never
   * throws: a lookup blip sends the line again rather than silencing
   * the visitor.
   */
  hasSentLocalHandoff?: (check: {
    businessId: string;
    sessionId: string;
    periodStart: string;
  }) => Promise<boolean>;
  /**
   * Injectable brand-config read (tests). Defaults to the real
   * businesses.brand_config read. Null = single-brand tenant.
   */
  fetchBrandConfig?: (businessId: string) => Promise<BrandConfig | null>;
  /**
   * Injectable contact brand-signals read (tests): the contact's tags
   * and lead source for the session's captured visitor phone. Defaults
   * to the real contacts read.
   */
  fetchContactBrandSignals?: (
    businessId: string,
    customerE164: string
  ) => Promise<ContactBrandSignals | null>;
  /**
   * Injectable session read (tests). Defaults to the real
   * webchat_sessions lookup by id. The lookup needs no business id:
   * the session id is the primary key.
   */
  fetchSession?: (sessionId: string) => Promise<WebchatSessionRow | null>;
  /**
   * Injectable resolved-brand persist (tests). Defaults to the real
   * webchat_sessions.brand update.
   */
  persistSessionBrand?: (sessionId: string, brand: string | null) => Promise<void>;
};

export type WebchatGeminiTurnResult = {
  reply: string;
  /** True when the shared AI budget refused the turn (no Gemini call). */
  refusedOverCap: boolean;
  /**
   * True when the turn was suppressed entirely: the caller must send no
   * outbound message and persist no reply. Only ever set alongside
   * refusedOverCap.
   */
  suppressedOverCap: boolean;
  /** Tool rounds actually executed (telemetry). */
  toolRounds: number;
  /** Model that answered (or would have answered) the turn. */
  model: string;
  /** Billed tokens summed across every step; null when Google sent none. */
  usage: GeminiUsage | null;
  /**
   * Micro-USD this turn cost, the SAME number the AI-budget meter records
   * (exact token math when usage exists, chars/4 estimate otherwise), so
   * per-conversation stats and the shared pool always agree. 0 for an
   * over-cap refusal (no Gemini call).
   */
  costMicros: number;
};

/**
 * Resolve this session's brand for the turn (per-conversation brand
 * separation). Evidence in resolver order: the contact's tags and lead
 * source (via the session's captured visitor phone), then the brand
 * already stored on the session row. The page_id, flow, and
 * inbound-number sources do not apply to webchat (no Meta page, flow
 * context, or inbound number on this surface). Never throws: any read
 * failure resolves to null (primary brand only, fail-closed).
 *
 * The visitor phone is stored as typed (pre-chat or captured). It is
 * coerced to E.164 before the contact lookup, and the lookup is skipped
 * when it cannot be coerced, so a filter-injection-shaped value never
 * reaches the contact read and a typed number like 602-555-0199 still
 * matches the stored E.164 row.
 *
 * Returns the brand identity (key plus display name): section headings
 * name the brand while the resolver returns the key, so the instructions
 * need both strings to match.
 */
async function resolveWebchatSessionBrand(args: {
  businessId: string;
  session: WebchatSessionRow | null;
  fetchBrandConfig: (businessId: string) => Promise<BrandConfig | null>;
  fetchContactBrandSignals: (
    businessId: string,
    customerE164: string
  ) => Promise<ContactBrandSignals | null>;
}): Promise<BrandIdentity | null> {
  const sessionId = args.session?.id;
  try {
    if (!args.session) return null;
    const config = await args.fetchBrandConfig(args.businessId);
    if (!config) return null;
    const phone = coerceOwnerPhoneToE164(args.session.visitor_phone);
    const signals = phone
      ? await args.fetchContactBrandSignals(args.businessId, phone)
      : null;
    const key = resolveConversationBrand({
      config,
      contactTags: signals?.tags ?? null,
      contactLeadSource: signals?.leadSource ?? null,
      storedBrand: args.session.brand ?? null
    });
    if (!key) return null;
    // Total: the resolver only returns a key the config defines, so the
    // definition is always present; a miss would throw here, inside the
    // try, and degrade to null rather than fail the turn.
    const displayName = config.brands.find((b) => b.key === key)!.displayName;
    return { key, displayName };
  } catch (err) {
    logger.warn("webchat gemini-engine: brand resolution failed; continuing without brand", {
      businessId: args.businessId,
      sessionId,
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
}

/**
 * Run one widget turn against Gemini directly.
 *
 * Throws (after metering whatever Google already billed) on:
 *   * `webchat_engine_no_key`, no GOOGLE_API_KEY/GEMINI_API_KEY in env
 *   * `webchat_engine_no_input`, job carried no user turn
 *   * `webchat_engine_no_reply`, the model never produced text
 *   * any `gemini_http_*` transport error from the step client
 * The caller maps a throw to the job's error path (the widget shows its
 * honest retry copy).
 */
export async function runWebchatGeminiTurn(
  args: RunWebchatGeminiTurnArgs,
  deps: WebchatGeminiTurnDeps = {}
): Promise<WebchatGeminiTurnResult> {
  /* c8 ignore start -- production default deps; tests inject explicit deps */
  const fetchConfig = deps.fetchConfig ?? getBusinessConfig;
  const fetchDocuments =
    deps.fetchDocuments ??
    ((businessId: string) => listBusinessDocuments(businessId));
  const fetchConflicts = deps.fetchConflicts ?? listOpenConflicts;
  const getSpendSnapshot =
    deps.getSpendSnapshot ??
    ((businessId: string, tier: PlanTier | null) =>
      getChatSpendSnapshotForBusiness(businessId, undefined, tier));
  const chatStep = deps.chatStep ?? geminiChatStep;
  const executeTool = deps.executeTool ?? executeWebchatEngineTool;
  const meter = deps.meter ?? meterGeminiSpendForBusiness;
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const getCustomerLanguages = deps.getCustomerLanguages ?? getBusinessCustomerLanguages;
  const loadSlotEvents = deps.loadSlotEvents ?? (async () => [] as SlotReplayEvent[]);
  const saveSlotEvents = deps.saveSlotEvents ?? (async () => false);
  // The raw behavior read; the use site below catches a failure and falls
  // back to 'local', Brian's default (same as the dashboard route, the SMS
  // worker, and the chat worker).
  const readOverCapBehavior = deps.getOverCapBehavior ?? getOverCapBehavior;
  // The cap-reached alert, fired at over-cap detection in either mode.
  // Never throws: a failed alert must not fail the turn.
  const fireCapAlert =
    deps.fireCapAlert ??
    (async (alert: {
      businessId: string;
      periodStart: string;
      overCapBehavior: OverCapBehavior;
      spendMicros: number;
    }) => {
      try {
        const db = await createSupabaseServiceClient();
        await sendCapAlertOnce(db, {
          businessId: alert.businessId,
          kind: "chat_spend",
          periodKey: alert.periodStart,
          notifyUrl: `${process.env.NEXT_PUBLIC_SUPABASE_URL ?? ""}/functions/v1/notifications`,
          bearer: notificationsWebhookBearer(),
          payload: {
            surface: "webchat",
            over_cap_behavior: alert.overCapBehavior,
            spend_micros: alert.spendMicros
          }
        });
      } catch (err) {
        logger.warn("webchat gemini-engine: cap-reached alert failed", {
          businessId: alert.businessId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    });
  // The handoff dedupe: a handoff line already delivered to this session
  // in this cap period. Webchat has no stored thread language (anonymous
  // visitors), so the line is the English LOCAL_HANDOFF_LINE, the same
  // copy the box chat-worker sends on this surface, and the dedupe keys
  // on that exact copy. Fail open: a lookup blip sends the line again
  // rather than silencing the visitor.
  const hasSentLocalHandoff =
    deps.hasSentLocalHandoff ??
    (async (check: { businessId: string; sessionId: string; periodStart: string }) => {
      if (!check.sessionId) return false;
      try {
        const db = await createSupabaseServiceClient();
        const { data, error } = await db
          .from("webchat_messages")
          .select("id")
          .eq("business_id", check.businessId)
          .eq("session_id", check.sessionId)
          .eq("role", "assistant")
          .eq("content", LOCAL_HANDOFF_LINE)
          .gte("created_at", check.periodStart)
          .limit(1);
        if (error) {
          logger.warn("webchat gemini-engine: handoff lookup failed; sending the line", {
            businessId: check.businessId,
            sessionId: check.sessionId,
            error: error.message
          });
          return false;
        }
        return Array.isArray(data) && data.length > 0;
      } catch (err) {
        logger.warn("webchat gemini-engine: handoff lookup failed; sending the line", {
          businessId: check.businessId,
          sessionId: check.sessionId,
          error: err instanceof Error ? err.message : String(err)
        });
        return false;
      }
    });
  const fetchBrandConfig = deps.fetchBrandConfig ?? getBusinessBrandConfig;
  const fetchContactBrandSignals =
    deps.fetchContactBrandSignals ?? getContactBrandSignals;
  const fetchSession = deps.fetchSession ?? getWebchatSessionById;
  const persistSessionBrand =
    deps.persistSessionBrand ?? updateWebchatSessionBrand;
  /* c8 ignore stop */

  const apiKey = env.GOOGLE_API_KEY ?? env.GEMINI_API_KEY ?? "";
  if (!apiKey) throw new Error("webchat_engine_no_key");

  const { systemBlocks, userTurn } = splitWebchatJobInput(args.inputMessages);
  if (!userTurn || userTurn.trim().length === 0) {
    throw new Error("webchat_engine_no_input");
  }

  const model = webchatEngineModel(env);

  // Shared AI budget fuse FIRST, an over-cap tenant's anonymous traffic
  // must not bill Gemini at all. Central has no local model to degrade to,
  // so the owner's over_cap_behavior decides: pause ends the job with no
  // message, local sends the short handoff line once per session per cap
  // period (same copy the box chat-worker sends on this surface), then
  // nothing. The cap alert fires at detection, in either mode.
  const snapshot = await getSpendSnapshot(args.businessId, args.tier);
  if (snapshot.spendMicros >= snapshot.effectiveCapMicros) {
    const overCapBehavior = await readOverCapBehavior(args.businessId).catch(
      () => "local" as OverCapBehavior
    );
    await fireCapAlert({
      businessId: args.businessId,
      periodStart: snapshot.periodStart,
      overCapBehavior,
      spendMicros: snapshot.spendMicros
    });
    if (overCapBehavior === "pause") {
      // Pause: no AI-generated reply on any channel, not even the
      // visitor-facing refusal. The caller ends the job with no outbound
      // message when suppressedOverCap is set.
      logger.warn("webchat gemini-engine: over-cap turn suppressed in pause mode; no reply sent", {
        businessId: args.businessId
      });
      return {
        reply: "",
        refusedOverCap: true,
        suppressedOverCap: true,
        toolRounds: 0,
        model,
        usage: null,
        costMicros: 0
      };
    }
    // Local mode has no local model on this surface, so every over-cap
    // turn is one the free model cannot answer: the first turn in a
    // session per cap period gets the short handoff line, later turns
    // get nothing (suppressed, same shape as pause, so the caller ends
    // the job with no outbound message). The cap alert already fired
    // above, in either mode.
    if (
      await hasSentLocalHandoff({
        businessId: args.businessId,
        sessionId: args.sessionId ?? "",
        periodStart: snapshot.periodStart
      })
    ) {
      logger.warn(
        "webchat gemini-engine: over-cap local turn suppressed; handoff already sent this period",
        { businessId: args.businessId }
      );
      return {
        reply: "",
        refusedOverCap: true,
        suppressedOverCap: true,
        toolRounds: 0,
        model,
        usage: null,
        costMicros: 0
      };
    }
    return {
      reply: LOCAL_HANDOFF_LINE,
      refusedOverCap: true,
      suppressedOverCap: false,
      toolRounds: 0,
      model,
      usage: null,
      costMicros: 0
    };
  }

  // Grounding: the agent instructions exactly as the vault sync would seed
  // them, then the per-turn system blocks. Documents are best-effort (same
  // rationale as the knowledge lookup: a digest failure must not kill the
  // turn, the document_share tool still resolves titles server-side).
  const [config, documents, openConflicts, customerLanguages] = await Promise.all([
    fetchConfig(args.businessId),
    fetchDocuments(args.businessId).catch((err) => {
      logger.warn("webchat gemini-engine: document digest failed; continuing without", {
        businessId: args.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
      return [] as BusinessDocumentRow[];
    }),
    // Same best-effort rule as the vault sync: an open-conflicts read
    // failure turns the hold-off note off for this turn (the next turn
    // re-reads), it never fails the turn. Without the read the agent
    // would quote a disputed value as settled.
    fetchConflicts(args.businessId).catch((err) => {
      logger.warn("webchat gemini-engine: open conflicts read failed; continuing without hold-off note", {
        businessId: args.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
      return [] as KnowledgeConflictRow[];
    }),
    getCustomerLanguages(args.businessId)
  ]);
  const documentsMd = buildDocumentsDigestMd(documents, now());
  // Brand attribution (per-conversation brand separation): resolve which
  // brand this session belongs to and pass it into the instructions
  // so only that brand's sections are injected. Best-effort: a session
  // read or brand resolution failure resolves to null (primary brand
  // only, fail-closed) and the turn proceeds. The resolved brand is
  // persisted on the session row so later turns stay consistent; a
  // persist failure is logged and never fails the turn (the next turn
  // re-resolves from the live evidence).
  const session = args.sessionId
    ? await fetchSession(args.sessionId).catch((err) => {
        logger.warn("webchat gemini-engine: session read failed; continuing without brand", {
          businessId: args.businessId,
          sessionId: args.sessionId,
          error: err instanceof Error ? err.message : String(err)
        });
        return null;
      })
    : null;
  const sessionBrand = await resolveWebchatSessionBrand({
    businessId: args.businessId,
    session,
    fetchBrandConfig,
    fetchContactBrandSignals
  });
  if (sessionBrand !== null && session && sessionBrand.key !== (session.brand ?? null)) {
    try {
      await persistSessionBrand(session.id, sessionBrand.key);
    } catch (err) {
      logger.warn("webchat gemini-engine: brand persist failed; continuing without", {
        businessId: args.businessId,
        sessionId: session.id,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }
  const instructions = buildAgentInstructions(
    {
      soul_md: config?.soul_md ?? "",
      identity_md: config?.identity_md ?? "",
      memory_md: config?.memory_md ?? "",
      website_md: config?.website_md ?? "",
      profile_md: config?.profile_md ?? ""
    },
    documentsMd,
    openConflicts,
    { brand: sessionBrand }
  );
  const languageLine = customerLanguageLine({
    detected: undefined,
    defaultLang: customerLanguages.defaultLanguage,
    supported: customerLanguages.supported
  });
  // Platform-wide writing rule (README "NO EM DASHES"): AI output on every
  // surface carries the punctuation instruction.
  const systemInstruction = [
    instructions,
    languageLine,
    ...systemBlocks,
    AVAILABILITY_CONFIRMATION_PROMPT_LINE,
    NO_EM_DASH_PROMPT_LINE,
    US_SPELLING_PROMPT_LINE
  ]
    .filter(Boolean)
    .join("\n\n");

  const contents: GeminiChatContent[] = [
    { role: "user", parts: [{ text: userTurn }] }
  ];

  let slotEvents: SlotReplayEvent[] = [];
  const persistSlots = async (events: SlotReplayEvent[]) => {
    if (!args.sessionId) return;
    try {
      await saveSlotEvents(args.businessId, args.sessionId, events);
    } catch (err) {
      logger.warn("webchat gemini-engine: slot log save failed", {
        businessId: args.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  };
  if (args.sessionId) {
    try {
      slotEvents = await loadSlotEvents(args.businessId, args.sessionId);
    } catch (err) {
      logger.warn("webchat gemini-engine: slot log load failed", {
        businessId: args.businessId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
    slotEvents = appendSpokenTurn(slotEvents, "caller", userTurn, now());
    await persistSlots(slotEvents);
  }

  const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort(), WEBCHAT_ENGINE_TURN_TIMEOUT_MS);

  // Aggregate billed tokens across every step; meter ONCE in finally so a
  // mid-loop transport error still records what Google already billed.
  const usageTotal: GeminiUsage = { promptTokens: 0, outputTokens: 0 };
  let sawUsage = false;
  let outputCharsEstimate = 0;
  let toolRounds = 0;

  // The turn's cost, mirrored from the meter's own math so the number the
  // caller persists per conversation equals the number the pool records.
  const currentCostMicros = () =>
    sawUsage
      ? geminiCostMicrosFromUsage(model, usageTotal)
      : estimateGeminiCostMicrosFromChars(
          model,
          systemInstruction.length + userTurn.length,
          outputCharsEstimate
        );

  try {
    for (let round = 0; round <= WEBCHAT_ENGINE_MAX_TOOL_ROUNDS; round++) {
      const isFinalRound = round === WEBCHAT_ENGINE_MAX_TOOL_ROUNDS;
      const step = await chatStep({
        apiKey,
        model,
        systemInstruction,
        contents,
        // Withhold tools on the last round so the model MUST produce text
        // instead of requesting a call nobody will execute.
        tools: isFinalRound ? [] : WEBCHAT_TOOL_DECLARATIONS,
        // 2.5-flash-lite does not think unless asked. "minimal" becomes
        // thinkingBudget 0 on this default (explicit off, same cost as
        // today) and thinkingLevel minimal if WEBCHAT_GEMINI_ENGINE_MODEL
        // points at a 3.x id. temperature stays at 0.3: the Gemini 2.5
        // default is 1, and this public widget has always run cooler than
        // that. The client drops temperature when the model is Gemini 3.
        temperature: 0.3,
        thinkingLevel: "minimal",
        signal: abort.signal
      });
      if (step.usage) {
        usageTotal.promptTokens += step.usage.promptTokens;
        usageTotal.outputTokens += step.usage.outputTokens;
        sawUsage = true;
      }
      if (step.text) outputCharsEstimate += step.text.length;

      if (step.functionCalls.length > 0 && step.modelContent && !isFinalRound) {
        toolRounds += 1;
        const results: Array<{ name: string; response: unknown }> = [];
        for (const call of step.functionCalls) {
          let result: WebchatToolResult;
          try {
            const booking = call.name.endsWith("calendar_book_appointment");
            result = booking
              ? await executeTool(args.businessId, call.name, call.args, {
                  slotGuard: { events: slotEvents }
                })
              : await executeTool(args.businessId, call.name, call.args);
          } catch (err) {
            // One broken tool must not kill the turn, the model gets a
            // structured failure to explain, same as the webhook path.
            logger.warn("webchat gemini-engine: tool handler failed", {
              businessId: args.businessId,
              tool: call.name,
              error: err instanceof Error ? err.message : String(err)
            });
            result = { ok: false, detail: "internal_error" };
          }
          const nextSlots = appendToolOffer(slotEvents, call.name, result, now());
          if (nextSlots !== slotEvents) {
            slotEvents = nextSlots;
            await persistSlots(slotEvents);
          }
          results.push({ name: call.name, response: result });
        }
        contents.push(step.modelContent);
        contents.push(buildFunctionResponseContent(results));
        continue;
      }

      if (step.text && step.text.trim().length > 0) {
        slotEvents = appendSpokenTurn(slotEvents, "assistant", step.text.trim(), now());
        await persistSlots(slotEvents);
        const guarded = await guardOutgoingTimeConfirmation({
          businessId: args.businessId,
          reply: step.text.trim(),
          customerText: customerTextWithHistory({
            current: userTurn,
            historyText: systemBlocks.join("\n")
          })
        });
        return {
          reply: guarded.reply,
          refusedOverCap: false,
          suppressedOverCap: false,
          toolRounds,
          model,
          usage: sawUsage ? { ...usageTotal } : null,
          costMicros: currentCostMicros()
        };
      }
      // No text and no executable calls: an empty/thinking-only step.
      // Retrying the same contents would just re-bill the same emptiness.
      throw new Error("webchat_engine_no_reply");
    }
    // The final tools-off round either returned text above or threw.
    /* c8 ignore next 2 -- unreachable: the isFinalRound step always hits a return/throw */
    throw new Error("webchat_engine_no_reply");
  } finally {
    clearTimeout(deadline);
    const billedSomething = sawUsage
      ? usageTotal.promptTokens + usageTotal.outputTokens > 0
      : outputCharsEstimate > 0 || toolRounds > 0;
    if (billedSomething) {
      // meterGeminiSpendForBusiness is best-effort and never throws.
      await meter({
        businessId: args.businessId,
        model,
        surface: "webchat_gemini_engine",
        usage: sawUsage ? usageTotal : null,
        inputChars: systemInstruction.length + userTurn.length,
        outputChars: outputCharsEstimate
      });
    }
  }
}
