import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  isBlockedIp,
  normalizeSetmoreUrl,
  setmoreWebhookAuthorized,
  SetmoreSettingsError
} from "@/lib/setmore/urls";

const SECRET = "a".repeat(48);

describe("isBlockedIp", () => {
  it("blocks loopback, private, link-local, and unparseable addresses", () => {
    for (const blocked of [
      "",
      "::1",
      "::",
      "0.0.0.0",
      "fe80::1",
      "fe9a::1",
      "febf::1",
      "fec0::1",
      "feff::1",
      "fc00::1",
      "fd12::1",
      "10.1.2.3",
      "127.0.0.1",
      "0.1.2.3",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.1",
      "192.168.1.1",
      "100.64.0.1",
      "100.127.1.1",
      "1.2.3",
      "1.2.3.999",
      "[::1]",
      "::ffff:127.0.0.1",
      "::FFFF:10.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:7f00:1",
      "::ffff:a9fe:a9fe",
      "0:0:0:0:0:ffff:192.168.0.1",
      "::ffff:not-an-ip",
      "ff02::1",
      // Documentation range 2001:db8::/32, blocked by the shared
      // classifier (used to be allowed by this helper alone).
      "2001:db8::1"
    ]) {
      expect(isBlockedIp(blocked), blocked).toBe(true);
    }
  });

  it("allows public addresses, including the edges of the private ranges", () => {
    for (const open of [
      "8.8.8.8",
      "1.1.1.1",
      "172.15.0.1",
      "172.32.0.1",
      "192.167.1.1",
      "11.0.0.1",
      "100.63.0.1",
      "100.128.0.1",
      "169.253.1.1",
      "fe7f::1",
      "::ffff:8.8.8.8",
      "::ffff:808:808"
    ]) {
      expect(isBlockedIp(open), open).toBe(false);
    }
  });
});

describe("blocked hostnames", () => {
  it("rejects local and metadata names, and a dot-only host", () => {
    for (const host of [
      ".",
      "localhost",
      "localhost.",
      "metadata",
      "metadata.google.internal",
      "printer.local",
      "box.localhost",
      "svc.internal"
    ]) {
      expect(() => normalizeSetmoreUrl(`https://${host}/book`, { label: "Booking page" }), host).toThrow(
        /public/
      );
    }
  });

  it("allows a public host, including a trailing dot", () => {
    expect(normalizeSetmoreUrl("https://setmore.com./book", { label: "Booking page" })).toBe(
      "https://setmore.com./book"
    );
    expect(normalizeSetmoreUrl("https://booking.setmore.com/book", { label: "Booking page" })).toBe(
      "https://booking.setmore.com/book"
    );
  });
});

describe("normalizeSetmoreUrl", () => {
  it("returns null for empty input and strips the hash", () => {
    expect(normalizeSetmoreUrl(null, { label: "Booking page" })).toBeNull();
    expect(normalizeSetmoreUrl(undefined, { label: "Booking page" })).toBeNull();
    expect(normalizeSetmoreUrl("  ", { label: "Booking page" })).toBeNull();
    expect(normalizeSetmoreUrl("https://setmore.com/book#later", { label: "Booking page" })).toBe(
      "https://setmore.com/book"
    );
  });

  it("rewrites webcal only when asked", () => {
    expect(
      normalizeSetmoreUrl("webcal://setmore.com/feed.ics", {
        allowWebcal: true,
        label: "Calendar feed"
      })
    ).toBe("https://setmore.com/feed.ics");
    expect(() =>
      normalizeSetmoreUrl("webcal://setmore.com/feed.ics", { label: "Booking page" })
    ).toThrow(/https/);
  });

  it("rejects anything that is not a public https URL", () => {
    const bad: unknown[] = [
      12,
      "not a url",
      "http://setmore.com/book",
      "https://user:pass@setmore.com/book",
      "https://localhost/book",
      "https://127.0.0.1/book",
      "https://setmore.com/" + "a".repeat(500)
    ];
    for (const value of bad) {
      expect(() => normalizeSetmoreUrl(value, { label: "Booking page" })).toThrow(
        SetmoreSettingsError
      );
    }
  });

  it("allows a public IPv6 literal", () => {
    expect(normalizeSetmoreUrl("https://[2606:4700::1111]/feed.ics", { label: "Calendar feed" })).toBe(
      "https://[2606:4700::1111]/feed.ics"
    );
  });
});

describe("setmore webhook auth", () => {
  const body = '{"id":"1"}';
  const mac = createHmac("sha256", SECRET).update(body).digest("hex");

  it("matches a raw or prefixed signature and rejects a bad one", () => {
    expect(
      setmoreWebhookAuthorized({ secret: SECRET, token: null, signature: mac, rawBody: body })
    ).toBe(true);
    expect(
      setmoreWebhookAuthorized({
        secret: SECRET,
        token: null,
        signature: `sha256=${mac}`,
        rawBody: body
      })
    ).toBe(true);
    expect(
      setmoreWebhookAuthorized({ secret: SECRET, token: null, signature: "zz", rawBody: body })
    ).toBe(false);
    expect(
      setmoreWebhookAuthorized({
        secret: SECRET,
        token: null,
        signature: "a".repeat(64),
        rawBody: body
      })
    ).toBe(false);
  });

  it("requires the secret, and both factors when both are sent", () => {
    expect(
      setmoreWebhookAuthorized({ secret: "  ", token: SECRET, signature: null, rawBody: body })
    ).toBe(false);
    expect(
      setmoreWebhookAuthorized({ secret: SECRET, token: SECRET, signature: null, rawBody: body })
    ).toBe(true);
    expect(
      setmoreWebhookAuthorized({ secret: SECRET, token: "nope", signature: null, rawBody: body })
    ).toBe(false);
    expect(
      setmoreWebhookAuthorized({ secret: SECRET, token: null, signature: mac, rawBody: body })
    ).toBe(true);
    expect(
      setmoreWebhookAuthorized({ secret: SECRET, token: null, signature: "aa", rawBody: body })
    ).toBe(false);
    expect(
      setmoreWebhookAuthorized({ secret: SECRET, token: SECRET, signature: mac, rawBody: body })
    ).toBe(true);
    expect(
      setmoreWebhookAuthorized({
        secret: SECRET,
        token: SECRET,
        signature: "b".repeat(64),
        rawBody: body
      })
    ).toBe(false);
    expect(
      setmoreWebhookAuthorized({ secret: SECRET, token: null, signature: null, rawBody: body })
    ).toBe(false);
  });
});
