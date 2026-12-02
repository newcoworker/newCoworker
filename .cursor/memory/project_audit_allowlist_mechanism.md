---
name: audit-allowlist-mechanism
description: The Security Audit CI runs npm audit through an expiring per-tree allowlist; unpatchable advisories go in .github/audit-allowlist.json
metadata: 
  node_type: memory
  type: project
  originSessionId: b59ec4b9-01b8-4bc1-8f5c-2729fd0f5600
  modified: 2026-12-02T07:30:00.000Z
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
- `tar` GHSA-25mm-r35j-6hgm (high, `>=7.5.22 <8.0.0`) was cleared that
  morning by the exact pin `7.5.21`. That pin does not survive the later
  note the same day: npm audit then reported 13 high advisories that all
  include 7.5.21. Do not restore `7.5.21`.

**Cleared 2026-12-02 (tar 8.0.2):** `audit (zapier)` failed on 13 high
advisories against tar 7.5.21. They were published 2026-12-02 00:54 to
01:45 UTC, before #2374's commit at 06:24 UTC, and were not in the npm
audit database when that PR's audit ran. A direct `tar` install confirms
the floor: 7.5.21, 7.5.24, 8.0.0, and 8.0.1 still fail high+. 8.0.2,
8.0.3, 8.0.4, and 8.0.5 are clean. 8.0.2 is the lowest clean release.
Eleven of the thirteen are fixed in 8.0.0 (GHSA-mhqm-9wj8-w7r4,
GHSA-jmj2-9c5q-vw73, GHSA-hqgx-p3r3-2cfg, GHSA-gvrf-jx37-rjv5,
GHSA-4pf9-5fpx-xmr6, GHSA-3wwj-8j6r-q339, GHSA-wpwg-r92p-fjjh,
GHSA-rgjp-p5j7-w36x, GHSA-qv2w-fc3h-pm27, GHSA-mpg7-vg3p-wc3m,
GHSA-ffhw-4r4q-5cwv). GHSA-ph3c-p786-j4rp is fixed in 7.5.24, which
does not clear the rest. GHSA-25mm-r35j-6hgm (`>=7.5.22 <8.0.0`) is
also gone at 8.0.0. GHSA-7c32-79xj-j3jp (path-reservation memory) is
fixed in 8.0.2. No other lockfile resolves
tar. The zapier override is the exact pin `8.0.2`. Do not allowlist
them. Do not add an unpatched-release-watch row: `npm view tar version`
is already 8.0.5, and a row asking for that bump is not what the audit
requires. tar 8 removes Node.js streams (`tar.x()` returns a promise).
`pacote` 21 pipes `tar.x()`, and `node-gyp` 12 pipelines into
`tar.extract()`. Those calls are yeoman generator install (`fly-import`)
and node-gyp header download, not `zapier validate` or the integration
tests. Do not drop back to 7.5.21.
