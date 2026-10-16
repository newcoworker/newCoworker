import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const extensionDir = join(__dirname, "..", "extension");
const css = readFileSync(join(extensionDir, "sidepanel.css"), "utf8");
const html = readFileSync(join(extensionDir, "sidepanel.html"), "utf8");

describe("side panel signed-out screen", () => {
  it("keeps #chat hidden until sign-in, even though its layout is display:flex", () => {
    // The chat section ships with the hidden attribute. The signed-out gate
    // is the only screen until sign-in. An id rule's display:flex beats the
    // user-agent [hidden] { display: none }: the id is more specific, and
    // that user-agent rule is not !important. Without an author override,
    // the chat box and the Use this page bar paint under Sign in.
    expect(html).toMatch(/<section id="chat" hidden>/);
    expect(css).toMatch(/#chat\s*\{[^}]*display:\s*flex/);
    expect(css).toMatch(/\[hidden\]\s*\{[^}]*display:\s*none\s*!important/);
  });
});
