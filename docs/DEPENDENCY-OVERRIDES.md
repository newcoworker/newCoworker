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
| `argparse: ^2.0.1` | Oct 2026 (Dependabot alert #76) | GHSA-hp3w-g68c-fv3c (high): `sprintf-js` `<=1.1.3` can exhaust memory on a format string with an unbounded precision specifier, and npm has no release outside that range (latest is 1.1.3). The only root path is `mammoth@1.13.0` (`argparse: ~1.0.3`) to `argparse@1.0.10` to `sprintf-js@1.0.3`. `mammoth` 1.13.0 is current and still pins argparse 1. argparse 2.x dropped `sprintf-js`. Only `bin/mammoth` loads argparse; `extractRawText` does not. argparse 2 still accepts the camelCase methods that bin calls (`addArgument`, `addMutuallyExclusiveGroup`, `parseArgs`). `js-yaml` already depends on `argparse@^2.0.1`. Do not raise this to 3.x: argparse 3 dropped those camelCase aliases. | **Live.** |
| `axios: $axios` | Apr 2026 (pre-PR-flow commit `ec2625da`, bumped since; `$name` form Sep 2026) | `@nangohq/node` and `@nangohq/types` pin axios exactly (currently `1.18.0`); the override forces the patched line when advisories land faster than Nango releases. Direct pin is `^1.20.0`. | **Live.** Nested copies follow the direct dep. |
| `fast-uri: ^3.1.5` | PR #809 (Jul 21, 2026, rider on the Gemini model migration) | GHSA-v2hh-gcrm-f6hx: host-confusion advisory, reached through `ajv` 8.x chains. | **Orphaned.** Both `ajv` chains that pulled it arrived via `@modelcontextprotocol/sdk` (removed in #1181). Kept as a safety pin: any future dep using `ajv` 8.x would re-pull it. |
| `image-size: ^2.0.4` | Sep 25, 2026 (Dependabot alert #67) | GHSA-5p2g-fcmc-qvqq / CVE-2025-71329 (high, JXL/HEIF infinite loop) and GHSA-w3rx-r6r6-pgpr (high, ICNS infinite loop). Both are fixed in 2.0.3; 2.0.4 is the current release. `pptxgenjs` 4.0.1 depends on `^1.2.1`, which cannot resolve to 2.x, so a direct dependency does not move the nested copy. | **Live.** The PowerPoint exporter (`src/lib/pptx/from-markdown.ts`) builds text-only decks, and pptxgenjs 4.0.1 never loads `image-size`. The pin stays so a later `addImage` cannot reinstall 1.2.1. |
| `ip-address: ^10.7.2` | PR #1144 (Aug 3, 2026); floor raised Sep 30, 2026 | GHSA-mwp4-54f8-5fhr (high, the original pin) plus GHSA-rpw4-54j3-4h4q and GHSA-2vr4-cq9g-pvrc (moderate, patched in 10.5.1) and GHSA-j6r3-76f7-8jcv / GHSA-h3mg-xc3c-68pw (moderate, `<=10.7.0`, patched in 10.7.1). 10.7.2 is the current 10.x release. `^10.4.0` still allowed 10.4.0 through 10.7.0, which is what the lockfiles had resolved. Our own SSRF protection is `src/lib/net/ip-classification.ts` and never used this package. | **Orphaned** at the root (nothing requests it after `@modelcontextprotocol/sdk` left in #1181). Live in `zapier/` (via `socks`) and `vps/aiflow-render/` (via `express-rate-limit`), which pin the same floor. |
| `js-yaml: ^4.3.2` | Sep 2026 (Dependabot alert #65) | GHSA-2883-xcg3-v3hh / CVE-2026-84375 (high): `maxTotalMergeKeys` does not count empty merge sources, so a small YAML document can burn CPU. Reached through `eslint` → `@eslint/eslintrc` 3.3.6 (`^4.3.0`, resolved 4.3.1). 4.3.2 is the patched 4.x line; do not raise this to 5.x (eslint stays on 4). `@eslint/eslintrc` 3.3.7 already requires `^4.3.2`; the override keeps nested copies on the patch if a later eslint bump re-pulls 3.3.6. | **Live.** Dev-only (root audit is `--omit=dev`); eslint parses our own config, not tenant YAML. |
| `postcss: $postcss` | PR #217 (Jun 18, 2026, originally `>=8.5.10`; `$name` form Sep 2026) | Moderate parsing advisory; the override dedupes Next.js's nested older copy onto the patched version. Direct pin is `^8.5.26`. | **Live.** Nested copies follow the direct dep (`next`, `@tailwindcss/postcss`, `sanitize-html`, `vite`). |
| `sharp: $sharp` | PR #812 (Jul 21, 2026; `$name` form Sep 2026) | GHSA-f88m-g3jw-g9cj: libvips advisory. `next` optionally pins a vulnerable range (16.3.4 requires `^0.35.4` for AVIF). Direct pin is `^0.35.4`. | **Live.** Nested copies follow the direct dep. |

## Direct file replacement: `micromatch` (not an override)

Dependabot alerts #72 (root) and #73 (`zapier/`) are GHSA-vfj7-8cjw-p6xm /
CVE-2026-93687: `braces` <=3.0.3 stack-overflows on a deeply nested pattern,
and 3.0.3 is the newest release. Do not pin a `braces` version.

`micromatch` 4.0.8 is the only parent in both trees, and it is still the
latest release. It depends on `braces`. Nothing we can upgrade has dropped
that edge:

- Root, dev only: `@next/eslint-plugin-next` (via `eslint-config-next`) →
  `fast-glob@3.3.1` → `micromatch@^4.0.4` → `braces`. `fast-glob` calls
  `braces` (expand), `scan`, and `makeRe`.
- `zapier/`, dev only, through `zapier-platform-cli`: `yeoman-environment` →
  `globby` → `fast-glob@3.3.3` → `micromatch`, and `yeoman-environment` →
  `which-package-manager` → `micromatch.isMatch`. `yeoman-generator`'s
  `mem-fs-editor` reaches the same `fast-glob`.

Both package.json files depend on `micromatch` directly at
`file:overrides/micromatch-picomatch` (the zapier spec is
`file:../overrides/micromatch-picomatch`). That folder is version 4.0.8, so
it satisfies those ranges and dedupes. Matching goes through picomatch
2.3.2 (the `scan` / `makeRe` micromatch 4.0.8 already delegates to; picomatch
4 returns different `scan().parts` and breaks fast-glob). Expansion goes
through `brace-expansion` >=5.0.12, which already caps nesting depth.

This is intentionally not an `overrides` entry. A `file:` override,
including the `$micromatch` form, is re-resolved relative to each parent.
npm then records a link such as
`node_modules/fast-glob/overrides/micromatch-picomatch`, which is not on
disk, and `npm ls` reports the tree invalid. A direct dependency of the
same version dedupes to one copy. `install-links=true` in the root `.npmrc`
and in `zapier/.npmrc` packs that copy into `node_modules` instead of
symlinking it: the zapier package lives outside `overrides/`, and a symlink
would look for picomatch from the real folder rather than from
`zapier/node_modules`.

The drop-in test imports the installed package, so knip counts the direct
pin as used. That test also loads transitive `fast-glob` and checks that
`braces` cannot be resolved; those two are ignored as unlisted in
`knip.json` because `fast-glob` stays transitive and `braces` must not be
installed. Drop the pin, the folder, and both `install-links` lines when
`fast-glob` or `micromatch` stops depending on `braces`.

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
| `brace-expansion` | `>=5.0.12` | GHSA-rgw5-rvv9-x895 was the original floor (`>=5.0.9`). 5.0.9 is still inside GHSA-qhr7-859c-m2p7 (`<5.0.11`), GHSA-6j4f-fj2g-mc7p (`<5.0.10`), and GHSA-q2hr-2g5m-vwhr (`<5.0.12`). `minimatch` asks for `^5.0.5`, which allows those releases, so the override is the floor. |
| `form-data` | `>=4.0.6` | advisory floor, transitive via the CLI |
| `tar` | `>=7.5.21` | advisory floor, transitive via the CLI |
| `tmp` | `>=0.2.6` | advisory floor, transitive via the CLI |
| `sigstore` / `@sigstore/core` | `>=4.1.1` / `>=3.2.1` | advisory floors in the CLI's publish chain |
| `yeoman-environment` | `>=6.0.1` | advisory floor, transitive via the CLI |
| `minimatch` | `>=10.0.3` | ReDoS-class advisory floor |
| `ip-address` | `^10.7.2` | same advisory family as the root pin. `socks` asks for `^10.1.1`. Our SSRF guard does not use this package |
| `undici` | `^6.28.1` | GHSA-rfgv-xxqx-mfg5 (high, `<6.28.1`) plus GHSA-3wwx-pv8p-q78v and GHSA-r53p-7pc4-xj5r, reached through `node-gyp`'s `^6.25.0`. Caret stays on 6.x: an unbounded `>=` can resolve to a later major the CLI does not expect |

### `cloudflare/email-worker/`

| Package | Pin | Why |
| --- | --- | --- |
| `sharp` | `^0.35.5` | GHSA-wq5f-xc86-pv6w (librsvg, CVE-2026-96889) is `<0.35.5`. `miniflare` still asks for `0.35.4` exactly, so the override is the floor. The older `^0.35.3` pin allowed that vulnerable copy. |
| `undici` | `^7.29.0` | GHSA-8xcm-r25x-g524 / GHSA-4cwx-7wf7-3272; CARET deliberately, not `>=` (an unbounded `>=` once resolved to a v8 major the tooling did not expect) |

### `vps/aiflow-render/`

| Package | Pin | Why |
| --- | --- | --- |
| `ip-address` | `^10.7.2` | same advisory family as the zapier/root pins. `express-rate-limit` asks for `^10.2.0` |
