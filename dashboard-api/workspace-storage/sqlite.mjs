/**
 * SQLite WorkspaceStorage adapter (local default). Uses the built-in
 * `node:sqlite` driver; this file is the ONLY place that loads it or contains
 * SQLite SQL. Schema changes are versioned migrations below, recorded in
 * `workspace_schema_migrations`.
 *
 * Atomicity: every change set runs in one `BEGIN IMMEDIATE` transaction that
 * writes the data, the new cursor and the idempotency record together; a crash
 * or error before COMMIT leaves the previous data AND cursor (WAL journal,
 * synchronous=FULL). Readers use a second connection and only ever see
 * committed state. Writers are serialised per database file inside the process
 * (and by SQLite's write lock across processes).
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  WorkspaceStorageError, requireId, normalizeChangeSet, normalizeCursor, normalizeApplyOptions, normalizePagination,
  decideApply, rememberChangeSet, buildMessagePage,
} from './contract.mjs';

/** Versioned, append-only schema migrations. Never edit an applied entry; add a new version. */
export const SQLITE_MIGRATIONS = Object.freeze([
  { version: 1, name: 'initial workspace read model', sql: `
    CREATE TABLE workspace_agents (
      agent_id TEXT NOT NULL PRIMARY KEY,
      display_name TEXT, metadata TEXT NOT NULL DEFAULT '{}', created_at TEXT, updated_at TEXT
    ) STRICT;
    CREATE TABLE workspace_sync_state (
      agent_id TEXT NOT NULL PRIMARY KEY REFERENCES workspace_agents(agent_id),
      epoch TEXT, seq INTEGER, positions TEXT, applied_change_sets TEXT NOT NULL DEFAULT '[]',
      last_change_set_id TEXT, synced_at TEXT
    ) STRICT;
    CREATE TABLE workspace_projects (
      agent_id TEXT NOT NULL, project_id TEXT NOT NULL,
      name TEXT, metadata TEXT NOT NULL DEFAULT '{}', created_at TEXT, updated_at TEXT,
      PRIMARY KEY (agent_id, project_id)
    ) STRICT;
    CREATE TABLE workspace_chats (
      agent_id TEXT NOT NULL, chat_id TEXT NOT NULL, project_id TEXT,
      title TEXT, metadata TEXT NOT NULL DEFAULT '{}', created_at TEXT, updated_at TEXT, activity_ms INTEGER NOT NULL,
      PRIMARY KEY (agent_id, chat_id)
    ) STRICT;
    CREATE INDEX workspace_chats_activity ON workspace_chats (agent_id, activity_ms DESC, chat_id);
    CREATE TABLE workspace_messages (
      agent_id TEXT NOT NULL, chat_id TEXT NOT NULL, message_id TEXT NOT NULL,
      role TEXT NOT NULL, content TEXT NOT NULL, metadata TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL, created_ms INTEGER NOT NULL, updated_at TEXT,
      PRIMARY KEY (agent_id, chat_id, message_id)
    ) STRICT;
    CREATE INDEX workspace_messages_page ON workspace_messages (agent_id, chat_id, created_ms, message_id);
  ` },
]);
export const SQLITE_SCHEMA_VERSION = SQLITE_MIGRATIONS.at(-1).version;

// In-process writer lock per database file (SQLite's own lock covers other processes).
const fileLocks = new Map();
function withFileLock(file, task) {
  const previous = fileLocks.get(file) ?? Promise.resolve();
  const run = previous.then(task, task);
  const settled = run.then(() => {}, () => {});
  fileLocks.set(file, settled);
  settled.then(() => { if (fileLocks.get(file) === settled) fileLocks.delete(file); });
  return run;
}

const json = value => JSON.stringify(value);
const agentRow = row => ({ id: row.agent_id, displayName: row.display_name, metadata: JSON.parse(row.metadata), createdAt: row.created_at, updatedAt: row.updated_at });
const projectRow = row => ({ id: row.project_id, agentId: row.agent_id, name: row.name, metadata: JSON.parse(row.metadata), createdAt: row.created_at, updatedAt: row.updated_at });
const chatRow = row => ({ id: row.chat_id, agentId: row.agent_id, projectId: row.project_id, title: row.title, metadata: JSON.parse(row.metadata), createdAt: row.created_at, updatedAt: row.updated_at });
const messageRow = row => ({ id: row.message_id, agentId: row.agent_id, chatId: row.chat_id, role: row.role, content: JSON.parse(row.content),
  metadata: JSON.parse(row.metadata), createdAt: row.created_at, updatedAt: row.updated_at, createdMs: row.created_ms });
