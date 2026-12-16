import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { customerLanguageLine } from "../vps/voice-bridge/src/customer-language-line";
import {
  buildLiveSpeechConfig,
  connectGeminiLiveWithFallback,
  firstAudioLatencyMs,
  GEMINI_LIVE_MODEL_DEFAULT,
  GEMINI_LIVE_MODEL_FALLBACK,
  LIVE1_OMITTED_SETUP_KEYS,
  liveConnectCloseIsCommitted,
  liveConnectExtras,
  liveThinkingAllowsBlockingTools,
  deployLiveModelEnv,
  planPreservedLiveModelEnv,
  resolveGeminiLiveModel
} from "../vps/voice-bridge/src/live-model";
import {
  buildVoiceToolDeclarations,
  withBlockingToolBehavior
} from "../vps/voice-bridge/src/tool-declarations";

describe("resolveGeminiLiveModel", () => {
  it("defaults to Gemini Live 1 and falls back to gemini-3.8-live", () => {
    expect(resolveGeminiLiveModel(undefined)).toEqual({
      model: GEMINI_LIVE_MODEL_DEFAULT,
      fallback: GEMINI_LIVE_MODEL_FALLBACK,
      rejected: null
    });
    expect(resolveGeminiLiveModel("  ")).toEqual({
      model: "gemini-live-1",
      fallback: "gemini-3.8-live",
      rejected: null
    });
    expect(GEMINI_LIVE_MODEL_DEFAULT).toBe("gemini-live-1");
    expect(GEMINI_LIVE_MODEL_FALLBACK).toBe("gemini-3.8-live");
  });

  it("migrates a baked gemini-3.8-live env, and keeps it only when asked", () => {
    expect(resolveGeminiLiveModel("gemini-3.8-live")).toEqual({
      model: "gemini-live-1",
      fallback: "gemini-3.8-live",
      rejected: null
    });
    expect(resolveGeminiLiveModel("gemini-3.8-live", "1")).toEqual({
      model: "gemini-3.8-live",
      fallback: null,
      rejected: null
    });
    expect(resolveGeminiLiveModel("gemini-live-1", "1").fallback).toBe("gemini-3.8-live");
  });

  it("migrates a baked gemini-3.1-flash-live-preview env, and keeps it only when asked", () => { // pragma: allowlist secret
    expect(resolveGeminiLiveModel("gemini-3.1-flash-live-preview")).toEqual({ // pragma: allowlist secret
      model: "gemini-live-1",
      fallback: "gemini-3.8-live",
      rejected: null
    });
    expect(resolveGeminiLiveModel("  gemini-3.1-flash-live-preview  ", "0")).toEqual({ // pragma: allowlist secret
      model: "gemini-live-1",
      fallback: "gemini-3.8-live",
      rejected: null
    });
    expect(resolveGeminiLiveModel("gemini-3.1-flash-live-preview", "1")).toEqual({ // pragma: allowlist secret
      model: "gemini-3.1-flash-live-preview", // pragma: allowlist secret
      fallback: "gemini-3.8-live",
      rejected: null
    });
  });

  it("honors another explicit live id and still falls back to 3.8-live", () => {
    expect(resolveGeminiLiveModel("gemini-4-live")).toEqual({
      model: "gemini-4-live",
      fallback: "gemini-3.8-live",
      rejected: null
    });
  });

  it("rejects duplex, translate, transcribe, and extended-thinking before connect", () => {
    for (const rejected of [
      "gemini-live-duplex-1",
      "gemini-3.5-live-translate-preview",
      "gemini-3.5-transcribe-live",
      "gemini-3.8-live-extended-thinking"
    ]) {
      expect(resolveGeminiLiveModel(rejected)).toEqual({
        model: "gemini-live-1",
        fallback: "gemini-3.8-live",
        rejected
      });
    }
  });
});

describe("Live 1 session setup", () => {
  it("uses MINIMAL thinking so the first audio stays on the fast path", () => {
    expect(liveConnectExtras("gemini-live-1")).toEqual({
      thinkingConfig: { thinkingLevel: "MINIMAL" }
    });
    expect(liveConnectExtras("gemini-3.8-live")).toEqual({});
    expect(liveConnectExtras("gemini-3.1-flash-live-preview")).toEqual({}); // pragma: allowlist secret
    expect(liveConnectExtras("gemini-4-live")).toEqual({});
    expect(firstAudioLatencyMs(1_000, 1_180)).toBe(180);
    expect(firstAudioLatencyMs(1_000, 999)).toBeNull();
    expect(firstAudioLatencyMs(Number.NaN, 1_000)).toBeNull();
  });

  it("keeps multi-step booking and lookup tools BLOCKING", () => {
    expect(liveThinkingAllowsBlockingTools("gemini-live-1")).toBe(true); // pragma: allowlist secret
    expect(liveThinkingAllowsBlockingTools("gemini-3.8-live")).toBe(true); // pragma: allowlist secret
    const stamped = withBlockingToolBehavior(buildVoiceToolDeclarations());
    for (const name of [
      "business_knowledge_lookup",
      "customer_lookup_by_phone",
      "calendar_find_slots",
      "calendar_book_appointment"
    ]) {
      expect(stamped.find((decl) => decl.name === name)?.behavior).toBe("BLOCKING");
    }
  });

  it("does not pin a language code, so a caller can switch language mid-call", () => {
    const speech = buildLiveSpeechConfig("Kore");
    expect(speech).toEqual({
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } }
    });
    expect(JSON.stringify(speech)).not.toContain("languageCode");
    const line = customerLanguageLine({ supported: ["en", "es"] });
    expect(line).toContain("en and es supported");
    expect(line).toContain("If they switch languages mid-conversation");
  });

  it("omits explicit cache, history, affective dialog, and proactiveAudio: false", () => {
    const extras = liveConnectExtras("gemini-live-1") as Record<string, unknown>;
    for (const key of LIVE1_OMITTED_SETUP_KEYS) {
      expect(extras).not.toHaveProperty(key);
    }
    expect(extras).not.toHaveProperty("cachedContent");
  });
});

