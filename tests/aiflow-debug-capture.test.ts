import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hasAdminMfa } from "@/lib/auth/admin-aal";
import { BUSINESS_ROLES } from "@/lib/authz/policy";
import { PLAN_TIERS } from "@/lib/plans/tier";
import {
  DEBUG_MAX_DEFAULT_MS,
  DEBUG_MAX_RUN_BYTE_CAP,
  DebugMaxForbiddenError,
  applyDebugLevelWrite,
  dedupeDebugFrames,
  deliverDebugMaxUploads,
  nextDebugAttemptSeq,
  debugMaxFilePath,
  debugMaxManifestPath,
  debugMaxPathsFromResult,
  isDebugMaxStoragePath,
  planDebugMaxUploads,
  withoutDebugMax,
  readDebugActionCaptures,
  redactPageHtml,
  redactSecrets,
  resolveDebugLevel,
  stripDebugMaxResult,
  withDebugLevelDecision
} from "../supabase/functions/_shared/ai_flows/debug_capture";

const NOW = Date.parse("2026-10-31T16:00:00.000Z");
const FAKE_JWT = ["eyJ", "hbGciOiJIUzI1NiJ9", ".", "eyJ", "zdWIiOiIxIn0", ".", "notasecret"].join(
  ""
);
const BIZ = "621a5b0d-c2ad-449f-9d74-9d50e7b27fa3";
const RUN = "4a3b03f4-1111-4111-8111-111111111111";
const ADMIN = "platform-admin@example.com";
const JPEG = btoa("hi");

function maxOptions(until = new Date(NOW + DEBUG_MAX_DEFAULT_MS).toISOString()) {
  return { debugLevel: "max", debugMaxUntil: until };
}

describe("resolveDebugLevel", () => {
  it("maps a missing level and the legacy screenshot flag", () => {
    expect(resolveDebugLevel(undefined, NOW)).toBe("off");
    expect(resolveDebugLevel({}, NOW)).toBe("off");
    expect(resolveDebugLevel({ captureStepScreenshots: false }, NOW)).toBe("off");
    expect(resolveDebugLevel({ captureStepScreenshots: true }, NOW)).toBe("screens");
    expect(resolveDebugLevel({ debugLevel: "screens", captureStepScreenshots: false }, NOW)).toBe(
      "screens"
    );
    expect(resolveDebugLevel({ debugLevel: "off", captureStepScreenshots: true }, NOW)).toBe("off");
  });

  it("keeps max only until debugMaxUntil, then falls back", () => {
    const until = new Date(NOW + 60_000).toISOString();
    expect(resolveDebugLevel({ debugLevel: "max", debugMaxUntil: until }, NOW)).toBe("max");
    expect(
      resolveDebugLevel(
        { debugLevel: "max", debugMaxUntil: until, captureStepScreenshots: true },
        NOW
      )
    ).toBe("max");
    expect(resolveDebugLevel({ debugLevel: "max", debugMaxUntil: until }, NOW + 60_000)).toBe("off");
    expect(
      resolveDebugLevel(
        { debugLevel: "max", debugMaxUntil: until, captureStepScreenshots: true },
        NOW + 60_000
      )
    ).toBe("screens");
    expect(resolveDebugLevel({ debugLevel: "max" }, NOW)).toBe("off");
    const edge = new Date(NOW + DEBUG_MAX_DEFAULT_MS).toISOString();
    const tooFar = new Date(NOW + DEBUG_MAX_DEFAULT_MS + 1000).toISOString();
    expect(resolveDebugLevel({ debugLevel: "max", debugMaxUntil: edge }, NOW)).toBe("max");
    expect(resolveDebugLevel({ debugLevel: "max", debugMaxUntil: tooFar }, NOW)).toBe("off");
    expect(
      resolveDebugLevel(
        { debugLevel: "max", debugMaxUntil: tooFar, captureStepScreenshots: true },
        NOW
      )
    ).toBe("screens");
    expect(resolveDebugLevel({ debugLevel: "max", debugMaxUntil: edge }, NOW + 60_000)).toBe("max");
    expect(
      resolveDebugLevel({ debugLevel: "max", debugMaxUntil: edge }, NOW + DEBUG_MAX_DEFAULT_MS)
    ).toBe("off");
    expect(resolveDebugLevel({ debugLevel: "max", debugMaxUntil: "not-a-date" }, NOW)).toBe("off");
    expect(
      resolveDebugLevel(
        { debugLevel: "max", debugMaxUntil: "not-a-date", captureStepScreenshots: true },
        NOW
      )
    ).toBe("screens");
  });
});