const publicMessage = ({ createdMs, ...message }) => message;
const MESSAGE_COLUMNS = 'agent_id, chat_id, message_id, role, content, metadata, created_at, created_ms, updated_at';

const SQL = {
  listAgents: 'SELECT * FROM workspace_agents ORDER BY agent_id',
  getAgent: 'SELECT * FROM workspace_agents WHERE agent_id = ?',
  listProjects: 'SELECT * FROM workspace_projects WHERE agent_id = ? ORDER BY project_id',
  listChats: 'SELECT * FROM workspace_chats WHERE agent_id = ? ORDER BY activity_ms DESC, chat_id',
  syncState: 'SELECT * FROM workspace_sync_state WHERE agent_id = ?',
  latest: `SELECT ${MESSAGE_COLUMNS} FROM workspace_messages WHERE agent_id = ? AND chat_id = ? ORDER BY created_ms DESC, message_id DESC LIMIT ?`,
  older: `SELECT ${MESSAGE_COLUMNS} FROM workspace_messages WHERE agent_id = ? AND chat_id = ? AND (created_ms, message_id) < (?, ?) ORDER BY created_ms DESC, message_id DESC LIMIT ?`,
  newer: `SELECT ${MESSAGE_COLUMNS} FROM workspace_messages WHERE agent_id = ? AND chat_id = ? AND (created_ms, message_id) > (?, ?) ORDER BY created_ms, message_id LIMIT ?`,
  olderBeyond: 'SELECT EXISTS (SELECT 1 FROM workspace_messages WHERE agent_id = ? AND chat_id = ? AND (created_ms, message_id) >= (?, ?)) AS found',
  newerBeyond: 'SELECT EXISTS (SELECT 1 FROM workspace_messages WHERE agent_id = ? AND chat_id = ? AND (created_ms, message_id) <= (?, ?)) AS found',
  ensureAgent: 'INSERT INTO workspace_agents (agent_id) VALUES (?) ON CONFLICT (agent_id) DO NOTHING',
  ensureSync: 'INSERT INTO workspace_sync_state (agent_id) VALUES (?) ON CONFLICT (agent_id) DO NOTHING',
  writeAgent: 'UPDATE workspace_agents SET display_name = ?, metadata = ?, created_at = ?, updated_at = ? WHERE agent_id = ?',
  writeSync: 'UPDATE workspace_sync_state SET epoch = ?, seq = ?, positions = ?, applied_change_sets = ?, last_change_set_id = ?, synced_at = ? WHERE agent_id = ?',
  resetMessages: 'DELETE FROM workspace_messages WHERE agent_id = ?',
  resetChats: 'DELETE FROM workspace_chats WHERE agent_id = ?',
  resetProjects: 'DELETE FROM workspace_projects WHERE agent_id = ?',
  upsertProject: `INSERT INTO workspace_projects (agent_id, project_id, name, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (agent_id, project_id) DO UPDATE SET name = excluded.name, metadata = excluded.metadata, created_at = excluded.created_at, updated_at = excluded.updated_at`,
  deleteProject: 'DELETE FROM workspace_projects WHERE agent_id = ? AND project_id = ?',
  detachChats: 'UPDATE workspace_chats SET project_id = NULL WHERE agent_id = ? AND project_id = ?',
  upsertChat: `INSERT INTO workspace_chats (agent_id, chat_id, project_id, title, metadata, created_at, updated_at, activity_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (agent_id, chat_id) DO UPDATE SET project_id = excluded.project_id, title = excluded.title, metadata = excluded.metadata,
      created_at = excluded.created_at, updated_at = excluded.updated_at, activity_ms = MAX(workspace_chats.activity_ms, excluded.activity_ms)`,
  deleteChatMessages: 'DELETE FROM workspace_messages WHERE agent_id = ? AND chat_id = ?',
  deleteChat: 'DELETE FROM workspace_chats WHERE agent_id = ? AND chat_id = ?',
  touchChat: `INSERT INTO workspace_chats (agent_id, chat_id, project_id, title, metadata, created_at, updated_at, activity_ms) VALUES (?, ?, NULL, NULL, '{}', ?, NULL, ?)
    ON CONFLICT (agent_id, chat_id) DO UPDATE SET activity_ms = MAX(workspace_chats.activity_ms, excluded.activity_ms)`,
  upsertMessage: `INSERT INTO workspace_messages (${MESSAGE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (agent_id, chat_id, message_id) DO UPDATE SET role = excluded.role, content = excluded.content, metadata = excluded.metadata,
      created_at = excluded.created_at, created_ms = excluded.created_ms, updated_at = excluded.updated_at`,
  deleteMessage: 'DELETE FROM workspace_messages WHERE agent_id = ? AND chat_id = ? AND message_id = ?',
};

