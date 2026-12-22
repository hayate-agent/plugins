# Session-query integration ownership

`src/session-query-plugin.ts` is a dependency-injected bundled PluginModule, like
`memory-plugin.ts` and `context-plugin.ts`; it is not a standalone default export.
Core supplies a trusted read-only SessionHistorySource whose `catalog()` lists, without any window, every session JSONL, archive, stored tool-result artifact and provider session the caller may read. The plugin indexes them completely (all branches, thinking, custom/compaction entries, full texts) into a persistent incremental SQLite/FTS5 index at `<home>/session-index/compact-v4.sqlite` (numeric session references, contentless FTS, per-conversation deduplication, source-backed text; older generations are not overwritten); calls are queued (never `busy`), the first build reports `index_building` until done, and `coverage.complete` is true only without gaps. The companion Core branch
`pi/code-workflow/mx9hl8f6-session-query-tool` calls
`await sessionQueryHost(new LocalSessionHistory(config.home, () => sessionProvider))`
in `src/cli.ts`'s normal `plugins.load` composition. `sessionQueryHost` invokes this
factory when the hash-materialized backend is available; old published pins expose
an explicit unavailable status instead of breaking clean builds.

The companion Core `test/session-query.test.ts` registers this plugin through
PluginHost and queries real JSONL fixtures via SQL, FTS and event-neighbor reads.
`test/local-tool-catalog.test.ts` verifies eager visibility with the real PI SDK,
including local/frontier model switching; empty tool lists stay empty.

The Python worker is a hash-locked source asset in this repository. Companion
Core's materializer accepts `.py`, copies it without TypeScript import rewriting,
and the build copies it beside the compiled adapter under dist/builtin-plugins.
No code in generated Core builtin-plugins is authored independently.

Qualification from the companion Core worktree:

```
node scripts/session-query-dev.mjs /path/to/this/plugins-worktree
TMPDIR=/private/tmp node --import tsx --test test/session-query.test.ts test/local-tool-catalog.test.ts test/plugin-materialization.test.ts test/no-core-sqlite.test.ts
```

Publish these plugin files before updating Core's plugins.lock.json with the actual
fetchable immutable plugin revision/hashes. No fabricated upstream pin is used.
Until that coordinated publication, this is a tested local candidate, not an
activated fleet capability. See companion Core docs/session-query.md for actual
limits, access semantics and deliberately incomplete historical coverage.
