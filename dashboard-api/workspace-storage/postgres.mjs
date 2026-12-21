/**
 * PostgreSQL WorkspaceStorage adapter (central installations). This file is
 * the ONLY place that loads the `pg` driver or contains PostgreSQL SQL.
 *
 * - Connection URL: read at initialize() from the environment variable NAMED in
 *   the configuration (`connectionStringEnv`); it is never stored or logged.
 * - Pool: `pg.Pool` with the configured min/max size.
 * - Schema: all tables live in the configured schema (default `public`);
 *   versioned migrations are recorded in `workspace_schema_migrations` and run
 *   under a transaction-scoped advisory lock, so several backends may start
 *   concurrently.
 * - Atomicity: every change set is one transaction (data + cursor +
 *   idempotency record). Writers for the same agent are serialised with a
 *   transaction-scoped advisory lock, also across backend instances.
 * - No fallback: an unreachable database fails initialize() with the driver
 *   error; the factory turns it into PROVIDER_UNAVAILABLE.
 */
import {
  WorkspaceStorageError, requireId, normalizeChangeSet, normalizeCursor, normalizeApplyOptions, normalizePagination,
  decideApply, rememberChangeSet, buildMessagePage,
} from './contract.mjs';

/** Versioned, append-only schema migrations. `{schema}` is replaced by the quoted schema identifier. */
export const POSTGRES_MIGRATIONS = Object.freeze([
  { version: 1, name: 'initial workspace read model', sql: `
    CREATE TABLE {schema}.workspace_agents (
      agent_id TEXT COLLATE "C" NOT NULL PRIMARY KEY,
      display_name TEXT, metadata TEXT NOT NULL DEFAULT '{}', created_at TEXT, updated_at TEXT
    );
    CREATE TABLE {schema}.workspace_sync_state (
      agent_id TEXT COLLATE "C" NOT NULL PRIMARY KEY REFERENCES {schema}.workspace_agents(agent_id),
      epoch TEXT, seq BIGINT, positions TEXT, applied_change_sets TEXT NOT NULL DEFAULT '[]',
      last_change_set_id TEXT, synced_at TEXT
    );
    CREATE TABLE {schema}.workspace_projects (
      agent_id TEXT COLLATE "C" NOT NULL, project_id TEXT COLLATE "C" NOT NULL,
      name TEXT, metadata TEXT NOT NULL DEFAULT '{}', created_at TEXT, updated_at TEXT,
      PRIMARY KEY (agent_id, project_id)
    );
    CREATE TABLE {schema}.workspace_chats (
      agent_id TEXT COLLATE "C" NOT NULL, chat_id TEXT COLLATE "C" NOT NULL, project_id TEXT COLLATE "C",
      title TEXT, metadata TEXT NOT NULL DEFAULT '{}', created_at TEXT, updated_at TEXT, activity_ms BIGINT NOT NULL,
      PRIMARY KEY (agent_id, chat_id)
    );
    CREATE INDEX workspace_chats_activity ON {schema}.workspace_chats (agent_id, activity_ms DESC, chat_id);
    CREATE TABLE {schema}.workspace_messages (
      agent_id TEXT COLLATE "C" NOT NULL, chat_id TEXT COLLATE "C" NOT NULL, message_id TEXT COLLATE "C" NOT NULL,
      role TEXT NOT NULL, content TEXT NOT NULL, metadata TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL, created_ms BIGINT NOT NULL, updated_at TEXT,
      PRIMARY KEY (agent_id, chat_id, message_id)
    );
    CREATE INDEX workspace_messages_page ON {schema}.workspace_messages (agent_id, chat_id, created_ms, message_id);
  ` },
]);
export const POSTGRES_SCHEMA_VERSION = POSTGRES_MIGRATIONS.at(-1).version;

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const json = value => JSON.stringify(value);
const int = value => value === null || value === undefined ? null : Number(value);
const agentRow = row => ({ id: row.agent_id, displayName: row.display_name, metadata: JSON.parse(row.metadata), createdAt: row.created_at, updatedAt: row.updated_at });
const projectRow = row => ({ id: row.project_id, agentId: row.agent_id, name: row.name, metadata: JSON.parse(row.metadata), createdAt: row.created_at, updatedAt: row.updated_at });
const chatRow = row => ({ id: row.chat_id, agentId: row.agent_id, projectId: row.project_id, title: row.title, metadata: JSON.parse(row.metadata), createdAt: row.created_at, updatedAt: row.updated_at });
const messageRow = row => ({ id: row.message_id, agentId: row.agent_id, chatId: row.chat_id, role: row.role, content: JSON.parse(row.content),
  metadata: JSON.parse(row.metadata), createdAt: row.created_at, updatedAt: row.updated_at, createdMs: int(row.created_ms) });
