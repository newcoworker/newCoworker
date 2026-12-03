import { describe, expect, it } from "vitest";
import {
  isBlockedAddress,
  isBlockedHostname,
  parsePublicUrl,
} from "../supabase/functions/_shared/net/outbound_url";

describe("isBlockedAddress IPv4 ranges", () => {
  it.each([
    ["0.0.0.0", "0/8"],
    ["0.1.2.3", "0/8"],
    ["10.0.0.0", "10/8"],
    ["10.0.0.5", "10/8"],
    ["10.255.255.255", "10/8"],
    ["100.64.0.0", "100.64/10"],
    ["100.64.0.1", "100.64/10"],
    ["100.100.100.200", "100.64/10"],
    ["100.127.255.255", "100.64/10"],
    ["127.0.0.0", "127/8"],
    ["127.0.0.1", "127/8"],
    ["127.53.1.2", "127/8"],
    ["169.254.0.0", "169.254/16"],
    ["169.254.169.254", "169.254/16"],
    ["172.16.0.0", "172.16/12"],
    ["172.20.0.1", "172.16/12"],
    ["172.31.255.255", "172.16/12"],
    ["192.0.0.0", "192.0.0/24"],
    ["192.0.0.170", "192.0.0/24"],
    ["192.0.2.1", "192.0.2/24"],
    ["192.0.2.99", "192.0.2/24"],
    ["192.168.0.0", "192.168/16"],
    ["192.168.1.1", "192.168/16"],
    ["198.18.0.0", "198.18/15"],
    ["198.18.0.1", "198.18/15"],
    ["198.19.255.255", "198.18/15"],
    ["198.51.100.0", "198.51.100/24"],
    ["198.51.100.200", "198.51.100/24"],
    ["203.0.113.0", "203.0.113/24"],
    ["203.0.113.77", "203.0.113/24"],
    ["224.0.0.0", "224/3"],
    ["224.0.0.1", "224/3"],
    ["240.0.0.1", "224/3"],
    ["255.255.255.255", "224/3"],
  ])("blocks %s (%s)", (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each([
    "93.184.216.34",
    "8.8.8.8",
    "1.1.1.1",
    "100.63.0.1",
    "100.128.0.1",
    "172.15.0.1",
    "172.32.0.1",
    "192.0.1.1",
    "192.0.3.1",
    "192.167.1.1",
    "192.169.0.1",
    "198.17.0.1",
    "198.20.0.1",
    "198.51.99.1",
    "198.51.101.1",
    "203.0.112.1",
    "203.0.114.1",
    "223.255.255.255",
  ])("allows public IPv4 %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });

  it.each([
    "",
    "   ",
    "not-an-ip",
    "256.1.1.1",
    "1.2.3",
    "1.2.3.4.5",
    "01.2.3.4",
    "1.2.3.256",
    "-1.2.3.4",
    "1.2.3.-4",
    "[]",
  ])("blocks unparseable IPv4 %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it("trims surrounding whitespace before classifying", () => {
    expect(isBlockedAddress(" 10.0.0.1 ")).toBe(true);
    expect(isBlockedAddress(" 93.184.216.34 ")).toBe(false);
  });
});

describe("isBlockedAddress IPv6 ranges", () => {
  it.each([
    "::",
    "::1",
    "fc00::1",
    "fd00::1",
    "fdff::1",
    "fe80::1",
    "fe90::1",
    "febf::1",
    "fec0::1",
    "fecf::1",
    "feff::1",
    "ff00::1",
    "ff02::1",
    "fffe::1",
    "2001:db8::1",
    "2001:db8:85a3::8a2e:370:7334",
  ])("blocks %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each([
    "::ffff:10.0.0.1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:192.168.0.1",
    "::ffff:a9fe:a9fe",
    "::ffff:7f00:1",
    "::ffff:0a00:0005",
    "0:0:0:0:0:ffff:192.168.0.1",
    "0:0:0:0:0:ffff:c0a8:0001",
    "::127.0.0.1",
    "::10.0.0.1",
    "::a9fe:a9fe",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b::7f00:1",
    "64:ff9b::0a00:0005",
    "0064:ff9b:0:0:0:0:a9fe:a9fe",
    "2002:7f00:1::",
    "2002:a9fe:a9fe::",
    "2002:0a00:5::",
  ])("blocks embedded IPv4 %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each([
    "2606:4700::1111",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
    "2606:2800:220:1:248:1893:25c8:1946",
    "fe7f::1",
    "fb00::1",
    "::ffff:808:808",
    "::ffff:5db8:d822",
    "::93.184.216.34",
    "64:ff9b::5db8:d822",
    "2002:5db8:d822::",
  ])("allows public IPv6 %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });

  it.each([
    ":::1",
    "fe80::1::1",
    "gggg::1",
    "12345::1",
    "fe80::1%eth0",
    "::ffff:not-an-ip",
    "::ffff:999.1.1.1",
    "2001:db8:::1",
    "2001:db8:85a3:8a2e:370:7334:1234:5678:9abc",
    "1:2:3:4:5:6:7",
    "1:2:3:4:5:6:7:8:9",
  ])("blocks unparseable IPv6 %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it("accepts brackets, uppercase, and surrounding whitespace", () => {
    expect(isBlockedAddress("[::1]")).toBe(true);
    expect(isBlockedAddress("[2606:4700::1111]")).toBe(false);
    expect(isBlockedAddress("FE80::1")).toBe(true);
    expect(isBlockedAddress("FF02::1")).toBe(true);
    expect(isBlockedAddress(" 2606:4700::1111 ")).toBe(false);
  });

  it("blocks a compressed form with more than seven groups", () => {
    // "::" can only stand in for at most seven groups; eight named
    // groups around it do not parse, so the input is blocked.
    expect(isBlockedAddress("1:2:3:4:5:6:7::8")).toBe(true);
  });

  it("blocks non-string input", () => {
    expect(isBlockedAddress(undefined as unknown as string)).toBe(true);
    expect(isBlockedAddress(null as unknown as string)).toBe(true);
    expect(isBlockedAddress(123 as unknown as string)).toBe(true);
    expect(isBlockedAddress({} as unknown as string)).toBe(true);
  });
});

