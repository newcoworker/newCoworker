import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildVoiceToolDeclarations,
  LIVE_FUNCTION_BEHAVIOR,
  withBlockingToolBehavior
} from "../vps/voice-bridge/src/tool-declarations";

const ROOT = join(__dirname, "..");

describe("withBlockingToolBehavior", () => {
  it("stamps BLOCKING without mutating the text-stand-in declarations", () => {
    const decls = buildVoiceToolDeclarations();
    const stamped = withBlockingToolBehavior(decls);
    expect(stamped).toHaveLength(decls.length);
    expect(stamped.every((d) => d.behavior === LIVE_FUNCTION_BEHAVIOR)).toBe(true);
    expect(decls.every((d) => !("behavior" in d))).toBe(true);
    expect(stamped.map((d) => d.name)).toEqual(decls.map((d) => d.name));
  });

  it("lists every mailbox on send_follow_up_email and forbids the only-one claim", () => {
    const empty = buildVoiceToolDeclarations().find((d) => d.name === "send_follow_up_email")!;
    expect(empty.description).toContain("fromAccount");
    expect(empty.description).toContain("Never say there is only one connected mailbox");
    const params = empty.parameters as { properties: { fromAccount?: unknown } };
    expect(params.properties.fromAccount).toBeDefined();

    const one = buildVoiceToolDeclarations({ mailFromAddresses: ["Quinn@Biz.com"] }).find(
      (d) => d.name === "send_follow_up_email"
    )!;
    expect(one.description).toContain("quinn@biz.com");
    expect(one.description).not.toContain("only one mailbox is connected");

    const many = buildVoiceToolDeclarations({
      mailFromAddresses: [
        "brett@t3body.com",
        "bafitnessmarketing@gmail.com",
        "brett.douglas.fitness@gmail.com",
        "brett@t3body.com"
      ]
    }).find((d) => d.name === "send_follow_up_email")!;
    expect(many.description).toContain("brett@t3body.com");
    expect(many.description).toContain("bafitnessmarketing@gmail.com");
    expect(many.description).toContain("brett.douglas.fitness@gmail.com");
    expect(many.description).toContain("Never say that only one mailbox is connected");
    expect(many.description.match(/brett@t3body.com/g)).toHaveLength(1);
  });

  it("stamps inline bridge tools on the way out to Gemini Live", () => {
    const bridge = readFileSync(
      join(ROOT, "vps/voice-bridge/src/gemini-telnyx-bridge.ts"),
      "utf8"
    );
    expect(bridge).toContain("withBlockingToolBehavior(declarations)");
  });
});
