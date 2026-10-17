import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchPrivateRepoTarball } from "@/lib/hostinger/repo-archive";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function response(opts: {
  status: number;
  location?: string | null;
  bytes?: Uint8Array;
}) {
  const bytes = opts.bytes ?? new Uint8Array();
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return {
    status: opts.status,
    ok: opts.status >= 200 && opts.status < 300,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "location" ? (opts.location ?? null) : null
    },
    arrayBuffer: async () => copy
  };
}

describe("fetchPrivateRepoTarball", () => {
  it("throws when no token is set and does not call GitHub", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchPrivateRepoTarball()).rejects.toThrow(/Refusing to stage the private repo/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws when both tokens are whitespace, without calling GitHub", async () => {
    vi.stubEnv("NEWCOWORKER_REPO_READ_TOKEN", "   "); // pragma: allowlist secret
    vi.stubEnv("GITHUB_DIGEST_TOKEN", "   ");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchPrivateRepoTarball()).rejects.toThrow(/Refusing to stage the private repo/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a token that cannot be a header, without echoing it", async () => {
    vi.stubEnv("NEWCOWORKER_REPO_READ_TOKEN", "sekret$token"); // pragma: allowlist secret
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    let message = "";
    try {
      await fetchPrivateRepoTarball();
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/cannot be sent as a header/);
    expect(message).not.toContain("sekret$token");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("prefers the dedicated token over the digest token", async () => {
    vi.stubEnv("NEWCOWORKER_REPO_READ_TOKEN", "dedicated_token_value"); // pragma: allowlist secret
    vi.stubEnv("GITHUB_DIGEST_TOKEN", "digest_token_value");
    const bytes = new Uint8Array([9, 8, 7]);
    const fetchMock = vi.fn().mockResolvedValue(response({ status: 200, bytes }));
    vi.stubGlobal("fetch", fetchMock);
    const got = await fetchPrivateRepoTarball();
    expect(Buffer.from(got).equals(Buffer.from(bytes))).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url.startsWith("https://api.github.com/repos/")).toBe(true);
    expect(url.endsWith("/tarball/main")).toBe(true);
    expect(init.redirect).toBe("manual");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer dedicated_token_value");
    expect(headers.Authorization).not.toContain("digest_token_value");
    expect(headers.Accept).toBe("application/vnd.github+json");
    expect(headers["User-Agent"]).toBe("vps-bootstrap");
  });

  it("uses the digest token when the dedicated name is empty", async () => {
    vi.stubEnv("NEWCOWORKER_REPO_READ_TOKEN", ""); // pragma: allowlist secret
    vi.stubEnv("GITHUB_DIGEST_TOKEN", "digest_token_value");
    const fetchMock = vi.fn().mockResolvedValue(response({ status: 200, bytes: new Uint8Array([1]) }));
    vi.stubGlobal("fetch", fetchMock);
    await fetchPrivateRepoTarball();
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer digest_token_value");
  });

  it("uses the digest token when the dedicated name is unset", async () => {
    delete process.env.NEWCOWORKER_REPO_READ_TOKEN; // pragma: allowlist secret
    vi.stubEnv("GITHUB_DIGEST_TOKEN", "digest_token_value");
    const fetchMock = vi.fn().mockResolvedValue(response({ status: 200, bytes: new Uint8Array([1]) }));
    vi.stubGlobal("fetch", fetchMock);
    await fetchPrivateRepoTarball();
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer digest_token_value");
  });

  it("follows a redirect without sending the token to the second host", async () => {
    vi.stubEnv("GITHUB_DIGEST_TOKEN", "digest_token_value");
    const bytes = new Uint8Array([4, 5, 6]);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        response({ status: 302, location: "https://codeload.github.com/archive.tar.gz" })
      )
      .mockResolvedValueOnce(response({ status: 200, bytes }));
    vi.stubGlobal("fetch", fetchMock);
    const got = await fetchPrivateRepoTarball();
    expect(Buffer.from(got).equals(Buffer.from(bytes))).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstHeaders = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    const secondInit = fetchMock.mock.calls[1][1] as RequestInit;
    expect(firstHeaders.Authorization).toBe("Bearer digest_token_value");
    expect(secondInit.redirect).toBe("follow");
    expect(secondInit.headers).not.toHaveProperty("Authorization");
    expect(fetchMock.mock.calls[1][0]).toBe("https://codeload.github.com/archive.tar.gz");
    expect(JSON.stringify(secondInit.headers)).not.toContain("digest_token_value");
  });

  it("throws when a redirect has no Location", async () => {
    vi.stubEnv("GITHUB_DIGEST_TOKEN", "digest_token_value");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ status: 302, location: null })));
    await expect(fetchPrivateRepoTarball()).rejects.toThrow("repo tarball HTTP 302");
  });

  it("throws the status only when GitHub refuses the tarball", async () => {
    vi.stubEnv("GITHUB_DIGEST_TOKEN", "digest_token_value");
    const fetchMock = vi.fn().mockResolvedValue({
      ...response({ status: 503 }),
      text: async () => "digest_token_value leaked in the body"
    });
    vi.stubGlobal("fetch", fetchMock);
    let message = "";
    try {
      await fetchPrivateRepoTarball();
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toBe("repo tarball HTTP 503");
    expect(message).not.toContain("digest_token_value");
  });

  it("throws the second-hop status when the redirected download fails", async () => {
    vi.stubEnv("GITHUB_DIGEST_TOKEN", "digest_token_value");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response({ status: 302, location: "https://codeload.github.com/nope" }))
      .mockResolvedValueOnce(response({ status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchPrivateRepoTarball()).rejects.toThrow("repo tarball HTTP 500");
  });
});