describe("applyDebugLevelWrite", () => {
  const postures = PLAN_TIERS.flatMap((tier) =>
    BUSINESS_ROLES.map((role) => ({ tier, role }))
  );

  it("refuses max for every tier and role, a fake admin flag, and admin aal1", () => {
    process.env.ADMIN_EMAIL = ADMIN;
    for (const posture of postures) {
      const refused = applyDebugLevelWrite({
        email: "member@example.com",
        aal: "aal2",
        isAdminFlag: true,
        stored: null,
        incoming: maxOptions(),
        adminEmail: ADMIN, nowMs: NOW
      });
      expect(refused.ok, `${posture.tier} ${posture.role}`).toBe(false);
      expect(hasAdminMfa("member@example.com", "aal2", ADMIN)).toBe(false);
    }
    expect(
      applyDebugLevelWrite({
        email: ADMIN,
        aal: "aal1",
        isAdminFlag: true,
        stored: null,
        incoming: { debugLevel: "max" },
        adminEmail: ADMIN, nowMs: NOW
      }).ok
    ).toBe(false);
    expect(hasAdminMfa(ADMIN, "aal1", ADMIN)).toBe(false);
    expect(
      applyDebugLevelWrite({
        email: ADMIN,
        aal: undefined,
        stored: null,
        incoming: { debugLevel: "max" },
        adminEmail: ADMIN, nowMs: NOW
      }).ok
    ).toBe(false);
    const weird = applyDebugLevelWrite({
      email: ADMIN,
      aal: "aal2",
      stored: null,
      incoming: { debugLevel: "MAX" },
      adminEmail: ADMIN, nowMs: NOW
    });
    expect(weird.ok).toBe(false);
    if (!weird.ok) expect(weird.error).toMatch(/off, screens, or max/);
  });

  it("lets admin aal2 set max and stamps a 3 day window", () => {
    process.env.ADMIN_EMAIL = ADMIN;
    expect(hasAdminMfa(ADMIN, "aal2", ADMIN)).toBe(true);
    const opened = applyDebugLevelWrite({
      email: ADMIN,
      aal: "aal2",
      isAdminFlag: false,
      stored: null,
      incoming: { debugLevel: "max" },
      adminEmail: ADMIN, nowMs: NOW
    });
    expect(opened).toEqual({
      ok: true,
      debugLevel: "max",
      debugMaxUntil: new Date(NOW + DEBUG_MAX_DEFAULT_MS).toISOString()
    });
    const sooner = new Date(NOW + 60_000).toISOString();
    const shortened = applyDebugLevelWrite({
      email: ` ${ADMIN.toUpperCase()} `,
      aal: "aal2",
      stored: null,
      incoming: { debugLevel: "max", debugMaxUntil: sooner },
      adminEmail: ADMIN, nowMs: NOW
    });
    expect(shortened).toEqual({ ok: true, debugLevel: "max", debugMaxUntil: sooner });
    const tooLong = new Date(NOW + DEBUG_MAX_DEFAULT_MS + 86_400_000).toISOString();
    const clamped = applyDebugLevelWrite({
      email: ADMIN,
      aal: "aal2",
      stored: { debugLevel: "screens" },
      incoming: { debugLevel: "max", debugMaxUntil: tooLong },
      adminEmail: ADMIN, nowMs: NOW
    });
    expect(clamped).toEqual({
      ok: true,
      debugLevel: "max",
      debugMaxUntil: new Date(NOW + DEBUG_MAX_DEFAULT_MS).toISOString()
    });
    const past = applyDebugLevelWrite({
      email: ADMIN,
      aal: "aal2",
      stored: null,
      incoming: { debugLevel: "max", debugMaxUntil: new Date(NOW - 1000).toISOString() },
      adminEmail: ADMIN, nowMs: NOW
    });
    expect(past).toEqual({
      ok: true,
      debugLevel: "max",
      debugMaxUntil: new Date(NOW + DEBUG_MAX_DEFAULT_MS).toISOString()
    });
    const notIso = applyDebugLevelWrite({
      email: ADMIN,
      aal: "aal2",
      stored: null,
      incoming: { debugLevel: "max", debugMaxUntil: "2026-11-03T16:00:00" },
      adminEmail: ADMIN,
      nowMs: NOW
    });
    expect(notIso).toEqual({
      ok: true,
      debugLevel: "max",
      debugMaxUntil: new Date(NOW + DEBUG_MAX_DEFAULT_MS).toISOString()
    });
  });

  it("lets a tenant echo or omit an existing window, and turn it off, but not extend it", () => {
    process.env.ADMIN_EMAIL = ADMIN;
    const until = new Date(NOW + 60_000).toISOString();
    const stored = { debugLevel: "max", debugMaxUntil: until, captureStepScreenshots: true };
    expect(
      applyDebugLevelWrite({
        email: "owner@example.com",
        aal: "aal2",
        isAdminFlag: true,
        stored,
        incoming: { debugLevel: "max", debugMaxUntil: until },
        adminEmail: ADMIN, nowMs: NOW
      })
    ).toEqual({ ok: true, debugLevel: "max", debugMaxUntil: until });
    expect(
      applyDebugLevelWrite({
        email: "owner@example.com",
        aal: "aal1",
        stored,
        incoming: { debugLevel: "max" },
        adminEmail: ADMIN, nowMs: NOW
      })
    ).toEqual({ ok: true, debugLevel: "max", debugMaxUntil: until });
    expect(
      applyDebugLevelWrite({
        email: "owner@example.com",
        aal: "aal2",
        stored,
        incoming: { captureStepScreenshots: true },
        adminEmail: ADMIN, nowMs: NOW
      })
    ).toEqual({ ok: true, debugLevel: "max", debugMaxUntil: until });
    expect(
      applyDebugLevelWrite({
        email: "owner@example.com",
        stored,
        incoming: { debugLevel: "screens" },
        adminEmail: ADMIN, nowMs: NOW
      })
    ).toEqual({ ok: true, debugLevel: "screens" });
    expect(
      applyDebugLevelWrite({
        email: "owner@example.com",
        stored,
        incoming: { debugLevel: "off" },
        adminEmail: ADMIN, nowMs: NOW
      })
    ).toEqual({ ok: true, debugLevel: "off" });
    const extended = applyDebugLevelWrite({
      email: "owner@example.com",
      aal: "aal2",
      isAdminFlag: true,
      stored,
      incoming: { debugLevel: "max", debugMaxUntil: new Date(NOW + 120_000).toISOString() },
      adminEmail: ADMIN, nowMs: NOW
    });
    expect(extended.ok).toBe(false);
    if (!extended.ok) expect(extended.error).toBe(new DebugMaxForbiddenError().message);
    expect(
      applyDebugLevelWrite({
        email: "owner@example.com",
        stored: { debugLevel: "screens" },
        incoming: {},
        adminEmail: ADMIN, nowMs: NOW
      })
    ).toEqual({ ok: true });
    expect(
      applyDebugLevelWrite({
        email: ADMIN,
        aal: "aal2",
        adminEmail: undefined,
        stored: null,
        incoming: { debugLevel: "max" },
        nowMs: NOW
      }).ok
    ).toBe(false);
    expect(
      applyDebugLevelWrite({
        email: null,
        aal: "aal2",
        adminEmail: ADMIN,
        stored: null,
        incoming: { debugLevel: "max" },
        nowMs: NOW
      }).ok
    ).toBe(false);
  });

  it("does not restamp an expired window when an admin save only edits other fields", () => {
    process.env.ADMIN_EMAIL = ADMIN;
    const admin = { email: ADMIN, aal: "aal2", adminEmail: ADMIN, nowMs: NOW };
    const expired = new Date(NOW - 1000).toISOString();
    const stored = { debugLevel: "max", debugMaxUntil: expired, captureStepScreenshots: true };
    // Stored max with an expired window, incoming echoes the stored until.
    expect(
      applyDebugLevelWrite({
        ...admin,
        stored,
        incoming: { debugLevel: "max", debugMaxUntil: expired }
      })
    ).toEqual({ ok: true, debugLevel: "max", debugMaxUntil: expired });
    // Incoming omits the until entirely: still echoes the stored window.
    expect(applyDebugLevelWrite({ ...admin, stored, incoming: { debugLevel: "max" } })).toEqual({
      ok: true,
      debugLevel: "max",
      debugMaxUntil: expired
    });
    // Incoming carries a non-ISO until: still echoes the stored window.
    expect(
      applyDebugLevelWrite({
        ...admin,
        stored,
        incoming: { debugLevel: "max", debugMaxUntil: "2026-10-31T16:00:00" }
      })
    ).toEqual({ ok: true, debugLevel: "max", debugMaxUntil: expired });
    // Stored max with no until at all stays without one.
    expect(
      applyDebugLevelWrite({
        ...admin,
        stored: { debugLevel: "max" },
        incoming: { debugLevel: "max" }
      })
    ).toEqual({ ok: true, debugLevel: "max", debugMaxUntil: undefined });
    // An explicit change to a valid until still goes through the clamp.
    const sooner = new Date(NOW + 60_000).toISOString();
    expect(
      applyDebugLevelWrite({ ...admin, stored, incoming: { debugLevel: "max", debugMaxUntil: sooner } })
    ).toEqual({ ok: true, debugLevel: "max", debugMaxUntil: sooner });
    // A genuine turn-on still stamps a fresh window.
    expect(
      applyDebugLevelWrite({
        ...admin,
        stored: { debugLevel: "screens" },
        incoming: { debugLevel: "max" }
      })
    ).toEqual({
      ok: true,
      debugLevel: "max",
      debugMaxUntil: new Date(NOW + DEBUG_MAX_DEFAULT_MS).toISOString()
    });
  });

  it("merges the decision onto a definition and can clear options", () => {
    const stamped = withDebugLevelDecision(
      { options: { captureStepScreenshots: true } },
      { ok: true, debugLevel: "max", debugMaxUntil: "2026-11-03T16:00:00.000Z" }
    );
    expect(stamped.options).toEqual({
      captureStepScreenshots: true,
      debugLevel: "max",
      debugMaxUntil: "2026-11-03T16:00:00.000Z"
    });
    const screens = withDebugLevelDecision(stamped, { ok: true, debugLevel: "screens" });
    expect(screens.options?.debugLevel).toBe("screens");
    expect(screens.options?.debugMaxUntil).toBeUndefined();
    const cleared = withDebugLevelDecision(
      { options: { debugLevel: "max", debugMaxUntil: "x" } },
      { ok: true }
    );
    expect(cleared.options).toBeUndefined();
    const bare = withDebugLevelDecision({}, { ok: true, debugLevel: "max" });
    expect(bare.options?.debugLevel).toBe("max");
    expect(bare.options?.debugMaxUntil).toBeUndefined();
  });
});

