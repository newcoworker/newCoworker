/**
 * Download the private platform repo as a tarball, on the server.
 *
 * Fresh-box bootstrap used to `git clone` over HTTPS on the tenant VM. The
 * repo is private, so git asked for a username and the prompt died with
 * no TTY. Putting the token in the post-install script, or in a file the
 * script writes, leaves a credential on the box and in Hostinger's stored
 * copy of that script. This fetch keeps the token here. The orchestrator
 * pipes the bytes to the box over SSH stdin.
 *
 * A dedicated read token overrides the digest token. Production already has
 * the digest token, so a fresh deploy works before a narrower read token is
 * added. The digest token can write the repo. It never leaves this process.
 */
const DEDICATED_TOKEN_ENV = "NEWCOWORKER_REPO_READ_TOKEN"; // pragma: allowlist secret
const DIGEST_TOKEN_ENV = "GITHUB_DIGEST_TOKEN";
const TARBALL_URL = "https://api.github.com/repos/newcoworker/newCoworker/tarball/main"; // pragma: allowlist secret
const TOKEN_CHARSET = /^[A-Za-z0-9_]+$/;

function readRepoReadToken(): string {
  const dedicated = process.env[DEDICATED_TOKEN_ENV]?.trim() ?? "";
  const digest = process.env[DIGEST_TOKEN_ENV]?.trim() ?? "";
  const token = dedicated || digest;
  if (!token) {
    throw new Error(
      `Refusing to stage the private repo: set ${DEDICATED_TOKEN_ENV} or ${DIGEST_TOKEN_ENV}`
    );
  }
  if (!TOKEN_CHARSET.test(token)) {
    throw new Error(
      "Refusing to stage the private repo: the token contains characters that cannot be sent as a header"
    );
  }
  return token;
}

/**
 * GitHub answers the tarball URL with a redirect to codeload. Fetch strips
 * Authorization on a cross-origin redirect, and a manual follow must not
 * copy the token onto that second request. A direct 200 is also accepted.
 * Failures name the status only: the body and the token stay out of the error.
 */
export async function fetchPrivateRepoTarball(): Promise<Buffer> {
  const token = readRepoReadToken();
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "vps-bootstrap"
  };
  const first = await fetch(TARBALL_URL, { redirect: "manual", headers });
  if (first.status >= 300 && first.status < 400) {
    const location = first.headers.get("location");
    if (!location) {
      throw new Error(`repo tarball HTTP ${first.status}`);
    }
    const nextUrl = new URL(location, TARBALL_URL).href;
    const second = await fetch(nextUrl, {
      redirect: "follow",
      headers: {
        Accept: headers.Accept,
        "User-Agent": headers["User-Agent"]
      }
    });
    if (!second.ok) {
      throw new Error(`repo tarball HTTP ${second.status}`);
    }
    return Buffer.from(await second.arrayBuffer());
  }
  if (!first.ok) {
    throw new Error(`repo tarball HTTP ${first.status}`);
  }
  return Buffer.from(await first.arrayBuffer());
}
