import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineWorkspaceStorageContract } from '../workspace-storage/contract-suite.mjs';
import { createSqliteWorkspaceStorage, SQLITE_SCHEMA_VERSION } from '../workspace-storage/sqlite.mjs';
import { createWorkspaceStorage } from '../workspace-storage/index.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'ws-sqlite-'));
after(() => rm(root, { recursive: true, force: true }));
let counter = 0, lastFile;
const cursor = (seq, epoch = 'e1') => ({ epoch, seq, positions: {} });

defineWorkspaceStorageContract(test, {
  name: 'sqlite adapter',
  open: async ({ hooks }) => { lastFile = path.join(root, `db-${++counter}`, 'workspace.db'); return createSqliteWorkspaceStorage({ path: lastFile }, { hooks }); },
  reopen: async ({ hooks }) => createSqliteWorkspaceStorage({ path: lastFile }, { hooks }),
});

test('sqlite adapter: is the default provider and creates data/workspace.db with versioned migrations', async () => {
  const baseDir = path.join(root, 'home');
  const storage = await createWorkspaceStorage(undefined, { baseDir, env: {} });
  try {
    assert.equal(storage.provider, 'sqlite');
    assert.deepEqual(storage.info(), { provider: 'sqlite', path: path.join(baseDir, 'data', 'workspace.db'), schemaVersion: SQLITE_SCHEMA_VERSION });
    assert.ok(existsSync(path.join(baseDir, 'data', 'workspace.db')));
  } finally { await storage.close(); }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(baseDir, 'data', 'workspace.db'));
  try {
    assert.deepEqual(db.prepare('SELECT version, name FROM workspace_schema_migrations ORDER BY version').all().map(r => ({ ...r })), [{ version: 1, name: 'initial workspace read model' }]);
    // Re-running migrations on an existing database is a no-op.
    const again = createSqliteWorkspaceStorage({ path: path.join(baseDir, 'data', 'workspace.db') }); await again.initialize(); await again.close();
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workspace_schema_migrations').get().n, 1);
    // A database written by a newer backend is refused instead of being modified.
    db.prepare('INSERT INTO workspace_schema_migrations VALUES (?, ?, ?)').run(SQLITE_SCHEMA_VERSION + 1, 'future', new Date().toISOString());
  } finally { db.close(); }
  await assert.rejects(createWorkspaceStorage({ provider: 'sqlite' }, { baseDir, env: {} }), error => error.code === 'PROVIDER_UNAVAILABLE' && error.details.reason === 'schema-version');
});

test('sqlite adapter: two backend instances on one file never skip a sync range', async () => {
  const file = path.join(root, 'shared', 'workspace.db');
  const slow = { beforeCommit: () => new Promise(resolve => setTimeout(resolve, 10)) };
  const [one, two] = [createSqliteWorkspaceStorage({ path: file }, { hooks: slow }), createSqliteWorkspaceStorage({ path: file }, { hooks: slow })];
  await one.initialize(); await two.initialize();
  try {
    const results = await Promise.allSettled([one, two].map((s, i) => s.applyChanges('a1', { id: `w${i}`, operations: [] }, cursor(1), { expectedCursor: null })));
    assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(results.find(r => r.status === 'rejected').reason.code, 'CURSOR_CONFLICT');
  } finally { await one.close(); await two.close(); }
});

test('sqlite adapter: a process killed mid-transaction keeps the previous data and cursor', async () => {
  const file = path.join(root, 'crash', 'workspace.db');
  const child = fileURLToPath(new URL('./support/storage-crash-child.mjs', import.meta.url));
  const proc = spawn(process.execPath, [child, 'sqlite', file], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  await new Promise((resolve, reject) => {
    proc.stdout.on('data', chunk => { out += chunk; if (out.includes('IN-TRANSACTION')) { proc.kill('SIGKILL'); resolve(); } });
    proc.on('exit', code => reject(new Error(`child exited early (${code}): ${out}`)));
  });
  await new Promise(resolve => proc.once('exit', resolve));
  const storage = createSqliteWorkspaceStorage({ path: file });
  await storage.initialize();
  try {
    assert.deepEqual((await storage.getSyncState('a1')).cursor, cursor(1));
    assert.deepEqual((await storage.getMessages('a1', 'c1')).messages.map(m => m.id), ['m1']);
    assert.equal((await storage.applyChanges('a1', { id: 'second', operations: [] }, cursor(2))).status, 'applied', 'the lost change set is retried, not skipped');
  } finally { await storage.close(); }
});