describe("paths", () => {
  it("numbers attempts and actions so a retry does not reuse a path", () => {
    const first = debugMaxFilePath({
      businessId: BIZ,
      runId: RUN,
      stepIndex: 4,
      attempt: 1,
      actionIndex: 0,
      phase: "before",
      ext: "jpg"
    });
    const retry = debugMaxFilePath({
      businessId: BIZ,
      runId: RUN,
      stepIndex: 4,
      attempt: 2,
      actionIndex: 0,
      phase: "before",
      ext: "jpg"
    });
    const after = debugMaxFilePath({
      businessId: BIZ,
      runId: RUN,
      stepIndex: 4,
      attempt: 2,
      actionIndex: 3,
      phase: "after",
      ext: "html"
    });
    expect(first).toBe(`${BIZ}/${RUN}/step-4/attempt-1/action-0-before.jpg`);
    expect(retry).toBe(`${BIZ}/${RUN}/step-4/attempt-2/action-0-before.jpg`);
    expect(after).toBe(`${BIZ}/${RUN}/step-4/attempt-2/action-3-after.html`);
    expect(first).not.toBe(retry);
    expect(debugMaxManifestPath({ businessId: BIZ, runId: RUN, stepIndex: 4, attempt: 2 })).toBe(
      `${BIZ}/${RUN}/step-4/attempt-2/manifest.json`
    );
    expect(isDebugMaxStoragePath(first!)).toBe(true);
    expect(isDebugMaxStoragePath(`${BIZ}/${RUN}/step-4.jpg`)).toBe(false);
    expect(isDebugMaxStoragePath(`${BIZ}/${RUN}/step-4-before.html`)).toBe(false);
    expect(
      debugMaxFilePath({
        businessId: BIZ,
        runId: RUN,
        stepIndex: -3,
        attempt: 0,
        actionIndex: 1.9,
        phase: "after",
        ext: "jpg"
      })
    ).toBe(`${BIZ}/${RUN}/step-0/attempt-1/action-1-after.jpg`);
    expect(
      debugMaxFilePath({
        businessId: "../etc",
        runId: RUN,
        stepIndex: 0,
        attempt: 1,
        actionIndex: 0,
        phase: "before",
        ext: "jpg"
      })
    ).toBeNull();
    expect(
      debugMaxManifestPath({ businessId: BIZ, runId: "not-a-uuid", stepIndex: 1.2, attempt: Number.NaN })
    ).toBeNull();
    expect(
      debugMaxFilePath({
        businessId: BIZ,
        runId: RUN,
        stepIndex: 1,
        attempt: Number.NaN,
        actionIndex: 0,
        phase: "before",
        ext: "jpg"
      })
    ).toBe(`${BIZ}/${RUN}/step-1/attempt-1/action-0-before.jpg`);
  });
});