describe("voice bridge wiring", () => {
  const root = join(__dirname, "..");

  it("opens Live 1 with MINIMAL thinking and a connect fallback", () => {
    const bridge = readFileSync(join(root, "vps/voice-bridge/src/gemini-telnyx-bridge.ts"), "utf8");
    const index = readFileSync(join(root, "vps/voice-bridge/src/index.ts"), "utf8");
    expect(bridge).toContain("connectGeminiLiveWithFallback");
    expect(bridge).toContain("liveConnectExtras(model)");
    expect(bridge).toContain("ThinkingLevel.MINIMAL");
    expect(bridge).toContain("buildLiveSpeechConfig");
    expect(index).toContain("process.env.GEMINI_LIVE_KEEP_MODEL");
    expect(index).toContain("resolveGeminiLiveModel(");
    expect(bridge).toContain("liveConnectCloseIsCommitted");
    expect(bridge).toContain("committedAttempt = mine");
    const onerror = bridge.slice(bridge.indexOf("onerror:"), bridge.indexOf("onclose:"));
    expect(onerror.indexOf("liveConnectCloseIsCommitted")).toBeGreaterThan(-1);
    expect(onerror.indexOf("liveConnectCloseIsCommitted")).toBeLessThan(
      onerror.indexOf("transcriptRecorder.finalize")
    );
    const onclose = bridge.slice(bridge.indexOf("onclose:"), bridge.indexOf("session = opened.session"));
    expect(onclose.indexOf("liveConnectCloseIsCommitted")).toBeLessThan(onclose.indexOf("ended ="));
    expect(onclose.indexOf("liveConnectCloseIsCommitted")).toBeLessThan(onclose.indexOf("onLiveClose"));
    const deploy = readFileSync(join(root, "vps/scripts/deploy-client.sh"), "utf8");
    expect(deploy).toContain('"${GEMINI_LIVE_MODEL:-}" = "gemini-3.8-live"');
    expect(deploy).toContain('"${GEMINI_LIVE_MODEL:-}" = "gemini-3.1-flash-live-preview"'); // pragma: allowlist secret
    expect(deploy).toContain("GEMINI_LIVE_MODEL=\"\"");
    expect(deploy).not.toContain("effective_gemini_live_keep_model=1");
    expect(deploy).toContain("GEMINI_LIVE_KEEP_MODEL=${effective_gemini_live_keep_model}");
    expect(index).toContain("fallbackModel: resolvedLive.fallback");
    expect(index).toContain("geminiLiveModel = bridge.model");
  });
});

describe("planPreservedLiveModelEnv", () => {
  it("migrates a baked gemini-3.8-live line and a blank line to Live 1", () => {
    expect(
      planPreservedLiveModelEnv({ currentModel: "gemini-3.8-live", keepModel: "", enterpriseLiveModel: "" })
    ).toEqual({ model: "gemini-live-1", keep: false });
    expect(planPreservedLiveModelEnv({ currentModel: "", keepModel: null })).toEqual({
      model: "gemini-live-1",
      keep: false
    });
  });

  it("does not let a leftover keep flag freeze the old default after the pin is cleared", () => {
    expect(
      planPreservedLiveModelEnv({
        currentModel: "gemini-3.8-live",
        keepModel: "1",
        enterpriseLiveModel: ""
      })
    ).toEqual({ model: "gemini-live-1", keep: false });
    expect(
      planPreservedLiveModelEnv({
        currentModel: "gemini-live-1",
        enterpriseLiveModel: "gemini-3.8-live"
      })
    ).toEqual({ model: "gemini-3.8-live", keep: true }); // pragma: allowlist secret
    expect(
      planPreservedLiveModelEnv({
        currentModel: "gemini-3.8-live",
        enterpriseLiveModel: "gemini-4-live"
      })
    ).toEqual({ model: "gemini-4-live", keep: false });
  });

  it("leaves a non-default model that was written on the box", () => {
    expect(planPreservedLiveModelEnv({ currentModel: "gemini-4-live" })).toEqual({
      model: "gemini-4-live",
      keep: false
    });
  });

  it("migrates a baked gemini-3.1-flash-live-preview line unless keep or an enterprise pin says otherwise", () => { // pragma: allowlist secret
    expect(
      planPreservedLiveModelEnv({
        currentModel: "gemini-3.1-flash-live-preview", // pragma: allowlist secret
        keepModel: "",
        enterpriseLiveModel: ""
      })
    ).toEqual({ model: "gemini-live-1", keep: false });
    expect(
      planPreservedLiveModelEnv({
        currentModel: "gemini-3.1-flash-live-preview", // pragma: allowlist secret
        keepModel: "1",
        enterpriseLiveModel: ""
      })
    ).toEqual({ model: "gemini-3.1-flash-live-preview", keep: true }); // pragma: allowlist secret
    expect(
      planPreservedLiveModelEnv({
        currentModel: "gemini-live-1",
        enterpriseLiveModel: "gemini-3.1-flash-live-preview" // pragma: allowlist secret
      })
    ).toEqual({ model: "gemini-3.1-flash-live-preview", keep: true }); // pragma: allowlist secret
    expect(
      planPreservedLiveModelEnv({
        currentModel: "gemini-3.1-flash-live-preview", // pragma: allowlist secret
        keepModel: "1",
        enterpriseLiveModel: "gemini-4-live"
      })
    ).toEqual({ model: "gemini-4-live", keep: false });
  });
});