/**
 * @param {{ path: string }} options  absolute database file (from config.mjs)
 * @param {{ hooks?: { beforeCommit?: Function }, now?: () => Date }} context
 */
export function createSqliteWorkspaceStorage(options, { hooks = {}, now = () => new Date() } = {}) {
  const file = options?.path;
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new WorkspaceStorageError('CONFIG_INVALID', 'storage.sqlite.path must resolve to an absolute file path');
  let state = 'new', writer = null, reader = null;
  const statements = new WeakMap();
  const stmt = (db, key) => {
    let cache = statements.get(db);
    if (!cache) statements.set(db, cache = new Map());
    let statement = cache.get(key);
    if (!statement) cache.set(key, statement = db.prepare(SQL[key]));
    return statement;
  };
  const ready = () => {
    if (state === 'closed') throw new WorkspaceStorageError('CLOSED', 'workspace storage is closed');
    if (state !== 'open') throw new WorkspaceStorageError('NOT_INITIALIZED', 'workspace storage is not initialized');
  };
  const read = key => stmt(reader, key);

  async function openDatabase() {
    let DatabaseSync;
    try { ({ DatabaseSync } = await import('node:sqlite')); }
    catch (error) { throw new WorkspaceStorageError('PROVIDER_UNAVAILABLE', `node:sqlite is not available in this Node.js runtime: ${error?.message ?? error}`, { provider: 'sqlite' }); }
    mkdirSync(path.dirname(file), { recursive: true });
    const open = () => {
      const db = new DatabaseSync(file);
      db.exec('PRAGMA busy_timeout = 10000');
      return db;
    };
    writer = open();
    writer.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL');
    migrate(writer);
    reader = open();
  }

  return {
    provider: 'sqlite',
    info: () => ({ provider: 'sqlite', path: file, schemaVersion: SQLITE_SCHEMA_VERSION }),
    async initialize() {
      if (state === 'closed') throw new WorkspaceStorageError('CLOSED', 'workspace storage is closed');
      if (state === 'open') return;
      try { await withFileLock(file, openDatabase); }
      catch (error) { reader?.close(); writer?.close(); reader = writer = null; throw error; }
      state = 'open';
    },
    async close() {
      if (state === 'closed') return;
      state = 'closed';
      await withFileLock(file, async () => { reader?.close(); writer?.close(); reader = writer = null; });
    },
    async listAgents() { ready(); return read('listAgents').all().map(agentRow); },
    async getAgent(agentId) {
      ready(); requireId(agentId, 'agentId');
      const row = read('getAgent').get(agentId); return row ? agentRow(row) : null;
    },
    async listProjects(agentId) { ready(); requireId(agentId, 'agentId'); return read('listProjects').all(agentId).map(projectRow); },
    async listChats(agentId) { ready(); requireId(agentId, 'agentId'); return read('listChats').all(agentId).map(chatRow); },
    async getMessages(agentId, chatId, pagination = {}) {
      ready(); requireId(agentId, 'agentId'); requireId(chatId, 'chatId');
      const page = normalizePagination(pagination);
      let rows, beyond = false;
      if (page.direction === 'latest') rows = read('latest').all(agentId, chatId, page.limit + 1);
      else {
        const key = [page.key.createdMs, page.key.id];
        rows = read(page.direction).all(agentId, chatId, ...key, page.limit + 1);
        beyond = read(page.direction === 'older' ? 'olderBeyond' : 'newerBeyond').get(agentId, chatId, ...key).found === 1;
      }
      const result = buildMessagePage(rows.map(messageRow), page, beyond);
      return { ...result, messages: result.messages.map(publicMessage) };
    },
    async getSyncState(agentId) {
      ready(); requireId(agentId, 'agentId');
      return syncStateOf(agentId, read('syncState').get(agentId));
    },
    async applyChanges(agentId, changes, cursor, applyOptions) {
      ready();
      const changeSet = normalizeChangeSet(agentId, changes);
      const next = normalizeCursor(cursor);
      const apply = normalizeApplyOptions(applyOptions);
      return withFileLock(file, async () => {
        ready();
        const db = writer, w = key => stmt(db, key);
        db.exec('BEGIN IMMEDIATE');
        try {
          const current = storedState(w('syncState').get(agentId));
          const decision = decideApply(current, changeSet, next, apply);
          if (decision !== 'apply') { db.exec('ROLLBACK'); return { status: decision, cursor: current.cursor }; }
          w('ensureAgent').run(agentId);
          w('ensureSync').run(agentId);
          if (changeSet.reset) for (const key of ['resetMessages', 'resetChats', 'resetProjects']) w(key).run(agentId);
          for (const op of changeSet.operations) applyOperation(w, agentId, op);
          w('writeSync').run(next.epoch, next.seq, json(next.positions), json(rememberChangeSet(current.applied, changeSet)), changeSet.id, now().toISOString(), agentId);
          await hooks.beforeCommit?.({ agentId, changeSet, cursor: next });
          db.exec('COMMIT');
          return { status: 'applied', cursor: next };
        } catch (error) {
          if (db.isTransaction) db.exec('ROLLBACK');
          throw error;
        }
      });
    },
  };
}