describe("redaction", () => {
  const jwt = FAKE_JWT;
  const hex = "a".repeat(32);
  const shortHex = "b".repeat(31);
  const b64 = "A".repeat(40);
  const password = "s3cret-password";

  it("strips cookies, form values, hidden inputs, and token-looking strings", () => {
    const html = [
      "<p>Lead name stays</p>",
      `<input type="hidden" name="csrf" value="${password}">`,
      `<input type='password' name='pw' value='${password}'>`,
      `<input type=text name=email value="${password}">`,
      `<input name=note value='${password}'>`,
      `<textarea name="notes">${password}</textarea>`,
      `<option value="${password}">Visible label</option>`,
      `Cookie: session=${password}`,
      `document.cookie="session=${password}"`,
      `document.cookie='session=${password}'`,
      `document.cookie=session=${password}`,
      `Authorization: Bearer ${jwt}`,
      jwt,
      hex,
      shortHex,
      b64,
      `https://portal.example/cb?access_token=${password}&ok=1`
    ].join("\n");
    const out = redactPageHtml(html);
    expect(out).toContain("Lead name stays");
    expect(out).toContain("Visible label");
    expect(out).toContain(shortHex);
    expect(out).not.toContain(password);
    expect(out).not.toContain(jwt);
    expect(out).not.toContain(hex);
    expect(out).not.toContain(b64);
    expect(out).not.toContain("type=\"hidden\"");
    expect(out).not.toContain("type='password'");
    expect(out).not.toContain("Cookie:");
    expect(out).toContain("Bearer [redacted]");
    expect(out).toContain("access_token=[redacted]");
    expect(out).toContain("<textarea name=\"notes\"></textarea>");
    const richer = redactPageHtml(
      [
        `<input value="a>b" type="text">`,
        `<script>window.SECRET = "sekret"</script>`,
        `<meta name="csrf-token" content="sekret">`,
        `<iframe srcdoc="<p>sekret</p>"></iframe>`,
        `<div data-token="sekret">keep</div>`,
        `<div contenteditable="true">sekret</div>`,
        `<div contenteditable="false">visible note</div>`,
        `<div contenteditable>sekret</div>`,
        `<style>.sekret{color:red}</style>`,
        `<!-- note -->`,
        `<img src="x" alt="pic" />`,
        `<p>lead@example.com</p>`,
        `<p>(555) 010-0199</p>`,
        `<span>${"A".repeat(40)}==</span>`,
        `<span>${"Z".repeat(39)}</span>`,
        `<div title="unterminated>`
      ].join("")
    );
    expect(richer).not.toContain("sekret");
    expect(richer).not.toContain("a>b");
    expect(richer).not.toContain("lead@example.com");
    expect(richer).not.toContain("555");
    expect(richer).not.toContain("A".repeat(40));
    expect(richer).toContain("Z".repeat(39));
    expect(richer).toContain("keep");
    expect(richer).toContain("visible note");
    expect(richer).toContain("<script></script>");
    expect(richer).toContain("<style></style>");
    expect(richer).toContain("pic");
    expect(redactSecrets(`Set-Cookie: sid=${password}`)).not.toContain(password);
    const links = redactPageHtml(
      [
        "https://portal.example/cb?ok=1&amp;token=sekret",
        "https://portal.example/cb?ok=1&token=sekret",
        "https://portal.example/cb#access_token=sekret",
        "https://portal.example/cb?sig=sekret",
        "https://portal.example/cb?signature=sekret",
        "https://portal.example/cb?X-Amz-Signature=sekret",
        "https://portal.example/cb?X-Amz-Credential=sekret",
        "https://portal.example/cb?X-Amz-Security-Token=sekret",
        "https://portal.example/cb?oauth_token=sekret",
        "https://portal.example/cb?id_token=sekret",
        "https://portal.example/cb?refresh_token=sekret",
        "https://portal.example/cb?session=sekret",
        "https://portal.example/cb?sid=sekret",
        "https://portal.example/cb?key=sekret",
        "https://portal.example/cb?apikey=sekret",
        "https://portal.example/cb;token=sekret"
      ].join(" ")
    );
    expect(links).not.toContain("sekret");
    expect(links).toContain("token=[redacted]");
    expect(links).toContain("X-Amz-Signature=[redacted]");
    const picked = redactPageHtml(
      `<select><option selected>sekret</option><option>Visible choice</option></select>`
    );
    expect(picked).not.toContain("sekret");
    expect(picked).toContain("Visible choice");
    const noted = redactPageHtml(`<!-- ?token=sekret --><![CDATA[?sig=sekret]]><![CDATA[?key=sekret`);
    expect(noted).not.toContain("sekret");
    expect(noted).toContain("token=[redacted]");
    expect(noted).toContain("sig=[redacted]");
    expect(redactPageHtml("<!DOCTYPE html>< br class = \"a\" id= \"b\"><div =\"x\">kept</div><>")).toContain("kept");
    expect(redactPageHtml("<div ")).toContain("<div");
    expect(redactPageHtml("<!-- forever")).toContain("<!-- forever");
    expect(redactPageHtml("</div")).toContain("</div");
    expect(redactPageHtml("<script>sekret")).toBe("<script></script>");
    expect(redactPageHtml("<div contenteditable>sekret")).toBe("<div contenteditable=\"\"></div>");
    expect(redactPageHtml("<textarea>sekret")).toBe("<textarea></textarea>");
    const nested = redactPageHtml(
      `<div contenteditable="true"><div>a</div>SECRET</div><p>after</p>`
    );
    expect(nested).not.toContain("SECRET");
    expect(nested).not.toContain(">a<");
    expect(nested).toContain("<p>after</p>");
    const plain = redactPageHtml(`<div contenteditable="plaintext-only">SECRET</div><p>after</p>`);
    expect(plain).not.toContain("SECRET");
    expect(plain).toContain("<p>after</p>");
    const commented = redactPageHtml(
      `<div contenteditable>before<!-- </div> -->SECRET</div><p>after</p>`
    );
    expect(commented).not.toContain("SECRET");
    expect(commented).toContain("<p>after</p>");
    const innerScript = redactPageHtml(`<script><script>x</script>SECRET</script><p>after</p>`);
    expect(innerScript).toBe("<script></script><p>after</p>");
    const selfDiv = redactPageHtml(`<div contenteditable><div/>SECRET</div><p>after</p>`);
    expect(selfDiv).not.toContain("SECRET");
    expect(selfDiv).toContain("<p>after</p>");
    const brokenClose = redactPageHtml(`<div contenteditable></>SECRET</div><p>after</p>`);
    expect(brokenClose).not.toContain("SECRET");
    expect(brokenClose).toContain("<p>after</p>");
    expect(redactPageHtml("<div contenteditable><")).toContain("contenteditable");
    expect(redactPageHtml("<div contenteditable><!-- no end")).not.toContain("no end");
    const span = redactPageHtml(`<div contenteditable><span></span>SECRET</div><p>after</p>`);
    expect(span).not.toContain("SECRET");
    expect(span).toContain("<p>after</p>");
    const spaced = redactPageHtml(`<div contenteditable>SECRET</ div><p>after</p>`);
    expect(spaced).not.toContain("SECRET");
    expect(spaced).toContain("<p>after</p>");
    expect(redactPageHtml("<div contenteditable>SECRET</div")).not.toContain("SECRET");
    const attributedClose = redactPageHtml(`<div contenteditable>SECRET</div foo><p>after</p>`);
    expect(attributedClose).not.toContain("SECRET");
    expect(attributedClose).toContain("<p>after</p>");
    expect(redactPageHtml("<script/>SECRET")).toContain("SECRET");
    expect(redactPageHtml("<textarea/>keep")).toContain("keep");
    expect(redactPageHtml("<div contenteditable/>SECRET")).toContain("SECRET");
    expect(redactSecrets("0x" + "ab".repeat(16))).toBe("[redacted]");
  });

  it("does not hang on a stray slash in a start tag", () => {
    // A slash not immediately before ">" (whitespace after it, or page
    // HTML truncated on "/") used to leave readStartTag without progress,
    // so redactPageHtml looped forever. The stray slash is dropped, like
    // the HTML spec says, and the tag still parses.
    expect(redactPageHtml("<br/ >kept")).toContain("kept");
    expect(redactPageHtml("<img / >kept")).toContain("kept");
    expect(redactPageHtml("<div /")).toContain("<div");
    // The dropped slash does not make a script self-closing, so its body
    // is still stripped.
    const script = redactPageHtml("<script/ >SECRET</script><p>after</p>");
    expect(script).not.toContain("SECRET");
    expect(script).toContain("<p>after</p>");
  });

  it("drops cookies, headers, and typed values when reading render captures", () => {
    const captures = readDebugActionCaptures({
      cookies: "sid=secret",
      headers: { authorization: "Bearer secret" },
      debugActions: [
        {
          action: "fill_selector",
          target: "input[name=email]",
          value: password,
          result: "ok",
          cookies: "sid=secret",
          headers: { cookie: "sid=secret" },
          before: { screenshotBase64: JPEG, pageSource: `<input type="password" value="${password}">` },
          after: { pageSource: "<p>after</p>" }
        },
        { action: "", result: "ok" },
        { action: 1, result: "ok", before: {}, startedAt: 1, finishedAt: 1 },
        "nope",
        {
          action: "click_text",
          target: "Save",
          result: "weird",
          error: jwt,
          startedAt: "2026-10-31T16:00:00.000Z",
          finishedAt: "2026-10-31T16:00:01.000Z",
          before: { screenshotBase64: "" }
        }
      ]
    });
    expect(captures).toHaveLength(2);
    expect(captures[0]).not.toHaveProperty("value");
    expect(captures[0]).not.toHaveProperty("cookies");
    expect(captures[0]).not.toHaveProperty("headers");
    expect(JSON.stringify(captures)).not.toContain("sid=secret");
    expect(captures[0].before?.pageSource).toContain(password);
    expect(captures[1].result).toBe("ok");
    expect(captures[1].error).toBe(jwt);
    expect(readDebugActionCaptures(null)).toEqual([]);
    expect(readDebugActionCaptures({ debugActions: "nope" })).toEqual([]);
    expect(
      readDebugActionCaptures({
        debugActions: [
          {
            action: "wait",
            result: "skipped",
            target: "",
            error: "",
            before: { pageSource: "<p>only</p>" },
            after: { screenshotBase64: JPEG }
          }
        ]
      })[0]
    ).toMatchObject({
      before: { pageSource: "<p>only</p>" },
      after: { screenshotBase64: JPEG }
    });
  });
});

