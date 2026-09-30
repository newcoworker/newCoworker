# Root `package.json` overrides: why each pin exists

`package.json` cannot hold comments, so the reasons live here. Keep this file
in step with the `overrides` block: when you add, change, or remove an
override, update the matching row in the same PR. The point is that "can this
pin come out?" should be a lookup, not an investigation. (PR #1181 spent real
effort reverse-engineering three of these from lockfile history; this file
exists so nobody does that again.)

An override that matches nothing is inert: npm applies it only when some
dependency tree actually requests the package. Keeping an orphaned pin is
cheap insurance that a future dependency reintroducing the package lands on a
safe version instead of silently reopening a fixed advisory.

When the overridden package is ALSO a direct dependency, the override MUST
be the `$name` form (`"postcss": "$postcss"`), not a second copy of the
version range. npm rejects a literal override whose spec does not match the
direct dep exactly (`EOVERRIDE`), and Dependabot hits that on every bump:
it rewrites the override to the new exact version while leaving the direct
range alone, then the updater job on main fails with "Override for
X@Y conflicts with direct dependency." The `$name` form keeps nested copies
on the direct pin and lets Dependabot bump only the direct entry. A CI
guard in `tests/dependency-overrides.test.ts` fails the PR if a dual-listed
pin regresses to a literal.

## Current overrides