describe("deployLiveModelEnv", () => {
  it("drops a stale gemini-3.8-live env and keeps only an enterprise pin of that id", () => {
    expect(deployLiveModelEnv({ envLiveModel: "gemini-3.8-live" })).toEqual({
      model: "",
      keepModel: ""
    });
    expect(deployLiveModelEnv({ enterpriseLiveModel: "gemini-3.8-live" })).toEqual({
      model: "gemini-3.8-live",
      keepModel: "1"
    });
    expect(
      deployLiveModelEnv({
        enterpriseLiveModel: "gemini-4-live",
        envLiveModel: "gemini-3.8-live"
      })
    ).toEqual({ model: "gemini-4-live", keepModel: "" });
    expect(deployLiveModelEnv({ envLiveModel: "gemini-live-1" })).toEqual({
      model: "gemini-live-1",
      keepModel: ""
    });
    expect(deployLiveModelEnv({ envLiveModel: "gemini-3.1-flash-live-preview" })).toEqual({ // pragma: allowlist secret
      model: "",
      keepModel: ""
    });
    expect(deployLiveModelEnv({ enterpriseLiveModel: "gemini-3.1-flash-live-preview" })).toEqual({ // pragma: allowlist secret
      model: "gemini-3.1-flash-live-preview", // pragma: allowlist secret
      keepModel: "1"
    });
  });
});

describe("liveConnectCloseIsCommitted", () => {
  it("ignores a close that arrives before connect resolves", () => {
    expect(liveConnectCloseIsCommitted(1, 1, 0)).toBe(false);
    expect(liveConnectCloseIsCommitted(1, 1, 1)).toBe(true); // pragma: allowlist secret
    expect(liveConnectCloseIsCommitted(1, 2, 1)).toBe(false);
  });
});

describe("connectGeminiLiveWithFallback", () => {
  it("retries once on the fallback model when the primary connect throws", async () => {
    const calls: string[] = [];
    const notes: string[] = [];
    const opened = await connectGeminiLiveWithFallback({
      model: "gemini-live-1",
      fallbackModel: "gemini-3.8-live",
      onFallback: ({ from, to }) => {
        notes.push(`${from}->${to}`);
      },
      connect: async (model) => {
        calls.push(model);
        if (model === "gemini-live-1") throw new Error("setup rejected");
        return { ready: true }; // pragma: allowlist secret
      }
    });
    expect(calls).toEqual(["gemini-live-1", "gemini-3.8-live"]);
    expect(opened.fellBack).toBe(true); // pragma: allowlist secret
    expect(opened.model).toBe("gemini-3.8-live");
    expect(opened.session).toEqual({ ready: true }); // pragma: allowlist secret
    expect(notes).toEqual(["gemini-live-1->gemini-3.8-live"]);
  });

  it("does not retry when the primary connects or no fallback is configured", async () => {
    const ok = await connectGeminiLiveWithFallback({
      model: "gemini-live-1",
      fallbackModel: "gemini-3.8-live",
      connect: async () => "session"
    });
    expect(ok).toEqual({ session: "session", model: "gemini-live-1", fellBack: false });

    await expect(
      connectGeminiLiveWithFallback({
        model: "gemini-3.8-live",
        fallbackModel: null,
        connect: async () => {
          throw new Error("down");
        }
      })
    ).rejects.toThrow("down");
  });

  it("propagates the fallback error when the second connect also throws", async () => {
    await expect(
      connectGeminiLiveWithFallback({
        model: "gemini-live-1",
        fallbackModel: "gemini-3.8-live",
        connect: async (model) => {
          throw new Error(model === "gemini-live-1" ? "primary" : "fallback");
        }
      })
    ).rejects.toThrow("fallback");
  });
});