describe("planDebugMaxUploads", () => {
  it("writes before and after files plus a manifest, and a later attempt is a different prefix", () => {
    const html = `<input type="password" value="s3cret"><p>ok</p>`;
    const plan = planDebugMaxUploads({
      businessId: BIZ,
      runId: RUN,
      stepIndex: 2,
      attempt: 3,
      usedBytes: 0,
      actions: [
        {
          action: "click_text",
          target: "Accept",
          result: "ok",
          startedAt: "2026-10-31T16:00:00.000Z",
          finishedAt: "2026-10-31T16:00:01.000Z",
          before: { screenshotBase64: JPEG, pageSource: html },
          after: { screenshotBase64: JPEG, pageSource: "<p>done</p>" }
        }
      ]
    });
    const paths = plan.uploads.map((file) => file.path);
    expect(paths).toContain(`${BIZ}/${RUN}/step-2/attempt-3/action-0-before.jpg`);
    expect(paths).toContain(`${BIZ}/${RUN}/step-2/attempt-3/action-0-before.html`);
    expect(paths).toContain(`${BIZ}/${RUN}/step-2/attempt-3/action-0-after.jpg`);
    expect(paths).toContain(`${BIZ}/${RUN}/step-2/attempt-3/manifest.json`);
    const source = new TextDecoder().decode(
      plan.uploads.find((file) => file.path.endsWith("before.html"))!.bytes
    );
    expect(source).not.toContain("s3cret");
    expect(source).toContain("ok");
    const manifest = JSON.parse(
      new TextDecoder().decode(plan.uploads.find((file) => file.path.endsWith("manifest.json"))!.bytes)
    );
    expect(manifest.attempt).toBe(3);
    expect(manifest.actions[0].target).toBe("Accept");
    expect(plan.capped).toBe(false);
    expect(plan.usedBytes).toBeLessThan(DEBUG_MAX_RUN_BYTE_CAP);
    const retry = planDebugMaxUploads({
      businessId: BIZ,
      runId: RUN,
      stepIndex: 2,
      attempt: 4,
      usedBytes: 0,
      actions: [
        {
          action: "click_text",
          target: "Accept",
          result: "error",
          error: FAKE_JWT,
          before: { screenshotBase64: JPEG },
          after: { pageSource: "<p>stuck</p>" }
        }
      ]
    });
    expect(retry.uploads.some((file) => file.path.includes("/attempt-4/"))).toBe(true);
    expect(retry.uploads.some((file) => file.path.includes("/attempt-3/"))).toBe(false);
    expect(retry.actions[0].error).toBe("[redacted]");
  });

  it("skips screenshots of a password field and stops after the run cap", () => {
    const passwordPlan = planDebugMaxUploads({
      businessId: BIZ,
      runId: RUN,
      stepIndex: 0,
      attempt: 1,
      usedBytes: 0,
      actions: [
        {
          action: "fill_selector",
          target: "input[type=password]",
          result: "ok",
          before: { screenshotBase64: JPEG, pageSource: `<input type="password" value="hunter2">` },
          after: { screenshotBase64: JPEG, pageSource: "<p>next</p>" }
        }
      ]
    });
    expect(passwordPlan.uploads.some((file) => file.path.endsWith(".jpg"))).toBe(false);
    const html = new TextDecoder().decode(
      passwordPlan.uploads.find((file) => file.path.endsWith(".html"))!.bytes
    );
    expect(html).not.toContain("hunter2");

    const capped = planDebugMaxUploads({
      businessId: BIZ,
      runId: RUN,
      stepIndex: 1,
      attempt: 1,
      usedBytes: 0,
      capBytes: 3,
      actions: [
        {
          action: "click_text",
          target: "Save",
          result: "ok",
          before: { screenshotBase64: JPEG },
          after: { screenshotBase64: JPEG, pageSource: "<p>after</p>" }
        },
        {
          action: "click_text",
          target: "Next",
          result: "ok",
          before: { screenshotBase64: JPEG },
          after: { screenshotBase64: JPEG }
        }
      ]
    });
    expect(capped.capped).toBe(true);
    expect(capped.skipped).toBeGreaterThan(0);
    expect(capped.uploads.every((file) => file.bytes.byteLength <= 3)).toBe(true);
    expect(capped.manifestPath).toBeNull();
    expect(capped.usedBytes).toBeLessThanOrEqual(3);

    const manifestMiss = planDebugMaxUploads({
      businessId: BIZ,
      runId: RUN,
      stepIndex: 0,
      attempt: 1,
      usedBytes: 0,
      capBytes: 2,
      actions: [
        { action: "click_text", target: "Go", result: "ok", before: { screenshotBase64: JPEG } }
      ]
    });
    expect(manifestMiss.uploads).toHaveLength(1);
    expect(manifestMiss.manifestPath).toBeNull();
    expect(manifestMiss.capped).toBe(true);

    const nothingFits = planDebugMaxUploads({
      businessId: BIZ,
      runId: RUN,
      stepIndex: 0,
      attempt: 1,
      usedBytes: 0,
      capBytes: 1,
      actions: [
        { action: "click_text", target: "Go", result: "ok", before: { screenshotBase64: JPEG } }
      ]
    });
    expect(nothingFits.uploads).toEqual([]);
    expect(nothingFits.skipped).toBeGreaterThan(0);

    const badPath = planDebugMaxUploads({
      businessId: "nope",
      runId: RUN,
      stepIndex: 0,
      attempt: 1,
      usedBytes: 0,
      actions: [
        {
          action: "click_text",
          target: "Go",
          result: "ok",
          before: { screenshotBase64: JPEG, pageSource: "<p>x</p>" }
        }
      ]
    });
    expect(badPath.uploads).toEqual([]);

    const already = planDebugMaxUploads({
      businessId: BIZ,
      runId: RUN,
      stepIndex: 1,
      attempt: 1,
      usedBytes: DEBUG_MAX_RUN_BYTE_CAP,
      actions: [
        { action: "navigate", target: "https://example.com", result: "ok", after: { pageSource: "<p>x</p>" } }
      ]
    });
    expect(already.uploads).toEqual([]);
    expect(already.capped).toBe(true);
    expect(already.skipped).toBe(1);

    const bad = planDebugMaxUploads({
      businessId: "nope",
      runId: RUN,
      stepIndex: 0,
      attempt: Number.POSITIVE_INFINITY,
      usedBytes: Number.NaN,
      actions: [
        {
          action: "click_text",
          target: "Save",
          result: "ok",
          before: { screenshotBase64: "!!!" }
        }
      ]
    });
    expect(bad.uploads).toEqual([]);
    expect(bad.capped).toBe(false);
  });

  it("rejects an oversized base64 blob and still records an action with no bytes", () => {
    const huge = planDebugMaxUploads({
      businessId: BIZ,
      runId: RUN,
      stepIndex: 0,
      attempt: 1,
      usedBytes: 0,
      capBytes: 100_000,
      actions: [
        {
          action: "wait",
          result: "skipped",
          before: { screenshotBase64: "A".repeat(20_000_001) }
        },
        { action: "extract", target: "fields", result: "ok" }
      ]
    });
    expect(huge.uploads.some((file) => file.path.endsWith(".jpg"))).toBe(false);
    expect(huge.manifestPath).toMatch(/manifest\.json$/);
    expect(huge.actions.map((action) => action.action)).toEqual(["wait", "extract"]);
  });
});

