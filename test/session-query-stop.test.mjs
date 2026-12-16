import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sessionQueryPlugin } from '../src/session-query-plugin.ts';
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
const dirs = new Map();
async function cat() {
 const root = dirs.get('r') ?? await mkdtemp(path.join(os.tmpdir(), 'sq-stop-')); dirs.set('r', root);
 return { version: 1, scope: {}, root, indexDir: path.join(root, 'session-index'), allowed: ['d'], files: [], inline: [], reasons: [] };
}
function setup(catalog) {
 let tool, stop;
 sessionQueryPlugin({ catalog }).activate({ registerTool: t => { tool = t; }, onStop: f => { stop = f; } });
 return { invoke: async (args = { op: 'status' }, signal) => JSON.parse(await tool.execute(args, { sessionKey: 'synthetic', signal })), stop: () => stop() };
}
for (const args of [{ op: 'status' }, { op: 'sql', sql: 'SELECT count(*) AS n FROM events' }]) {
 test(`stop during deferred catalog fences ${args.op} worker`, async () => {
  const entered = deferred(), release = deferred();
  const h = setup(async () => { entered.resolve(); await release.promise; return cat(); });
  const pending = h.invoke(args); await entered.promise;
  try { await h.stop(); } finally { release.resolve(); }
  assert.deepEqual(await pending, { ok: false, error: 'unavailable' });
 });
}
test('normal registered status succeeds with a complete, persistent index', async () => {
 const h = setup(cat);
 try { const r = await h.invoke(); assert.equal(r.ok, true); assert.equal(r.coverage.complete, true); } finally { await h.stop(); }
});
test('closed tool does not request another catalog', async () => {
 let calls = 0; const h = setup(async () => { calls++; return cat(); }); await h.stop();
 assert.deepEqual(await h.invoke(), { ok: false, error: 'unavailable' }); assert.equal(calls, 0);
});
test('concurrent calls are queued, never rejected as busy', async () => {
 const entered = deferred(), release = deferred(); let first = true;
 const h = setup(async () => { if (first) { first = false; entered.resolve(); await release.promise; } return cat(); });
 const a = h.invoke(); await entered.promise; const b = h.invoke();
 release.resolve();
 try { assert.equal((await a).ok, true); assert.equal((await b).ok, true); } finally { await h.stop(); }
});
test('cancellation during catalog is preserved', async () => {
 const entered = deferred(), release = deferred(), controller = new AbortController();
 const h = setup(async () => { entered.resolve(); await release.promise; return cat(); });
 const pending = h.invoke({ op: 'status' }, controller.signal); await entered.promise; controller.abort(); release.resolve();
 assert.equal((await pending).error, 'history_unavailable_or_cancelled'); await h.stop();
});
test('catalog failure does not block later calls', async () => {
 let calls = 0; const h = setup(async () => { if (calls++ === 0) throw Error('synthetic'); return cat(); });
 assert.equal((await h.invoke()).ok, false); assert.equal((await h.invoke()).ok, true); await h.stop();
});

for (const late of [false, true]) {
 test(`first build wait releases its timer (deadline wins: ${late})`, async t => {
  const schedule = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  const active = new Set();
  let waits = 0;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
   if (ms !== 90_000) return schedule(callback, ms, ...args);
   waits++;
   const handle = schedule(callback, ms, ...args);
   active.add(handle);
   if (late) queueMicrotask(callback);
   return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', handle => {
   active.delete(handle);
   cancel(handle);
  });
  const h = setup(cat);
  t.after(async () => { for (const handle of active) cancel(handle); await h.stop(); });
  const result = await h.invoke();
  assert.equal(waits, 1);
  assert.equal(active.size, 0);
  assert.equal(result.coverage.reasons.includes('index_building'), late);
  if (!late) assert.equal(result.coverage.complete, true);
 });
}
