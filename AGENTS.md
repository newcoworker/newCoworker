# New Coworker agent instructions

Cursor loads these automatically. Claude Code loads the same rule files
through `@` imports in `CLAUDE.md`.

- [`.cursor/rules/`](.cursor/rules/) always-on working agreements, plus globbed migration rules
- [`.cursor/skills/`](.cursor/skills/) (`e2e-bug-hunt`, `dependabot-triage`, `oneshot-patch`, `gemini-model-eval`, `follow-up-park-watch`)
- [`.cursor/hooks.json`](.cursor/hooks.json) session start copies the context pack
- [`.cursor/memory/MEMORY.md`](.cursor/memory/MEMORY.md) project memories; open the linked file when the task matches
- [`.nc-private/`](.nc-private/) the private repo (`newcoworker/newCoworker-private`,
  branch `main`): project memories, tenant dossiers (`docs/tenants/`), live
  fixtures (`tests/fixtures/*-live-*.json`), and the moved tristar, KYP
  incident, and white-glove docs. They are symlinks into the submodule; the
  session start hook checks out the pinned private commit (opt-in:
  NC_PRIVATE_PULL=1 pulls latest private main). Memory and tenant-doc changes
  go straight to private main from inside `.nc-private`, never through a
  public PR. New customer data always goes in the private repo; public tests
  use fake values (555 numbers, example.com).

The README carries the long form of the same contracts under "Start every session from the context pack", "All work and code modifications must follow this flow", and "Writing a migration". Agent-facing migration rules: [`.cursor/rules/migration-timestamps.mdc`](.cursor/rules/migration-timestamps.mdc) and [`.cursor/rules/migration-grants.mdc`](.cursor/rules/migration-grants.mdc). Claude Code imports those two from [supabase/migrations/CLAUDE.md](supabase/migrations/CLAUDE.md).