describe("result visibility", () => {
  it("lists max paths and strips them from a tenant result", () => {
    const result = {
      screenshot_path: `${BIZ}/${RUN}/step-1.jpg`,
      debug_max: {
        manifest_path: `${BIZ}/${RUN}/step-1/attempt-1/manifest.json`,
        actions: [
          {
            action: "click_text",
            beforePath: `${BIZ}/${RUN}/step-1/attempt-1/action-0-before.jpg`,
            afterSourcePath: `${BIZ}/${RUN}/step-1/attempt-1/action-0-after.html`,
            beforeSourcePath: "",
            nope: 1
          },
          null
        ]
      }
    };
    expect(debugMaxPathsFromResult(result)).toEqual([
      `${BIZ}/${RUN}/step-1/attempt-1/manifest.json`,
      `${BIZ}/${RUN}/step-1/attempt-1/action-0-before.jpg`,
      `${BIZ}/${RUN}/step-1/attempt-1/action-0-after.html`
    ]);
    expect(stripDebugMaxResult(result)).toEqual({
      screenshot_path: `${BIZ}/${RUN}/step-1.jpg`
    });
    expect(stripDebugMaxResult({ screenshot_path: "a" })).toEqual({ screenshot_path: "a" });
    expect(stripDebugMaxResult(null)).toBeNull();
    expect(debugMaxPathsFromResult(null)).toEqual([]);
    expect(debugMaxPathsFromResult({ debug_max: "nope" })).toEqual([]);
    expect(debugMaxPathsFromResult({ debug_max: { actions: "nope" } })).toEqual([]);
  });
});

