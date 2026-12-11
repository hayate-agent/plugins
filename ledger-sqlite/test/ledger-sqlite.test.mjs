import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createLedgerBackend, databaseFile } from '../index.mjs';

const arrays = { executions: 1, events: 1, turns: 1, waitAuthorityDenials: 1 };
import { createHash } from 'node:crypto';
const snapshot = document => {
  const header = { ...document }, collections = [];
  for (const [name, chunk] of Object.entries(arrays)) {
    const values = header[name]; delete header[name];
    if (values === undefined) continue;
    collections.push({ name, chunk, rows: values.map(value => { const raw = `${JSON.stringify(value)}\n`; return { raw, hash: createHash('sha256').update(raw).digest('hex') }; }) });
  }
  return { header, collections };
};
const doc = n => docOf(n);
async function dir(t) { const d = await mkdtemp(path.join(os.tmpdir(), 'ledger-sqlite-')); t.after(() => rm(d, { recursive: true, force: true })); return path.join(d, 'executions.json'); }
const docOf = n => ({ version: 2, executions: [{ id: 'a', status: 'running' }], events: Array.from({ length: n }, (_, i) => ({ seq: i + 1 })), turns: [] });

test('write/read round trip with marker, private database file and incremental updates', async t => {
  const file = await dir(t);
  const backend = createLedgerBackend(file, arrays);
  assert.equal(await backend.read(), undefined);
  await backend.write(snapshot(doc(3)), 'fresh:n1');
  assert.equal((await import('node:fs')).statSync(databaseFile(file)).mode & 0o777, 0o600);
  await backend.write(snapshot(doc(5)));
  const fresh = createLedgerBackend(file, arrays);
  assert.deepEqual(await fresh.read(), { document: doc(5), marker: 'fresh:n1' });
  await fresh.write(snapshot(doc(2)));
  assert.deepEqual((await createLedgerBackend(file, arrays).read()).document, doc(2), 'shrinking trims rows');
});

for (const damage of ['altered row', 'missing tail row', 'missing collection', 'missing document']) test(`refuses a ${damage}`, async t => {
  const file = await dir(t);
  await createLedgerBackend(file, arrays).write(snapshot(doc(4)), 'fresh:x');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(databaseFile(file));
  db.exec({
    'altered row': "UPDATE rows SET body = replace(body, 'running', 'forged') WHERE collection = 'executions'",
    'missing tail row': "DELETE FROM rows WHERE collection = 'events' AND pos = 3",
    'missing collection': "DELETE FROM rows WHERE collection = 'executions'",
    'missing document': "DELETE FROM meta WHERE key = 'document'",
  }[damage]);
  db.close();
  await assert.rejects(createLedgerBackend(file, arrays).read(), /checksum mismatch|rows incomplete|Missing committed ledger document/);
});

test('a failure inside the transaction is reported as rolled back and the retry stays consistent', async t => {
  const file = await dir(t);
  const backend = createLedgerBackend(file, arrays);
  await backend.write(snapshot(doc(1)), 'fresh:y');
  backend.db.exec("CREATE TEMP TRIGGER boom BEFORE INSERT ON rows WHEN NEW.collection = 'events' BEGIN SELECT RAISE(ABORT, 'injected'); END;");
  await assert.rejects(backend.write(snapshot(doc(2))), error => error.rolledBack === true && /injected/.test(error.message));
  backend.db.exec('DROP TRIGGER boom');
  await backend.write(snapshot(doc(2)));
  assert.deepEqual(await createLedgerBackend(file, arrays).read(), { document: doc(2), marker: 'fresh:y' });
});

test('remove deletes the database and its WAL files', async t => {
  const file = await dir(t);
  const backend = createLedgerBackend(file, arrays);
  await backend.write(snapshot(doc(1)), 'fresh:z');
  await backend.remove();
  for (const suffix of ['', '-wal', '-shm']) assert.equal(existsSync(databaseFile(file) + suffix), false);
  assert.equal(await createLedgerBackend(file, arrays).read(), undefined);
});

// Cross-repository proof against the real Core authority protocol and ExecutionStore.
// Run: HARNESS_CORE_ROOT=/path/to/core node --import <core>/node_modules/tsx/dist/loader.mjs --test ledger-sqlite/test/*.test.mjs
const core = process.env.HARNESS_CORE_ROOT;
test('Core ExecutionStore migrates partitioned → sqlite → partitioned losslessly', { skip: !core }, async t => {
  const file = await dir(t);
  const { ExecutionStore } = await import(pathToFileURL(path.join(core, 'src/execution.ts')).href);
  const { resolveLedgerStorage } = await import(pathToFileURL(path.join(core, 'src/ledger-storage.ts')).href);
  const engine = fileURLToPath(new URL('../index.mjs', import.meta.url));
  const open = async storage => { const s = new ExecutionStore(file, { reclaimTaskBookPages: true, storage }); await s.load(); return s; };
  const json = await open({});
  const task = await json.submit('parent', 'request', 'authorized', 'direct', 1, { taskId: 'x', depth: 1, original: 'o'.repeat(5000) });
  await json.control(task.id, 'pause');
  const sqlite = await open(await resolveLedgerStorage({ engine }, path.dirname(file)));
  const same = (a, b) => assert.equal(JSON.stringify(a), JSON.stringify(b));
  same(sqlite.list(), json.list());
  await sqlite.ack('migrated');
  assert.ok(existsSync(databaseFile(file)));
  assert.equal(existsSync(`${file}.parts`), false);
  const reopened = await open(await resolveLedgerStorage({ engine }, path.dirname(file)));
  assert.deepEqual(reopened.events(), sqlite.events());
  const back = await open({});
  assert.deepEqual(back.events(), sqlite.events());
  await back.ack('back');
  assert.equal(existsSync(databaseFile(file)), false);
});
