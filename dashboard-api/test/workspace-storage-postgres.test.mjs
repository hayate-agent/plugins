// Runs the shared WorkspaceStorage contract against a REAL, isolated
// PostgreSQL server (see support/postgres-server.mjs). Every test gets its own
// fresh schema; the server itself is throw-away.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { defineWorkspaceStorageContract } from '../workspace-storage/contract-suite.mjs';
import { createPostgresWorkspaceStorage, POSTGRES_SCHEMA_VERSION } from '../workspace-storage/postgres.mjs';
import { createWorkspaceStorage, createProviderRegistry } from '../workspace-storage/index.mjs';
import { startPostgres, dropTestSchemas } from './support/postgres-server.mjs';

const server = await startPostgres();
const skip = server.skip ?? false;
const ENV = 'WORKSPACE_STORAGE_TEST_DB_URL';
const env = () => ({ [ENV]: server.url });
const newSchema = () => `ws_test_${randomBytes(6).toString('hex')}`;
const options = (schema, pool = { min: 0, max: 4 }) => ({ connectionStringEnv: ENV, pool, schema });
const cursor = (seq, epoch = 'e1') => ({ epoch, seq, positions: {} });
if (!skip) after(async () => { try { await dropTestSchemas(server.url); } finally { await server.stop(); } });
if (skip) test('postgres adapter: isolated PostgreSQL', { skip }, () => {});

const pgTest = (name, fn) => test(name, { skip }, fn);
let lastSchema;
if (!skip) {
  before(() => console.log(`# postgres adapter tests use an isolated ${server.kind} server`));
  defineWorkspaceStorageContract(pgTest, {
    name: 'postgres adapter',
    open: async ({ hooks }) => { lastSchema = newSchema(); return createPostgresWorkspaceStorage(options(lastSchema), { env: env(), hooks }); },
    reopen: async ({ hooks }) => createPostgresWorkspaceStorage(options(lastSchema), { env: env(), hooks }),
  });
}

pgTest('postgres adapter: configured via env URL and pool, with versioned migrations', async () => {
  const schema = newSchema();
  const storage = await createWorkspaceStorage({ provider: 'postgres', postgres: { connectionStringEnv: ENV, pool: { min: 1, max: 3 }, schema } }, { env: env() });
  try {
    assert.equal(storage.provider, 'postgres');
    const info = storage.info();
    assert.deepEqual(info, { provider: 'postgres', connectionStringEnv: ENV, schema, pool: { min: 1, max: 3 }, schemaVersion: POSTGRES_SCHEMA_VERSION });
    assert.ok(!JSON.stringify(info).includes(server.url), 'the connection URL is never exposed');
  } finally { await storage.close(); }
  const pg = (await import('pg')).default;
  const client = new pg.Client({ connectionString: server.url });
  await client.connect();
  try {
    const { rows } = await client.query(`SELECT version, name FROM "${schema}".workspace_schema_migrations ORDER BY version`);
    assert.deepEqual(rows, [{ version: 1, name: 'initial workspace read model' }]);
    // Concurrent startups of several backends migrate exactly once.
    const many = Array.from({ length: 4 }, () => createPostgresWorkspaceStorage(options(schema), { env: env() }));
    await Promise.all(many.map(s => s.initialize())); await Promise.all(many.map(s => s.close()));
    assert.equal((await client.query(`SELECT COUNT(*)::int AS n FROM "${schema}".workspace_schema_migrations`)).rows[0].n, 1);
    // A schema written by a newer backend is refused, not modified.
    await client.query(`INSERT INTO "${schema}".workspace_schema_migrations VALUES ($1, 'future', 'now')`, [POSTGRES_SCHEMA_VERSION + 1]);
    await assert.rejects(createWorkspaceStorage({ provider: 'postgres', postgres: { connectionStringEnv: ENV, schema } }, { env: env() }),
      error => error.code === 'PROVIDER_UNAVAILABLE' && error.details.reason === 'schema-version');
  } finally { await client.end(); }
});

pgTest('postgres adapter: unreachable database fails startup, never falls back to SQLite or memory', async () => {
  let fallback = false;
  const registry = createProviderRegistry({ sqlite: async () => { fallback = true; }, memory: async () => { fallback = true; } });
  const dead = { [ENV]: 'postgresql://workspace:x@127.0.0.1:1/none' };
  await assert.rejects(
    createWorkspaceStorage({ provider: 'postgres', postgres: { connectionStringEnv: ENV, schema: newSchema() } }, { registry, env: dead, context: {} }),
    error => error.code === 'PROVIDER_UNAVAILABLE' && error.details.provider === 'postgres' && !error.message.includes('x@127'));
  assert.equal(fallback, false);
  // Missing environment variable is a configuration error at startup.
  await assert.rejects(createWorkspaceStorage({ provider: 'postgres' }, { env: {} }), { code: 'CONFIG_INVALID' });
});

pgTest('postgres adapter: two backend instances never skip a sync range', async () => {
  const schema = newSchema();
  const slow = { beforeCommit: () => new Promise(resolve => setTimeout(resolve, 20)) };
  const [one, two] = [createPostgresWorkspaceStorage(options(schema), { env: env(), hooks: slow }), createPostgresWorkspaceStorage(options(schema), { env: env(), hooks: slow })];
  await one.initialize(); await two.initialize();
  try {
    const results = await Promise.allSettled([one, two].map((s, i) => s.applyChanges('a1', { id: `w${i}`, operations: [] }, cursor(1), { expectedCursor: null })));
    assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(results.find(r => r.status === 'rejected').reason.code, 'CURSOR_CONFLICT');
    // Different agents are not blocked by each other.
    await Promise.all([one.applyChanges('b1', { id: 'x', operations: [] }, cursor(1)), two.applyChanges('b2', { id: 'x', operations: [] }, cursor(1))]);
  } finally { await one.close(); await two.close(); }
});

pgTest('postgres adapter: a backend killed mid-transaction keeps the previous data and cursor', async () => {
  const schema = newSchema();
  const child = fileURLToPath(new URL('./support/storage-crash-child.mjs', import.meta.url));
  const proc = spawn(process.execPath, [child, 'postgres', schema], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, WORKSPACE_STORAGE_CHILD_URL: server.url } });
  let out = '';
  await new Promise((resolve, reject) => {
    proc.stdout.on('data', chunk => { out += chunk; if (out.includes('IN-TRANSACTION')) { proc.kill('SIGKILL'); resolve(); } });
    proc.on('exit', code => reject(new Error(`child exited early (${code}): ${out}`)));
  });
  await new Promise(resolve => proc.once('exit', resolve));
  const storage = createPostgresWorkspaceStorage(options(schema), { env: env() });
  await storage.initialize();
  try {
    assert.deepEqual((await storage.getSyncState('a1')).cursor, cursor(1));
    assert.deepEqual((await storage.getMessages('a1', 'c1')).messages.map(m => m.id), ['m1']);
    // The killed session's advisory lock is released with its connection.
    assert.equal((await storage.applyChanges('a1', { id: 'second', operations: [] }, cursor(2))).status, 'applied');
  } finally { await storage.close(); }
});
