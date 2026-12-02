---
name: audit-allowlist-mechanism
description: The Security Audit CI runs npm audit through an expiring per-tree allowlist; unpatchable advisories go in .github/audit-allowlist.json
metadata: 
  node_type: memory
  type: project
  originSessionId: b59ec4b9-01b8-4bc1-8f5c-2729fd0f5600
  modified: 2026-12-02T01:10:00.000Z
---

Since 2026-08-07 the audit workflow runs
`scripts/audit-with-allowlist.mjs` instead of raw `npm audit` (which has no
exception mechanism). Any high+ advisory fails UNLESS listed in
`.github/audit-allowlist.json` with a per-tree `dir`, a `reason`, and an
`expires` date. Past expiry the advisory fails again; an entry whose
advisory no longer appears in that tree's audit ALSO fails (stale-entry
ratchet), so exceptions cannot linger.

**Why it was added:** image-size shipped two high DoS advisories with no
patched release (affected <=2.0.2, via pptxgenjs), which blocked every PR.
The parsers were unreachable here (text-only pptx decks). Dependabot alerts
54/55 were dismissed as not_used on 2026-08-07.

**Cleared 2026-09-25:** 2.0.3 (and 2.0.4 the same day) patched both
GHSA-5p2g-fcmc-qvqq and GHSA-w3rx-r6r6-pgpr. Alert 67 reopened the JXL/HEIF
advisory once GitHub recorded a patched version. The root override is
`image-size: ^2.0.4` because pptxgenjs 4.0.1 depends on `^1.2.1` and a
direct dependency cannot move that copy. Both allowlist rows were deleted
in the same change. Do not re-add them.

**Registry 503 is not a clean tree.** `npm audit --json` still prints JSON
when the advisory endpoint is in maintenance (`statusCode: 503`, no
`vulnerabilities` object). Scoring that as zero advisories trips the stale
ratchet on whatever rows are allowlisted and fails `audit (.)` / Security
Audit as if the lockfile changed. The wrapper must retry across most of the
10-minute CI job, then exit 2 when the JSON is not an audit report. Observed
on PR #1876 (2026-09-19) while npmjs.org was in maintenance; PR #1875 was
green earlier the same day on the same lockfile.

**How to apply:** When the Security Audit check fails, first try
`npm audit fix`; only an advisory with no patched release goes in the
allowlist, scoped to its tree, with a short expiry. When a patched release
ships, bump the override and delete the allowlist rows in the same PR (the
stale-entry ratchet fails the run if a row outlives its advisory). Do not
delete allowlist entries because a 503 run reported them stale.

**Added 2026-10-03 (zapier only):** `GHSA-vfj7-8cjw-p6xm` (`braces`,
latest 3.0.3, range `<=3.0.3`) and `GHSA-ch52-4w7c-c8xp`
(`http-cache-semantics`, then latest 4.2.0, range `<=4.2.0`). Both were
devDependencies of `zapier-platform-cli`. npm's offered fix for braces is
a major downgrade of the CLI to 17.9.1, not a patch. No other package tree
reported them.

**Cleared 2026-10-06:** `http-cache-semantics` 4.3.0 patched
`GHSA-ch52-4w7c-c8xp` (max-stale can disclose a cross-user cached response).
`npm update http-cache-semantics` moved the zapier lockfile from 4.2.0 to
4.3.0, and the allowlist row was deleted in the same change. Do not re-add
it.

`braces` still has no release newer than 3.0.3. The allowlist row was
removed on 2026-10-06 by a direct `file:overrides/micromatch-picomatch`
dependency (not an `overrides` pin: a `file:` override relinks from the
wrong directory). That drop-in matches through picomatch and expands
through `brace-expansion`. `install-links=true` packs it into each tree.
Do not re-add the allowlist row, and do not pin a `braces` version: the
whole 3.0.3 line is the advisory.

**Cleared 2026-10-06:** `proxy-addr` 2.0.8 is the first release outside
`GHSA-jqcg-44mw-7w3h` (IP spoofing via an IPv4-mapped IPv6 trust subnet,
affected `>=1.1.0 <2.0.8`). `vps/data-api` and `vps/aiflow-render` had 2.0.7
through express `^2.0.7`. `npm update proxy-addr` reaches 2.0.8 with no
override. Do not allowlist it.

**Cleared 2026-10-06:** `sharp` 0.35.5 is the first release outside
`GHSA-wq5f-xc86-pv6w` (librsvg, CVE-2026-96889, affected `<0.35.5`). The
root tree was already on 0.35.5. `cloudflare/email-worker` was still on
0.35.4 because `miniflare` pins that version exactly and the override floor
was `^0.35.3`. The floor is now `^0.35.5`. Do not allowlist it.

