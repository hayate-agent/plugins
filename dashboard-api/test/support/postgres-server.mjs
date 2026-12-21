// Starts a REAL, isolated, throw-away PostgreSQL server for the adapter tests.
// Order: an explicitly provided test URL (WORKSPACE_STORAGE_TEST_POSTGRES_URL,
// e.g. a dedicated CI database - every test uses its own fresh schema), else a
// private cluster via initdb/pg_ctl on a unix socket in a temp directory, else a
// disposable Docker container on a random loopback port. Never a production DB:
// the harness only ever creates and drops schemas named ws_test_*.
// WORKSPACE_STORAGE_REQUIRE_POSTGRES=1 turns "no PostgreSQL available" into a
// failure instead of a skip (set in CI).
import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';

const run = promisify(execFile);
const quiet = { maxBuffer: 16 * 1024 * 1024 };

function findPgBin() {
  const dirs = [process.env.WORKSPACE_STORAGE_TEST_PG_BIN, ...(process.env.PATH ?? '').split(path.delimiter)];
  const base = '/usr/lib/postgresql';
  if (existsSync(base)) for (const v of readdirSync(base).sort((a, b) => Number(b) - Number(a))) dirs.push(path.join(base, v, 'bin'));
  return dirs.find(dir => dir && existsSync(path.join(dir, 'initdb')) && existsSync(path.join(dir, 'pg_ctl')));
}

async function waitFor(url, pg) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000 });
    try { await client.connect(); await client.query('SELECT 1'); await client.end(); return; }
    catch (error) { await client.end().catch(() => {}); if (Date.now() > deadline) throw error; await new Promise(r => setTimeout(r, 300)); }
  }
}

async function localCluster(bin) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ws-pg-'));
  const data = path.join(dir, 'data'), socket = path.join(dir, 'sock');
  await mkdir(socket);
  await run(path.join(bin, 'initdb'), ['-D', data, '-U', 'workspace', '-A', 'trust', '--no-sync', '-E', 'UTF8', '--locale=C'], quiet);
  await run(path.join(bin, 'pg_ctl'), ['-D', data, '-w', '-t', '60', '-l', path.join(dir, 'log'), '-o', `-c listen_addresses='' -k ${socket} -c fsync=off -p 5432`, 'start'], quiet);
  return {
    url: `postgresql://workspace@/postgres?host=${encodeURIComponent(socket)}&port=5432`,
    kind: 'initdb',
    async stop() { await run(path.join(bin, 'pg_ctl'), ['-D', data, '-m', 'immediate', 'stop'], quiet).catch(() => {}); await rm(dir, { recursive: true, force: true }); },
  };
}

async function dockerContainer() {
  const image = process.env.WORKSPACE_STORAGE_TEST_POSTGRES_IMAGE ?? 'postgres:17-alpine';
  const password = randomBytes(12).toString('hex');
  const { stdout } = await run('docker', ['run', '-d', '--rm', '-e', `POSTGRES_PASSWORD=${password}`, '-e', 'POSTGRES_USER=workspace',
    '-p', '127.0.0.1::5432', '--tmpfs', '/var/lib/postgresql/data', '--label', 'hayate.test=workspace-storage', image, '-c', 'fsync=off'], quiet);
  const id = stdout.trim();
  try {
    const { stdout: port } = await run('docker', ['port', id, '5432/tcp'], quiet);
    const hostPort = port.trim().split('\n')[0].split(':').at(-1);
    return { url: `postgresql://workspace:${password}@127.0.0.1:${hostPort}/workspace`, kind: 'docker', async stop() { await run('docker', ['rm', '-f', id], quiet).catch(() => {}); } };
  } catch (error) { await run('docker', ['rm', '-f', id], quiet).catch(() => {}); throw error; }
}

/** @returns {Promise<{ url: string, kind: string, stop(): Promise<void> } | { skip: string }>} */
export async function startPostgres() {
  const pg = (await import('pg')).default;
  if (process.env.WORKSPACE_STORAGE_TEST_POSTGRES_URL) {
    const url = process.env.WORKSPACE_STORAGE_TEST_POSTGRES_URL;
    await waitFor(url, pg);
    return { url, kind: 'provided', async stop() {} };
  }
  const attempts = [];
  const bin = findPgBin();
  if (bin) try { const server = await localCluster(bin); await waitFor(server.url, pg); return server; } catch (error) { attempts.push(`initdb: ${error.message}`); }
  try {
    await run('docker', ['info', '--format', '{{.ServerVersion}}'], quiet);
    const server = await dockerContainer();
    try { await waitFor(server.url, pg); return server; } catch (error) { await server.stop(); throw error; }
  } catch (error) { attempts.push(`docker: ${error.message.split('\n')[0]}`); }
  const reason = `no isolated PostgreSQL available (${attempts.join('; ') || 'no initdb, no docker'})`;
  if (process.env.WORKSPACE_STORAGE_REQUIRE_POSTGRES === '1') throw new Error(reason);
  return { skip: reason };
}

/** Drops every schema the tests created (ws_test_* only). */
export async function dropTestSchemas(url) {
  const pg = (await import('pg')).default;
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'ws\\_test\\_%'");
    for (const { nspname } of rows) await client.query(`DROP SCHEMA "${nspname}" CASCADE`);
  } finally { await client.end(); }
}