function migrate(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('CREATE TABLE IF NOT EXISTS workspace_schema_migrations (version INTEGER NOT NULL PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT');
    const current = db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM workspace_schema_migrations').get().version;
    if (current > SQLITE_SCHEMA_VERSION)
      throw new WorkspaceStorageError('PROVIDER_UNAVAILABLE', `workspace database schema version ${current} is newer than this backend supports (${SQLITE_SCHEMA_VERSION})`,
        { provider: 'sqlite', reason: 'schema-version', found: current, supported: SQLITE_SCHEMA_VERSION });
    const record = db.prepare('INSERT INTO workspace_schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    for (const migration of SQLITE_MIGRATIONS.filter(m => m.version > current)) {
      db.exec(migration.sql);
      record.run(migration.version, migration.name, new Date().toISOString());
    }
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function storedState(row) {
  return {
    cursor: row && row.epoch !== null ? { epoch: row.epoch, seq: row.seq, positions: JSON.parse(row.positions) } : null,
    applied: row ? JSON.parse(row.applied_change_sets) : [],
  };
}
const syncStateOf = (agentId, row) => ({ agentId, cursor: storedState(row).cursor, lastChangeSetId: row?.last_change_set_id ?? null, syncedAt: row?.synced_at ?? null });

function applyOperation(w, agentId, op) {
  switch (op.type) {
    case 'agent.upsert': {
      const { agent } = op;
      w('writeAgent').run(agent.displayName, json(agent.metadata), agent.createdAt, agent.updatedAt, agentId); return;
    }
    case 'project.upsert': {
      const { project } = op;
      w('upsertProject').run(agentId, project.id, project.name, json(project.metadata), project.createdAt, project.updatedAt); return;
    }
    case 'project.delete': w('deleteProject').run(agentId, op.id); w('detachChats').run(agentId, op.id); return;
    case 'chat.upsert': {
      const { chat } = op;
      w('upsertChat').run(agentId, chat.id, chat.projectId, chat.title, json(chat.metadata), chat.createdAt, chat.updatedAt, chat.activityMs); return;
    }
    case 'chat.delete': w('deleteChatMessages').run(agentId, op.id); w('deleteChat').run(agentId, op.id); return;
    case 'message.upsert': {
      const { message } = op;
      w('touchChat').run(agentId, message.chatId, message.createdAt, message.createdMs);
      w('upsertMessage').run(agentId, message.chatId, message.id, message.role, json(message.content), json(message.metadata), message.createdAt, message.createdMs, message.updatedAt);
      return;
    }
    case 'message.delete': w('deleteMessage').run(agentId, op.chatId, op.id); return;
    default: throw new WorkspaceStorageError('INVALID_ARGUMENT', `unsupported operation type ${op.type}`);
  }
}