describe("attempt folders and uploads", () => {
  it("gives a defer a new folder because the sequence only increases", () => {
    let seq = 0;
    let attempt = 0;
    attempt += 1;
    seq = nextDebugAttemptSeq(seq);
    expect(seq).toBe(1);
    attempt = Math.max(0, attempt - 1);
    attempt += 1;
    const again = nextDebugAttemptSeq(seq);
    expect(attempt).toBe(1);
    expect(again).toBe(2);
    expect(nextDebugAttemptSeq("nope")).toBe(1);
  });

  it("drops a blank before and a frame that copies the previous bytes", () => {
    const page = { pageSource: "<p>lead</p>", screenshotBase64: "abc" };
    const frames = dedupeDebugFrames([
      { action: "navigate", result: "ok", before: { pageSource: "<html><head></head><body></body></html>" }, after: page },
      { action: "extract", result: "ok", before: page, after: page }
    ]);
    expect(frames).toHaveLength(1);
    expect(frames[0].action).toBe("navigate");
    expect(frames[0].before).toBeUndefined();
    expect(frames[0].after?.pageSource).toBe("<p>lead</p>");
    const empty = dedupeDebugFrames([
      {
        action: "navigate",
        result: "ok",
        before: { pageSource: "<html><body>  </body></html>" },
        after: page
      }
    ]);
    expect(empty).toHaveLength(1);
    expect(empty[0].before).toBeUndefined();
    const unclosed = dedupeDebugFrames([
      { action: "navigate", result: "ok", before: { pageSource: "<html" }, after: page }
    ]);
    expect(unclosed[0].before).toBeUndefined();
    const words = dedupeDebugFrames([
      { action: "navigate", result: "ok", before: { pageSource: "lead" }, after: page }
    ]);
    expect(words[0].before?.pageSource).toBe("lead");
  });

  it("keeps a before that merely mentions about:blank or has content without text", () => {
    const page = { pageSource: "<p>lead</p>", screenshotBase64: "abc" };
    // A title (or iframe src) that mentions about:blank is not the
    // about:blank document: the text is real, so the frame is kept.
    const titled = dedupeDebugFrames([
      { action: "navigate", result: "ok", before: { pageSource: "<html><head><title>about:blank</title></head></html>" }, after: page }
    ]);
    expect(titled[0].before?.pageSource).toBe("<html><head><title>about:blank</title></head></html>");
    const framed = dedupeDebugFrames([
      { action: "navigate", result: "ok", before: { pageSource: '<html><body><iframe src="about:blank"></iframe></body></html>' }, after: page }
    ]);
    expect(framed[0].before?.pageSource).toContain("iframe");
    // An image-only screen has no text but real content.
    const imageOnly = dedupeDebugFrames([
      { action: "navigate", result: "ok", before: { pageSource: '<html><body><img src="shot.png"></body></html>' }, after: page }
    ]);
    expect(imageOnly[0].before?.pageSource).toContain("img");
    // A screenshot is real content even with an empty source.
    const shotOnly = dedupeDebugFrames([
      { action: "navigate", result: "ok", before: { screenshotBase64: "abc" }, after: page }
    ]);
    expect(shotOnly[0].before?.screenshotBase64).toBe("abc");
    // The about:blank document itself (empty shell, no screenshot) still drops.
    const blank = dedupeDebugFrames([
      { action: "navigate", result: "ok", before: { pageSource: "<html><head></head><body></body></html>" }, after: page }
    ]);
    expect(blank[0].before).toBeUndefined();
    const empty = dedupeDebugFrames([
      { action: "navigate", result: "ok", before: { pageSource: "" }, after: page }
    ]);
    expect(empty[0].before).toBeUndefined();
  });

  it("drops an unterminated or nested tag and keeps truncated real text", () => {
    const page = { pageSource: "<p>lead</p>", screenshotBase64: "abc" };
    // An unterminated tag carries no text, so the before frame is blank.
    const unclosed = dedupeDebugFrames([
      { action: "navigate", result: "ok", before: { pageSource: "<script" }, after: page }
    ]);
    expect(unclosed[0].before).toBeUndefined();
    const unclosedText = dedupeDebugFrames([
      { action: "navigate", result: "ok", before: { pageSource: "<script>alert(1)" }, after: page }
    ]);
    // A complete tag is stripped but the text after it is real text, so the
    // frame is kept; what matters is no markup survives the strip.
    expect(unclosedText[0].before?.pageSource).toBe("<script>alert(1)");
    const textBeforeUnclosed = dedupeDebugFrames([
      { action: "navigate", result: "ok", before: { pageSource: "lead<script" }, after: page }
    ]);
    expect(textBeforeUnclosed[0].before?.pageSource).toBe("lead<script");
    // Nested tags leave no text behind.
    const nested = dedupeDebugFrames([
      { action: "navigate", result: "ok", before: { pageSource: "<<script></script>" }, after: page }
    ]);
    expect(nested[0].before).toBeUndefined();
    // Truncated real text after complete tags is still kept.
    const truncated = dedupeDebugFrames([
      { action: "navigate", result: "ok", before: { pageSource: "<html><body><p>lead" }, after: page }
    ]);
    expect(truncated[0].before?.pageSource).toBe("<html><body><p>lead");
  });

  it("counts only successful uploads, keeps the cap across attempts, and survives a failed upload", async () => {
    const jpeg = new TextEncoder().encode("hi");
    const plan = planDebugMaxUploads({
      businessId: BIZ,
      runId: RUN,
      stepIndex: 0,
      attempt: 2,
      usedBytes: 0,
      capBytes: 1000,
      actions: [
        { action: "click_text", target: "Save", result: "ok", before: { screenshotBase64: JPEG, pageSource: "<p>ok</p>" } }
      ]
    });
    const failed = new Set<string>();
    const first = await deliverDebugMaxUploads({
      uploads: plan.uploads,
      actions: plan.actions,
      manifestPath: plan.manifestPath,
      priorBytes: 0,
      capBytes: 1000,
      upload: async (file) => {
        if (file.path.endsWith(".jpg")) {
          failed.add(file.path);
          return false;
        }
        return true;
      }
    });
    expect(first.actions[0]?.beforePath).toBeUndefined();
    expect(first.actions[0]?.beforeSourcePath).toBeTruthy();
    expect(first.usedBytes).toBeGreaterThan(0);
    expect(first.usedBytes).toBeLessThan(1000);

    const second = await deliverDebugMaxUploads({
      uploads: plan.uploads,
      actions: plan.actions,
      manifestPath: plan.manifestPath,
      priorBytes: 990,
      capBytes: 1000,
      upload: async () => true
    });
    expect(second.capped).toBe(true);
    expect(second.usedBytes).toBeLessThanOrEqual(1000);

    const hung = await deliverDebugMaxUploads({
      uploads: plan.uploads.filter((file) => file.path.endsWith(".html")),
      actions: plan.actions,
      manifestPath: null,
      priorBytes: 0,
      timeoutMs: 20,
      budgetMs: 50,
      upload: () => new Promise(() => {})
    });
    expect(hung.usedBytes).toBe(0);
    expect(hung.actions[0]?.beforeSourcePath).toBeUndefined();

    const thrown = await deliverDebugMaxUploads({
      uploads: plan.uploads.filter((file) => file.path.endsWith(".html")),
      actions: plan.actions,
      manifestPath: plan.manifestPath,
      priorBytes: 0,
      upload: async () => {
        throw new Error("storage down");
      }
    });
    expect(thrown.usedBytes).toBe(0);
    expect(thrown.manifestPath).toBeNull();
    expect(thrown.actions[0]?.beforeSourcePath).toBeUndefined();

    const expired = await deliverDebugMaxUploads({
      uploads: plan.uploads.filter((file) => !file.path.endsWith("manifest.json")),
      actions: plan.actions,
      manifestPath: plan.manifestPath,
      priorBytes: Number.NaN,
      budgetMs: 0,
      now: () => 1_000,
      upload: async () => true
    });
    expect(expired.usedBytes).toBe(0);
    expect(expired.manifestPath).toBeNull();

    const html = plan.uploads.find((file) => file.path.endsWith(".html"));
    expect(html).toBeTruthy();
    const tight = await deliverDebugMaxUploads({
      uploads: html ? [html] : [],
      actions: plan.actions,
      manifestPath: plan.manifestPath,
      priorBytes: 0,
      capBytes: (html?.bytes.byteLength ?? 0) + 1,
      upload: async () => true
    });
    expect(tight.actions[0]?.beforeSourcePath).toBe(html?.path);
    expect(tight.manifestPath).toBeNull();
    expect(tight.capped).toBe(true);

    const missedManifest = await deliverDebugMaxUploads({
      uploads: html ? [html] : [],
      actions: plan.actions,
      manifestPath: plan.manifestPath,
      priorBytes: 0,
      upload: async (file) => !file.path.endsWith("manifest.json")
    });
    expect(missedManifest.manifestPath).toBeNull();
    expect(missedManifest.usedBytes).toBe(html?.bytes.byteLength);

    let ticks = 0;
    const late = await deliverDebugMaxUploads({
      uploads: html ? [html, html] : [],
      actions: plan.actions,
      manifestPath: null,
      priorBytes: 0,
      budgetMs: 10,
      now: () => {
        ticks += 1;
        return ticks < 3 ? 0 : 1_000;
      },
      upload: async () => true
    });
    expect(late.usedBytes).toBe(0);

    const empty = await deliverDebugMaxUploads({
      uploads: [],
      actions: [],
      manifestPath: null,
      priorBytes: 0,
      upload: async () => true
    });
    expect(empty.usedBytes).toBe(0);
    expect(empty.manifestPath).toBeNull();

    const detailed = await deliverDebugMaxUploads({
      uploads: html ? [html] : [],
      actions: [
        {
          action: "click_text",
          result: "error",
          target: "Save",
          error: "boom",
          startedAt: "2026-10-31T16:00:00.000Z",
          finishedAt: "2026-10-31T16:00:01.000Z",
          beforeSourcePath: html?.path
        },
        { action: "wait", result: "ok", beforeSourcePath: html?.path }
      ],
      manifestPath: plan.manifestPath,
      priorBytes: 0,
      upload: async () => true
    });
    expect(detailed.manifestPath).toBe(plan.manifestPath);
  });

  it("does not mark a run capped when only the time budget runs out", async () => {
    const plan = planDebugMaxUploads({
      businessId: BIZ,
      runId: RUN,
      stepIndex: 0,
      attempt: 1,
      usedBytes: 0,
      capBytes: 1000,
      actions: [
        { action: "click_text", target: "Save", result: "ok", before: { pageSource: "<p>ok</p>" } }
      ]
    });
    const html = plan.uploads.find((file) => file.path.endsWith(".html"));
    expect(html).toBeTruthy();
    // The file uploads, then the clock passes the deadline before the
    // manifest check. Nothing hit the byte cap, so the run is not capped
    // and a later slow step can still capture.
    let ticks = 0;
    const expired = await deliverDebugMaxUploads({
      uploads: html ? [html] : [],
      actions: plan.actions,
      manifestPath: plan.manifestPath,
      priorBytes: 0,
      capBytes: 1000,
      budgetMs: 10,
      now: () => {
        ticks += 1;
        return ticks < 4 ? 0 : 1_000;
      },
      upload: async () => true
    });
    expect(expired.usedBytes).toBe(html?.bytes.byteLength);
    expect(expired.manifestPath).toBeNull();
    expect(expired.skipped).toBe(1);
    expect(expired.capped).toBe(false);
    // The same manifest skipped only because it would pass the byte cap
    // still marks the run capped.
    const tight = await deliverDebugMaxUploads({
      uploads: html ? [html] : [],
      actions: plan.actions,
      manifestPath: plan.manifestPath,
      priorBytes: 0,
      capBytes: (html?.bytes.byteLength ?? 0) + 1,
      now: () => 0,
      upload: async () => true
    });
    expect(tight.manifestPath).toBeNull();
    expect(tight.capped).toBe(true);
  });

  it("drops debug max from a copied or published definition", () => {
    const bare: { version: number; options?: Record<string, unknown> } = { version: 1 };
    expect(withoutDebugMax(bare)).toBe(bare);
    expect(withoutDebugMax({ options: { captureStepScreenshots: true } })).toEqual({
      options: { captureStepScreenshots: true }
    });
    expect(
      withoutDebugMax({
        options: { debugLevel: "max", debugMaxUntil: "2026-12-01T00:00:00.000Z", captureStepScreenshots: true }
      })
    ).toEqual({ options: { captureStepScreenshots: true } });
    expect(
      withoutDebugMax({ options: { debugLevel: "max", debugMaxUntil: "2026-12-01T00:00:00.000Z" } })
    ).toEqual({});
    expect(
      withoutDebugMax({ options: { debugLevel: "screens", debugMaxUntil: "2026-12-01T00:00:00.000Z" } })
    ).toEqual({ options: { debugLevel: "screens" } });
    expect(nextDebugAttemptSeq(1.9)).toBe(2);
    expect(nextDebugAttemptSeq(-3)).toBe(1);
    expect(nextDebugAttemptSeq(Number.POSITIVE_INFINITY)).toBe(1);
  });
});