| Override | Introduced | Reason | Status (Aug 2026) |
| --- | --- | --- | --- |
| `@hono/node-server: ^2.0.5` | PR #825 (Jul 21, 2026) | Dependabot alert #37: path traversal in `serve-static` on Windows (moderate). Transitive under `@modelcontextprotocol/sdk`, which declared `^1.19.9` with no patched 1.x available. | **Orphaned.** The SDK was removed in PR #1181; nothing requests this package now. Kept as a safety pin; safe to delete if it blocks something. |
| `axios: $axios` | Apr 2026 (pre-PR-flow commit `ec2625da`, bumped since; `$name` form Sep 2026) | `@nangohq/node` and `@nangohq/types` pin axios exactly (currently `1.18.0`); the override forces the patched line when advisories land faster than Nango releases. Direct pin is `^1.20.0`. | **Live.** Nested copies follow the direct dep. |
| `fast-uri: ^3.1.5` | PR #809 (Jul 21, 2026, rider on the Gemini model migration) | GHSA-v2hh-gcrm-f6hx: host-confusion advisory, reached through `ajv` 8.x chains. | **Orphaned.** Both `ajv` chains that pulled it arrived via `@modelcontextprotocol/sdk` (removed in #1181). Kept as a safety pin: any future dep using `ajv` 8.x would re-pull it. |
| `image-size: ^2.0.4` | Sep 25, 2026 (Dependabot alert #67) | GHSA-5p2g-fcmc-qvqq / CVE-2025-71329 (high, JXL/HEIF infinite loop) and GHSA-w3rx-r6r6-pgpr (high, ICNS infinite loop). Both are fixed in 2.0.3; 2.0.4 is the current release. `pptxgenjs` 4.0.1 depends on `^1.2.1`, which cannot resolve to 2.x, so a direct dependency does not move the nested copy. | **Live.** The PowerPoint exporter (`src/lib/pptx/from-markdown.ts`) builds text-only decks, and pptxgenjs 4.0.1 never loads `image-size`. The pin stays so a later `addImage` cannot reinstall 1.2.1. |
| `ip-address: ^10.7.2` | PR #1144 (Aug 3, 2026); raised Sep 30, 2026 | GHSA-mwp4-54f8-5fhr (high) plus later moderate parse bugs (GHSA-rpw4-54j3-4h4q, GHSA-2vr4-cq9g-pvrc, GHSA-j6r3-76f7-8jcv, GHSA-h3mg-xc3c-68pw). 10.5.1 closes the first pair; 10.7.1 is the first release past `<=10.7.0`. Reached through `express-rate-limit`. Note: our own SSRF protection is `src/lib/net/ip-classification.ts` and never used this package. | **Orphaned.** `express-rate-limit` came only via `@modelcontextprotocol/sdk` (removed in #1181). Kept as a safety pin given the advisory severity. The root lockfile does not install the package today; zapier and aiflow-render do. |
| `js-yaml: ^4.3.2` | Sep 2026 (Dependabot alert #65) | GHSA-2883-xcg3-v3hh / CVE-2026-84375 (high): `maxTotalMergeKeys` does not count empty merge sources, so a small YAML document can burn CPU. Reached through `eslint` → `@eslint/eslintrc` 3.3.6 (`^4.3.0`, resolved 4.3.1). 4.3.2 is the patched 4.x line; do not raise this to 5.x (eslint stays on 4). `@eslint/eslintrc` 3.3.7 already requires `^4.3.2`; the override keeps nested copies on the patch if a later eslint bump re-pulls 3.3.6. | **Live.** Dev-only (root audit is `--omit=dev`); eslint parses our own config, not tenant YAML. |
| `postcss: $postcss` | PR #217 (Jun 18, 2026, originally `>=8.5.10`; `$name` form Sep 2026) | Moderate parsing advisory; the override dedupes Next.js's nested older copy onto the patched version. Direct pin is `^8.5.26`. | **Live.** Nested copies follow the direct dep (`next`, `@tailwindcss/postcss`, `sanitize-html`, `vite`). |
| `sharp: $sharp` | PR #812 (Jul 21, 2026; `$name` form Sep 2026) | GHSA-f88m-g3jw-g9cj: libvips advisory. `next` optionally pins a vulnerable range (16.3.4 requires `^0.35.4` for AVIF). Direct pin is `^0.35.4`. | **Live.** Nested copies follow the direct dep. |

## Rules of thumb

- Prefer an override over waiting on an upstream release only when the
  advisory is live in our tree and the owning package has no patched release
  we can adopt directly (same rule as the sub-tree guidance in
  `.github/workflows/audit.yml`).
- If the package is also a direct dependency, write `"foo": "$foo"`, never a
  second copy of the version range. Literal dual-listing is what failed the
  Dependabot updater on 2026-09-05 (postcss 8.5.26, axios 1.20.0, sharp
  0.35.4).
- When the last requester of an overridden package leaves the tree, mark the
  row **Orphaned** here rather than deleting the pin, unless the pin itself
  starts causing ERESOLVE conflicts.
- When the pin exists because npm has **no patched release yet**, a comment
  is not a reminder. Add a row to `.github/unpatched-release-watch.json` in
  the same PR. The Monday workflow
  `.github/workflows/unpatched-release-watch.yml` queries npm and opens one
  GitHub issue when the registry has `minRelease` while the lockfile is
  still behind. After you bump the override and lockfile, delete the row
  (a leftover row fails the watch as stale, same ratchet as the audit
  allowlist). Dependabot does not bump `overrides`, so this waitlist is
  the signal.
## Sub-tree overrides

The sub-trees carry their own `overrides` in their own `package.json` files.
Same rules as the root: an override is a ceiling that needs raising, not a
fix that stays fixed, and each one exists for an advisory that was live in
that tree when pinned (the audit matrix in `.github/workflows/audit.yml`
audits every tree the way CI does, dev deps included).

### `zapier/` (published integration; pins ride `zapier-platform-cli`'s tree)

| Package | Pin | Why |
| --- | --- | --- |
| `adm-zip` | `>=0.6.1` | GHSA-xcpc-8h2w-3j85 (crafted ZIP memory blowup) plus GHSA-vwc7-r8mq-g2x9 / CVE-2026-76845 (symlink-following extract overwrite). 0.6.1 (2026-09-11) blocks extraction from writing through destination symlinks. CLI still pins 0.5.x exactly; the override keeps the tree on the patched line. Drop the override once `zapier-platform-cli` pins `>=0.6.1` itself. |
| `brace-expansion` | `>=5.0.12` | GHSA-rgw5-rvv9-x895, then GHSA-qhr7-859c-m2p7 and GHSA-6j4f-fj2g-mc7p (stack exhaustion, fixed in 5.0.11 / 5.0.10) and GHSA-q2hr-2g5m-vwhr (quadratic expansion, fixed in 5.0.12). A `>=` floor does not move the lockfile by itself, so the pin and the lockfile move together. |
| `form-data` | `>=4.0.6` | advisory floor, transitive via the CLI |
| `tar` | `>=7.5.21` | advisory floor, transitive via the CLI |
| `tmp` | `>=0.2.6` | advisory floor, transitive via the CLI |
| `sigstore` / `@sigstore/core` | `>=4.1.1` / `>=3.2.1` | advisory floors in the CLI's publish chain |
| `yeoman-environment` | `>=6.0.1` | advisory floor, transitive via the CLI |
| `minimatch` | `>=10.0.3` | ReDoS-class advisory floor |
| `ip-address` | `^10.7.2` | same advisory family as the root/aiflow-render pins. 10.4.0 is inside `<=10.7.0` (GHSA-j6r3-76f7-8jcv, GHSA-h3mg-xc3c-68pw) as well as the earlier `<=10.5.0` pair. Our SSRF guard does not use this package. |
| `undici` | `^6.29.0` | GHSA-rfgv-xxqx-mfg5 (high, unrequested WebSocket subprotocol) plus GHSA-3wwx-pv8p-q78v and GHSA-r53p-7pc4-xj5r, all fixed in 6.28.1. Caret on the 6.x line, not `>=`: node-gyp asks for `^6.25.0`, and an unbounded `>=` once resolved to an 8.x major the CLI did not expect. |

### `cloudflare/email-worker/`

| Package | Pin | Why |
| --- | --- | --- |
| `sharp` | `^0.35.3` | advisory floor in the attachment-processing chain |
| `undici` | `^7.29.0` | GHSA-8xcm-r25x-g524 / GHSA-4cwx-7wf7-3272; CARET deliberately, not `>=` (an unbounded `>=` once resolved to a v8 major the tooling did not expect) |

### `vps/aiflow-render/`

| Package | Pin | Why |
| --- | --- | --- |
| `ip-address` | `^10.7.2` | same advisory family as the zapier/root pins. `express-rate-limit` depends on `^10.2.0`, which cannot leave 10.4.0 on its own. |
