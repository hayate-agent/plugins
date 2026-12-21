# WorkspaceStorage

Persistent read model of the WebUI workspace (agent assignments, projects,
chats, bounded message pages, sync positions). The dashboard backend talks only
to the domain contract in `index.mjs`; it never knows which database is used.

| File | Role | Database-specific? |
|---|---|---|
| `contract.mjs` | Types, validation, limits, ordering, page tokens, cursor/idempotency decision | no |
| `config.mjs` | Parses the `storage:` backend configuration | no |
| `factory.mjs` | Provider registry, lazy adapter loading, no fallback | no |
| `sync.mjs` | Shared synchronisation core (pull/push, gaps, reset, retries) | no |
| `memory.mjs` | In-memory adapter (tests, development) | – |
| `contract-suite.mjs` | Functional tests every adapter must pass unchanged | no |
| `sqlite.mjs`, `postgres.mjs` | Adapters: SQL, migrations, transactions, pooling, driver | yes, only here |

## Contract

```text
initialize() / close()
listAgents() / getAgent(agentId)
listProjects(agentId) / listChats(agentId)
getMessages(agentId, chatId, { limit?, before?, after? }) -> MessagePage
getSyncState(agentId) -> { agentId, cursor, lastChangeSetId, syncedAt }
applyChanges(agentId, { id, reset?, operations[] }, cursor, { expectedCursor? })
  -> { status: 'applied' | 'duplicate' | 'stale', cursor }
```

- Operations: `agent.upsert`, `project.upsert|delete`, `chat.upsert|delete`,
  `message.upsert|delete`. Unknown types are rejected, never ignored.
- **Atomicity:** all operations, the new cursor and the change-set id are one
  transaction. A crash before commit leaves the previous data *and* cursor.
- **Idempotency:** a change-set id seen in the last ≥256 change sets of the
  agent returns `duplicate` without effect. Upserts converge by id. A reset
  starts a new generation: it forgets earlier ids together with their data.
- **Cursor:** `{ epoch, seq, positions }`. Same epoch must advance `seq`
  (otherwise `stale`); a new epoch needs `reset: true` (otherwise
  `CURSOR_CONFLICT`). `expectedCursor` is compare-and-set (`null` = nothing
  synced yet). `positions` is opaque sync-owned JSON.
- **Pages:** keyset pagination by `(createdAt, id)`, default 50, max 200.
  Without cursor: newest page; `before`/`after` walk without gaps or overlap.
- Timestamps are canonical ISO-8601 UTC; metadata/content are JSON.

## Configuration

```yaml
storage:                      # absent = sqlite with data/workspace.db
  provider: sqlite            # sqlite | postgres | memory | registered provider
  sqlite:
    path: ./data/workspace.db # relative to the backend home
```

```yaml
storage:
  provider: postgres
  postgres:
    connectionStringEnv: HAYATE_DATABASE_URL   # name only; the URL stays in the environment
    pool: { min: 2, max: 10 }
```

An unknown, missing or unreachable provider fails startup with
`PROVIDER_UNKNOWN` / `PROVIDER_UNAVAILABLE`. There is no silent fallback to
SQLite or memory. Further providers are added with `registry.register(name,
factory)` and must pass `contract-suite.mjs`.

## Adapter obligations

Call `normalizeChangeSet`, `normalizeCursor`, `normalizeApplyOptions` before
the transaction; inside it read the sync state under lock, call `decideApply`,
write, store cursor + `rememberChangeSet`, call `hooks.beforeCommit` and
commit. Use `normalizePagination` / `buildMessagePage` for pages and keep the
`compareMessages` order (binary id collation). Own versioned migrations.

## Built-in SQL adapters

| Adapter | Driver | Migrations | Concurrency / atomicity |
| --- | --- | --- | --- |
| `sqlite.mjs` (default) | built-in `node:sqlite` | `SQLITE_MIGRATIONS` → `workspace_schema_migrations` | WAL + `synchronous=FULL`, one `BEGIN IMMEDIATE` per change set, in-process writer queue per file, separate read connection |
| `postgres.mjs` | `pg` (only runtime dependency of dashboard-api) | `POSTGRES_MIGRATIONS` in the configured `schema` (default `public`) under an advisory lock | `pg.Pool` with `pool.min/max`, one transaction per change set, per-agent `pg_advisory_xact_lock` (also across backends) |

Migrations are append-only: never edit an applied version, add a new one. A
database whose recorded version is newer than the backend supports is refused
(`PROVIDER_UNAVAILABLE`, `details.reason = 'schema-version'`), never modified.
IDs use binary collation (`COLLATE "C"` in PostgreSQL) so order matches
`compareMessages`. The PostgreSQL URL is read from the named environment
variable at `initialize()` and never stored, returned by `info()` or logged.

## Tests

`npm test` runs `contract-suite.mjs` against memory, SQLite (temp files) and a
real, isolated PostgreSQL (`test/support/postgres-server.mjs`): either
`WORKSPACE_STORAGE_TEST_POSTGRES_URL` (each test uses a fresh `ws_test_*`
schema, dropped afterwards), else a private `initdb` cluster on a temp unix
socket, else a throw-away `postgres:17-alpine` container. Without any of them
the PostgreSQL tests are skipped; `WORKSPACE_STORAGE_REQUIRE_POSTGRES=1` (set
in CI, which installs `postgresql` into the check image) turns that into a
failure. Adapter-specific tests cover migrations, concurrent backends,
SIGKILL during an open transaction (restart keeps the previous data and
cursor) and unreachable PostgreSQL without fallback.