describe("debug migration pins", () => {
  it("keeps the merge-ai-flow-debug-counters migration and its grants", () => {
    const migrationName = readdirSync("supabase/migrations").find((name) =>
      name.endsWith("_merge_ai_flow_debug_counters.sql")
    );
    expect(migrationName).toBeTruthy();
    const sql = readFileSync(join("supabase/migrations", migrationName!), "utf8");
    expect(sql).toContain("greatest(");
    expect(sql).toContain("ai_flow_runs_keep_debug_counters");
    expect(sql).toContain("set search_path = pg_catalog, public");
    expect(sql).toContain(
      "revoke all on function public.merge_ai_flow_debug_counters(uuid, bigint, integer) from public"
    );
    expect(sql).toContain(
      "revoke all on function public.merge_ai_flow_debug_counters(uuid, bigint, integer) from anon"
    );
    expect(sql).toContain(
      "revoke all on function public.merge_ai_flow_debug_counters(uuid, bigint, integer) from authenticated"
    );
    expect(sql).toContain(
      "grant execute on function public.merge_ai_flow_debug_counters(uuid, bigint, integer) to service_role"
    );
  });

  it("hides debug_capture from owners: table-level select revoked, every other column granted", () => {
    const migrationName = readdirSync("supabase/migrations").find((name) =>
      name.endsWith("_guard_aiflow_debug_level.sql")
    );
    expect(migrationName).toBeTruthy();
    const sql = readFileSync(join("supabase/migrations", migrationName!), "utf8");
    // A column-level revoke alone does not hide the column while
    // authenticated keeps table-level select (Postgres grants access when
    // either holds), so the migration must revoke table-level select and
    // grant back every other column instead.
    expect(sql).toContain("revoke select on table public.ai_flow_run_steps from authenticated");
    expect(sql).toContain("revoke select on table public.ai_flow_run_steps from anon");
    expect(sql).toContain("grant select on table public.ai_flow_run_steps to service_role");
    expect(sql).toContain(
      "grant select (id, run_id, business_id, step_index, step_type, status, result, error, created_at, updated_at) on table public.ai_flow_run_steps to authenticated"
    );
    expect(sql).not.toContain("grant select (debug_capture)");
    expect(sql).not.toContain("revoke select (debug_capture)");
  });
});