describe("isBlockedHostname", () => {
  it.each([
    "",
    "localhost",
    "LOCALHOST",
    "localhost.",
    "foo.localhost",
    "foo.bar.localhost",
    "foo.local",
    "foo.internal",
    "metadata",
    "metadata.google.internal",
    "metadata.google.internal.",
  ])("blocks %s", (host) => {
    expect(isBlockedHostname(host)).toBe(true);
  });

  it.each([
    "example.com",
    "api.example.com",
    "notlocalhost.com",
    "localhost.example.com",
    "foo.metadata",
    "internal.example.com",
    "metadata.google.com",
  ])("allows %s", (host) => {
    expect(isBlockedHostname(host)).toBe(false);
  });

  it("blocks non-string input", () => {
    expect(isBlockedHostname(undefined as unknown as string)).toBe(true);
    expect(isBlockedHostname(null as unknown as string)).toBe(true);
    expect(isBlockedHostname(123 as unknown as string)).toBe(true);
  });
});

describe("parsePublicUrl", () => {
  it("returns the URL for a public https URL", () => {
    const url = parsePublicUrl("https://example.com/feed");
    expect(url?.hostname).toBe("example.com");
    expect(url?.pathname).toBe("/feed");
  });

  it("keeps port, path, and query", () => {
    const url = parsePublicUrl("https://api.example.com:8443/x?y=1");
    expect(url?.port).toBe("8443");
    expect(url?.search).toBe("?y=1");
  });

  it("rejects http by default and allows it with allowHttp", () => {
    expect(parsePublicUrl("http://example.com/x")).toBeNull();
    expect(parsePublicUrl("http://example.com/x", { allowHttp: true })?.protocol).toBe("http:");
  });

  it("rejects non-https schemes", () => {
    expect(parsePublicUrl("ftp://example.com/x")).toBeNull();
    expect(parsePublicUrl("file:///etc/passwd")).toBeNull();
  });

  it("rejects userinfo", () => {
    expect(parsePublicUrl("https://user:pass@example.com/")).toBeNull();
    expect(parsePublicUrl("https://user@example.com/")).toBeNull();
  });

  it("rejects blocked hostnames", () => {
    expect(parsePublicUrl("https://localhost/")).toBeNull();
    expect(parsePublicUrl("https://foo.localhost/")).toBeNull();
    expect(parsePublicUrl("https://foo.local/")).toBeNull();
    expect(parsePublicUrl("https://foo.internal/")).toBeNull();
    expect(parsePublicUrl("https://metadata.google.internal/")).toBeNull();
  });

  it("rejects bare IP hosts", () => {
    expect(parsePublicUrl("https://93.184.216.34/")).toBeNull();
    expect(parsePublicUrl("https://[2606:4700::1111]/")).toBeNull();
    expect(parsePublicUrl("https://127.0.0.1/")).toBeNull();
    expect(parsePublicUrl("https://[::1]/")).toBeNull();
  });

  it("rejects obfuscated IPv4 forms the URL parser canonicalizes", () => {
    expect(parsePublicUrl("https://0x7f.0.0.1/")).toBeNull();
    expect(parsePublicUrl("https://0177.0.0.1/")).toBeNull();
    expect(parsePublicUrl("https://2130706433/")).toBeNull();
  });

  it("rejects a short dotted form the URL parser canonicalizes into a bare IP", () => {
    // WHATWG URL reads "1.2.3" as 1.2.0.3, a bare IP host, so it is
    // rejected like any other bare IP; it is never kept as "1.2.3".
    expect(parsePublicUrl("https://1.2.3/")).toBeNull();
  });

  it("rejects unparseable input and non-strings", () => {
    expect(parsePublicUrl("not a url")).toBeNull();
    expect(parsePublicUrl("")).toBeNull();
    expect(parsePublicUrl("https://")).toBeNull();
    expect(parsePublicUrl(123)).toBeNull();
    expect(parsePublicUrl(null)).toBeNull();
    expect(parsePublicUrl(undefined)).toBeNull();
  });

  it("is case-insensitive for scheme and host and trims whitespace", () => {
    const url = parsePublicUrl("  HTTPS://EXAMPLE.COM/x  ");
    expect(url?.protocol).toBe("https:");
    expect(url?.hostname).toBe("example.com");
  });
});