const publicMessage = ({ createdMs, ...message }) => message;
const MESSAGE_COLUMNS = 'agent_id, chat_id, message_id, role, content, metadata, created_at, created_ms, updated_at';

function statements(s) {
  return {
    listAgents: `SELECT * FROM ${s}.workspace_agents ORDER BY agent_id`,
    getAgent: `SELECT * FROM ${s}.workspace_agents WHERE agent_id = $1`,
    listProjects: `SELECT * FROM ${s}.workspace_projects WHERE agent_id = $1 ORDER BY project_id`,
    listChats: `SELECT * FROM ${s}.workspace_chats WHERE agent_id = $1 ORDER BY activity_ms DESC, chat_id`,
    syncState: `SELECT * FROM ${s}.workspace_sync_state WHERE agent_id = $1`,
    latest: `SELECT ${MESSAGE_COLUMNS} FROM ${s}.workspace_messages WHERE agent_id = $1 AND chat_id = $2 ORDER BY created_ms DESC, message_id DESC LIMIT $3`,
    older: `SELECT ${MESSAGE_COLUMNS} FROM ${s}.workspace_messages WHERE agent_id = $1 AND chat_id = $2 AND (created_ms, message_id) < ($3, $4) ORDER BY created_ms DESC, message_id DESC LIMIT $5`,
    newer: `SELECT ${MESSAGE_COLUMNS} FROM ${s}.workspace_messages WHERE agent_id = $1 AND chat_id = $2 AND (created_ms, message_id) > ($3, $4) ORDER BY created_ms, message_id LIMIT $5`,
    olderBeyond: `SELECT EXISTS (SELECT 1 FROM ${s}.workspace_messages WHERE agent_id = $1 AND chat_id = $2 AND (created_ms, message_id) >= ($3, $4)) AS found`,
    newerBeyond: `SELECT EXISTS (SELECT 1 FROM ${s}.workspace_messages WHERE agent_id = $1 AND chat_id = $2 AND (created_ms, message_id) <= ($3, $4)) AS found`,
    lockAgent: `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
    ensureAgent: `INSERT INTO ${s}.workspace_agents (agent_id) VALUES ($1) ON CONFLICT (agent_id) DO NOTHING`,
    ensureSync: `INSERT INTO ${s}.workspace_sync_state (agent_id) VALUES ($1) ON CONFLICT (agent_id) DO NOTHING`,
    writeAgent: `UPDATE ${s}.workspace_agents SET display_name = $1, metadata = $2, created_at = $3, updated_at = $4 WHERE agent_id = $5`,
    writeSync: `UPDATE ${s}.workspace_sync_state SET epoch = $1, seq = $2, positions = $3, applied_change_sets = $4, last_change_set_id = $5, synced_at = $6 WHERE agent_id = $7`,
    resetMessages: `DELETE FROM ${s}.workspace_messages WHERE agent_id = $1`,
    resetChats: `DELETE FROM ${s}.workspace_chats WHERE agent_id = $1`,
    resetProjects: `DELETE FROM ${s}.workspace_projects WHERE agent_id = $1`,
    upsertProject: `INSERT INTO ${s}.workspace_projects (agent_id, project_id, name, metadata, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (agent_id, project_id) DO UPDATE SET name = EXCLUDED.name, metadata = EXCLUDED.metadata, created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at`,
    deleteProject: `DELETE FROM ${s}.workspace_projects WHERE agent_id = $1 AND project_id = $2`,
    detachChats: `UPDATE ${s}.workspace_chats SET project_id = NULL WHERE agent_id = $1 AND project_id = $2`,
    upsertChat: `INSERT INTO ${s}.workspace_chats (agent_id, chat_id, project_id, title, metadata, created_at, updated_at, activity_ms) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (agent_id, chat_id) DO UPDATE SET project_id = EXCLUDED.project_id, title = EXCLUDED.title, metadata = EXCLUDED.metadata,
        created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at, activity_ms = GREATEST(${s}.workspace_chats.activity_ms, EXCLUDED.activity_ms)`,
    deleteChatMessages: `DELETE FROM ${s}.workspace_messages WHERE agent_id = $1 AND chat_id = $2`,
    deleteChat: `DELETE FROM ${s}.workspace_chats WHERE agent_id = $1 AND chat_id = $2`,
    touchChat: `INSERT INTO ${s}.workspace_chats (agent_id, chat_id, project_id, title, metadata, created_at, updated_at, activity_ms) VALUES ($1, $2, NULL, NULL, '{}', $3, NULL, $4)
      ON CONFLICT (agent_id, chat_id) DO UPDATE SET activity_ms = GREATEST(${s}.workspace_chats.activity_ms, EXCLUDED.activity_ms)`,
    upsertMessage: `INSERT INTO ${s}.workspace_messages (${MESSAGE_COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT (agent_id, chat_id, message_id) DO UPDATE SET role = EXCLUDED.role, content = EXCLUDED.content, metadata = EXCLUDED.metadata,
        created_at = EXCLUDED.created_at, created_ms = EXCLUDED.created_ms, updated_at = EXCLUDED.updated_at`,
    deleteMessage: `DELETE FROM ${s}.workspace_messages WHERE agent_id = $1 AND chat_id = $2 AND message_id = $3`,
  };
}

/**
 * @param {{ connectionStringEnv: string, pool: { min: number, max: number }, schema?: string, connectionTimeoutMs?: number }} options  (from config.mjs)
 * @param {{ env?: object, hooks?: { beforeCommit?: Function }, now?: () => Date }} context
 */
export function createPostgresWorkspaceStorage(options, { env = process.env, hooks = {}, now = () => new Date() } = {}) {
  const schemaName = options?.schema ?? 'public';
  if (!SCHEMA_NAME.test(schemaName)) throw new WorkspaceStorageError('CONFIG_INVALID', 'storage.postgres.schema must be a lowercase identifier');
  const envName = options?.connectionStringEnv;
  if (typeof envName !== 'string' || !envName) throw new WorkspaceStorageError('CONFIG_INVALID', 'storage.postgres.connectionStringEnv is required');
  const poolSize = options?.pool ?? { min: 2, max: 10 };
  const schema = `"${schemaName}"`;
  const SQL = statements(schema);
  let state = 'new', pool = null;

  const ready = () => {
    if (state === 'closed') throw new WorkspaceStorageError('CLOSED', 'workspace storage is closed');
    if (state !== 'open') throw new WorkspaceStorageError('NOT_INITIALIZED', 'workspace storage is not initialized');
  };
  const query = async (key, values) => { ready(); return (await pool.query({ name: `ws_${schemaName}_${key}`, text: SQL[key], values })).rows; };

  async function transaction(work) {
    const client = await pool.connect();
    let broken = null;
    try {
      await client.query('BEGIN');
      try {
        const result = await work((key, values) => client.query({ name: `ws_${schemaName}_${key}`, text: SQL[key], values }).then(r => r.rows));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch (rollbackError) { broken = rollbackError; }
        throw error;
      }
    } finally { client.release(broken ?? undefined); }
  }

  return {
    provider: 'postgres',
    info: () => ({ provider: 'postgres', connectionStringEnv: envName, schema: schemaName, pool: { ...poolSize }, schemaVersion: POSTGRES_SCHEMA_VERSION }),
    async initialize() {
      if (state === 'closed') throw new WorkspaceStorageError('CLOSED', 'workspace storage is closed');
      if (state === 'open') return;
      const connectionString = env[envName];
      if (!connectionString) throw new WorkspaceStorageError('CONFIG_INVALID', `environment variable ${envName} for storage.postgres is not set`, { env: envName });
      let pg;
      try { pg = (await import('pg')).default; }
      catch (error) { throw new WorkspaceStorageError('PROVIDER_UNAVAILABLE', `the PostgreSQL driver "pg" is not installed: ${error?.message ?? error}`, { provider: 'postgres' }); }
      pool = new pg.Pool({ connectionString, min: poolSize.min, max: poolSize.max,
        connectionTimeoutMillis: options.connectionTimeoutMs ?? 10_000, application_name: 'hayate-workspace-storage' });
      // An idle client losing its connection must not crash the backend; the next query reconnects.
      pool.on('error', () => {});
      try { await migrate(pool, schema, schemaName); }
      catch (error) { const closing = pool; pool = null; await closing.end().catch(() => {}); throw error; }
      state = 'open';
    },
    async close() {
      if (state === 'closed') return;
      state = 'closed';
      const closing = pool; pool = null;
      await closing?.end();
    },
    async listAgents() { return (await query('listAgents', [])).map(agentRow); },
    async getAgent(agentId) {
      ready(); requireId(agentId, 'agentId');
      const [row] = await query('getAgent', [agentId]); return row ? agentRow(row) : null;
    },
    async listProjects(agentId) { ready(); requireId(agentId, 'agentId'); return (await query('listProjects', [agentId])).map(projectRow); },
    async listChats(agentId) { ready(); requireId(agentId, 'agentId'); return (await query('listChats', [agentId])).map(chatRow); },
    async getMessages(agentId, chatId, pagination = {}) {
      ready(); requireId(agentId, 'agentId'); requireId(chatId, 'chatId');
      const page = normalizePagination(pagination);
      let rows, beyond = false;
      if (page.direction === 'latest') rows = await query('latest', [agentId, chatId, page.limit + 1]);
      else {
        const key = [page.key.createdMs, page.key.id];
        [rows, [{ found: beyond }]] = await Promise.all([
          query(page.direction, [agentId, chatId, ...key, page.limit + 1]),
          query(page.direction === 'older' ? 'olderBeyond' : 'newerBeyond', [agentId, chatId, ...key]),
        ]);
      }
      const result = buildMessagePage(rows.map(messageRow), page, beyond);
      return { ...result, messages: result.messages.map(publicMessage) };
    },
    async getSyncState(agentId) {
      ready(); requireId(agentId, 'agentId');
      const [row] = await query('syncState', [agentId]);
      return { agentId, cursor: storedState(row).cursor, lastChangeSetId: row?.last_change_set_id ?? null, syncedAt: row?.synced_at ?? null };
    },
    async applyChanges(agentId, changes, cursor, applyOptions) {
      ready();
      const changeSet = normalizeChangeSet(agentId, changes);
      const next = normalizeCursor(cursor);
      const apply = normalizeApplyOptions(applyOptions);
      return transaction(async q => {
        await q('lockAgent', [`workspace:${schemaName}:${agentId}`]);
        const [row] = await q('syncState', [agentId]);
        const current = storedState(row);
        const decision = decideApply(current, changeSet, next, apply);
        if (decision !== 'apply') return { status: decision, cursor: current.cursor };
        await q('ensureAgent', [agentId]);
        await q('ensureSync', [agentId]);
        if (changeSet.reset) for (const key of ['resetMessages', 'resetChats', 'resetProjects']) await q(key, [agentId]);
        for (const op of changeSet.operations) await applyOperation(q, agentId, op);
        await q('writeSync', [next.epoch, next.seq, json(next.positions), json(rememberChangeSet(current.applied, changeSet)), changeSet.id, now().toISOString(), agentId]);
        await hooks.beforeCommit?.({ agentId, changeSet, cursor: next });
        return { status: 'applied', cursor: next };
      });
    },
  };
}

async function migrate(pool, schema, schemaName) {
  const client = await pool.connect();
  let broken = null;
  try {
    await client.query('BEGIN');
    try {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`workspace-migrations:${schemaName}`]);
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
      await client.query(`CREATE TABLE IF NOT EXISTS ${schema}.workspace_schema_migrations (version INTEGER NOT NULL PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
      const { rows: [{ version: current }] } = await client.query(`SELECT COALESCE(MAX(version), 0)::int AS version FROM ${schema}.workspace_schema_migrations`);
      if (current > POSTGRES_SCHEMA_VERSION)
        throw new WorkspaceStorageError('PROVIDER_UNAVAILABLE', `workspace database schema version ${current} is newer than this backend supports (${POSTGRES_SCHEMA_VERSION})`,
          { provider: 'postgres', reason: 'schema-version', found: current, supported: POSTGRES_SCHEMA_VERSION });
      for (const migration of POSTGRES_MIGRATIONS.filter(m => m.version > current)) {
        await client.query(migration.sql.replaceAll('{schema}', schema));
        await client.query(`INSERT INTO ${schema}.workspace_schema_migrations (version, name, applied_at) VALUES ($1, $2, $3)`, [migration.version, migration.name, new Date().toISOString()]);
      }
      await client.query('COMMIT');
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (rollbackError) { broken = rollbackError; }
      throw error;
    }
  } finally { client.release(broken ?? undefined); }
}

function storedState(row) {
  return {
    cursor: row && row.epoch !== null ? { epoch: row.epoch, seq: int(row.seq), positions: JSON.parse(row.positions) } : null,
    applied: row ? JSON.parse(row.applied_change_sets) : [],
  };
}

async function applyOperation(q, agentId, op) {
  switch (op.type) {
    case 'agent.upsert': {
      const { agent } = op;
      return q('writeAgent', [agent.displayName, json(agent.metadata), agent.createdAt, agent.updatedAt, agentId]);
    }
    case 'project.upsert': {
      const { project } = op;
      return q('upsertProject', [agentId, project.id, project.name, json(project.metadata), project.createdAt, project.updatedAt]);
    }
    case 'project.delete': await q('deleteProject', [agentId, op.id]); return q('detachChats', [agentId, op.id]);
    case 'chat.upsert': {
      const { chat } = op;
      return q('upsertChat', [agentId, chat.id, chat.projectId, chat.title, json(chat.metadata), chat.createdAt, chat.updatedAt, chat.activityMs]);
    }
    case 'chat.delete': await q('deleteChatMessages', [agentId, op.id]); return q('deleteChat', [agentId, op.id]);
    case 'message.upsert': {
      const { message } = op;
      await q('touchChat', [agentId, message.chatId, message.createdAt, message.createdMs]);
      return q('upsertMessage', [agentId, message.chatId, message.id, message.role, json(message.content), json(message.metadata), message.createdAt, message.createdMs, message.updatedAt]);
    }
    case 'message.delete': return q('deleteMessage', [agentId, op.chatId, op.id]);
    default: throw new WorkspaceStorageError('INVALID_ARGUMENT', `unsupported operation type ${op.type}`);
  }
}