**Cleared 2026-10-06:** Dependabot alert #76, `sprintf-js` `<=1.1.3`
(GHSA-hp3w-g68c-fv3c). There is no patched release (latest is 1.1.3).
The only root path was `mammoth@1.13.0` (`argparse: ~1.0.3`) to
`argparse@1.0.10` to `sprintf-js@1.0.3`. The root override
`argparse: ^2.0.1` removes it: argparse 2 dropped `sprintf-js`, and
`js-yaml` was already on 2.0.1. Do not raise the override to argparse
3 (it dropped the camelCase CLI aliases `bin/mammoth` still calls),
and do not pin `sprintf-js` itself. Do not allowlist it.

**Cleared 2026-10-23:** `body-parser` 2.4.0 is the first 2.x release outside
`GHSA-27r3-jxmh-p828` (DoS via trailing bytes after a compressed body,
affected `>=2.0.0 <2.4.0`). `vps/data-api` (express `body-parser` ^2.2.1) and
`vps/aiflow-render` (^2.3.0) were on 2.3.0. `npm update body-parser` reaches
2.4.0 with no override, and it pulls `qs` 6.16.1 and `iconv-lite` 0.7.3 with
it. Do not allowlist it. `vps/aiflow-render` still reports a pre-existing
moderate `ip-address` advisory. High and above is what fails the audit job.

**Cleared 2026-10-24:** `undici` 6.29.1 is the first 6.x release outside
`GHSA-xjj6-f33q-929c` (DoS from an unhandled error on excessive
content-encodings, affected `>=6.23.0 <6.29.1`) and
`GHSA-4qv8-2p9j-2685` (EventSource parser memory, `>=6.5.0 <6.29.1`).
The zapier tree was on 6.29.0 through the `^6.28.1` override. The floor
is now `^6.29.1`. Root is already on 8.12.2 and `cloudflare/email-worker`
is already on 7.30.1. Keep the caret on 6.x. Do not allowlist it.

**Cleared 2026-12-02:** four high+ advisories published 2026-12-01 failed
`audit (zapier)` and `audit (cloudflare/email-worker)` (run 46777729105).
Root `audit (.)` omits dev and stayed clean. The other audited trees did
not report them.

- `cross-spawn` GHSA-ghv9-86vm-4v8m (critical, `>=7.0.0 <7.1.0`). Parents
  already allow 7.1 (`execa` `^7.0.6` / `^7.0.3` in zapier, `eslint`
  `^7.0.6` at the root). `npm update cross-spawn` reaches 7.1.2. No
  override. Do not allowlist it.
- `minimatch` GHSA-cf2h-pxjq-68xw (high, `>=11.0.0 <=11.0.6`, fixed in
  11.0.7). 11.0.8 also clears two medium advisories that still include
  11.0.7 (GHSA-c859-jr93-m5j4, GHSA-hqmv-qgp3-jx75). The root and zapier
  floors are `^11.0.8` (was `^11.0.1` / `>=11.0.1`, resolved 11.0.4).
  Caret stays on 11.x. Do not allowlist it.
- `ws` GHSA-37g9-w4hg-h9qr (high, `>=8.0.0 <8.23.0`). `miniflare` pins
  `8.21.0` exactly in `cloudflare/email-worker`, so the override is
  `^8.23.0`. Root `happy-dom` already asks for `^8.21.0`, so `npm update
  ws` is enough there. `vps/voice-bridge` was already on `^8.23.0`. Do
  not allowlist it.
- `tar` GHSA-25mm-r35j-6hgm (high, `>=7.5.22 <8.0.0`). The only forward
  fix is tar 8, which removes Node.js streams. `pacote` pipes `tar.x()`
  and `tar.c()`, and `node-gyp` pipelines into `tar.extract()`, both in
  the zapier CLI dev tree. The override is the exact pin `7.5.21`, the
  last 7.x outside that range and still the GHSA-r292 floor. Do not
  widen it back to `>=7.5.21` (that floated to 7.5.22). Do not allowlist
  GHSA-25mm while 7.5.21 is installed: the advisory is gone from the
  audit. Do not add an unpatched-release-watch row for tar 8. `npm view
  tar version` is already 8.x, so the Monday watch would open an issue
  asking for the bump this pin refuses. Later GitHub advisories that
  cover all of `>=7.5.5 <8` (GHSA-4pf9-5fpx-xmr6, GHSA-3wwj-8j6r-q339)
  were not in the npm audit database on 2026-12-02. Allowlist those only
  once npm audit reports them. The stale-entry ratchet fails an entry
  npm does not report.
