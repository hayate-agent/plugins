import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseStorageConfig, createWorkspaceStorage, createProviderRegistry, WorkspaceStorageError, STORAGE_METHODS } from '../workspace-storage/index.mjs';
import { createMemoryWorkspaceStorage } from '../workspace-storage/memory.mjs';

test('missing storage section selects the local SQLite default relative to the backend home', () => {
  assert.deepEqual(parseStorageConfig(undefined, { baseDir: '/srv/hayate' }), { provider: 'sqlite', sqlite: { path: '/srv/hayate/data/workspace.db' } });
  assert.deepEqual(parseStorageConfig({ provider: 'sqlite', sqlite: { path: './data/x.db' } }, { baseDir: '/h' }).sqlite.path, '/h/data/x.db');
  assert.deepEqual(parseStorageConfig({ provider: 'memory' }), { provider: 'memory', memory: {} });
});

test('PostgreSQL configuration carries the env NAME and pool, never the secret', () => {
  const env = { HAYATE_DATABASE_URL: 'postgres://user:secret@db/hayate' };
  const config = parseStorageConfig({ provider: 'postgres', postgres: { connectionStringEnv: 'HAYATE_DATABASE_URL', pool: { min: 2, max: 10 } } }, { env });
  assert.deepEqual(config, { provider: 'postgres', postgres: { connectionStringEnv: 'HAYATE_DATABASE_URL', pool: { min: 2, max: 10 }, schema: 'public' } });
  assert.equal(JSON.stringify(config).includes('secret'), false);
  assert.throws(() => parseStorageConfig({ provider: 'postgres' }, { env: {} }), { code: 'CONFIG_INVALID', details: { env: 'HAYATE_DATABASE_URL', field: 'storage.postgres.connectionStringEnv' } });
  assert.throws(() => parseStorageConfig({ provider: 'postgres', postgres: { connectionString: 'postgres://x' } }, { env }), { code: 'CONFIG_INVALID' });
  for (const pool of [{ min: 5, max: 2 }, { min: -1 }, { max: 0 }, { max: 1.5 }])
    assert.throws(() => parseStorageConfig({ provider: 'postgres', postgres: { pool } }, { env }), { code: 'CONFIG_INVALID' }, JSON.stringify(pool));
  assert.throws(() => parseStorageConfig({ provider: 'postgres', postgres: { connectionStringEnv: 'bad-name' } }, { env }), { code: 'CONFIG_INVALID' });
});

test('invalid configuration is rejected', () => {
  for (const section of [null, [], 'sqlite', { provider: 'SQLite' }, { provider: 'sqlite', sqlite: [] }, { provider: 'sqlite', sqlite: { path: '' } }])
    assert.throws(() => parseStorageConfig(section), { code: 'CONFIG_INVALID' }, JSON.stringify(section));
});

test('factory creates and initializes the configured provider', async () => {
  const storage = await createWorkspaceStorage({ provider: 'memory' });
  assert.equal(storage.provider, 'memory');
  assert.deepEqual(await storage.listAgents(), []);
  await storage.close();
});

test('unknown providers fail with a typed error instead of falling back', async () => {
  await assert.rejects(createWorkspaceStorage({ provider: 'mariadb' }), err => err instanceof WorkspaceStorageError && err.code === 'PROVIDER_UNKNOWN' && err.details.available.includes('sqlite'));
});

test('an unavailable configured provider never falls back to SQLite or memory', async () => {
  let fallbackCreated = false, closed = false;
  const registry = createProviderRegistry({
    sqlite: async () => { fallbackCreated = true; return createMemoryWorkspaceStorage(); },
    memory: async () => { fallbackCreated = true; return createMemoryWorkspaceStorage(); },
    postgres: async () => ({ ...createMemoryWorkspaceStorage(), initialize: async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); }, close: async () => { closed = true; } }),
  });
  await assert.rejects(createWorkspaceStorage({ provider: 'postgres' }, { registry, env: { HAYATE_DATABASE_URL: 'postgres://db' } }),
    { code: 'PROVIDER_UNAVAILABLE', details: { provider: 'postgres', cause: 'ECONNREFUSED' } });
  assert.equal(fallbackCreated, false); assert.equal(closed, true);
});

test('additional providers plug in through the registry without workspace changes', async () => {
  const registry = createProviderRegistry();
  registry.register('mariadb', async options => { assert.deepEqual(options, { host: 'db' }); return createMemoryWorkspaceStorage(); });
  const storage = await createWorkspaceStorage({ provider: 'mariadb', mariadb: { host: 'db' } }, { registry });
  await storage.close();
  registry.register('broken', async () => ({ initialize() {} }));
  await assert.rejects(createWorkspaceStorage({ provider: 'broken' }, { registry }), { code: 'PROVIDER_UNAVAILABLE', details: { provider: 'broken', missing: STORAGE_METHODS.filter(m => m !== 'initialize') } });
});

test('database drivers and SQL stay inside adapters', async () => {
  // Every dashboard-api source file except the two SQL adapters is database-neutral.
  const root = fileURLToPath(new URL('../', import.meta.url));
  const adapters = new Set(['workspace-storage/sqlite.mjs', 'workspace-storage/postgres.mjs']);
  const files = (await readdir(root, { recursive: true }))
    .filter(file => /\.m?js$/.test(file) && !/(?:^|\/)(?:node_modules|test)\//.test(file) && !adapters.has(file));
  assert.ok(files.includes('workspace-storage/contract.mjs') && files.includes('workspace-http.mjs') && files.length > 10);
  for (const file of files) {
    const source = await readFile(path.join(root, file), 'utf8');
    assert.doesNotMatch(source, /from ['"](?:node:sqlite|pg|better-sqlite3|mysql2?)['"]|import\(['"](?:node:sqlite|pg)['"]\)/, `${file} imports a driver`);
    assert.doesNotMatch(source, /\b(?:SELECT|INSERT INTO|CREATE TABLE|UPDATE \w+ SET)\b/, `${file} contains SQL`);
  }
  const workspace = await readFile(fileURLToPath(new URL('../workspace-http.mjs', import.meta.url)), 'utf8');
  assert.doesNotMatch(workspace, /node:sqlite|workspace-storage\/(?:sqlite|postgres)/);
});
