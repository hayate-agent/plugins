# ledger-sqlite

SQLite storage connector for the Hayate Core execution ledger (`node:sqlite`, no dependency).

```yaml
# hayate-agent.yaml
storage:
  engine: /path/to/plugins/ledger-sqlite/index.mjs   # relative to home or file: URL
```

- One WAL transaction per commit (`synchronous=FULL`, `fullfsync`) writing only changed rows,
  instead of one fsynced file per changed row plus an index.
- Every row carries its SHA-256; the header commits a per-collection manifest (row count and
  digest of the row hash list). Altered, missing or truncated data refuses to load.
- Core owns migration and crash safety (pointer + intent). Switching back to
  `partitioned-json` (or removing the setting) migrates at the first commit after restart.

Measured on a copy of a live ledger (2026-12-11): partitioned-json 55 ms and 8 fsyncs per tool
call; SQLite connector ~24 ms and no per-file fsyncs.
