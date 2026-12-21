import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceSync, changeSetId } from '../workspace-storage/sync.mjs';
import { createMemoryStore, createMemoryWorkspaceStorage } from '../workspace-storage/memory.mjs';

const at = n => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
const msg = (n, chatId = 'c1') => ({ type: 'message.upsert', message: { id: `m${String(n).padStart(3, '0')}`, chatId, role: 'user', content: n, createdAt: at(n) } });
const cur = (seq, epoch = 'e1') => ({ epoch, seq, positions: {} });

/** Fake agent: an append-only log of operations per epoch, paged by `pageSize`. */
function fakeAgent({ pageSize = 1000 } = {}) {
  const agent = { epoch: 'e1', log: [], calls: [], fail: null, gone: false };
  const page = (fromSeq, reset) => {
    const operations = agent.log.slice(fromSeq, fromSeq + pageSize);
    const seq = fromSeq + operations.length;
    return { cursor: cur(seq, agent.epoch), operations, more: seq < agent.log.length, ...(reset ? { reset: true } : {}) };
  };
  agent.source = {
    async snapshot(agentId) { agent.calls.push(['snapshot', agentId]); if (agent.fail) throw agent.fail; return page(0, true); },
    async changesSince(agentId, cursor) {
      agent.calls.push(['since', agentId, cursor.seq]);
      if (agent.fail) throw agent.fail;
      if (agent.gone || cursor.epoch !== agent.epoch) throw Object.assign(new Error('cursor gone'), { code: 'CURSOR_GONE' });
      return page(cursor.seq);
    },
  };
  return agent;
}
const ids = async (storage, agentId = 'a1', chatId = 'c1') => (await storage.getMessages(agentId, chatId, { limit: 200 })).messages.map(m => m.id);
async function setup(options = {}) {
  const storage = createMemoryWorkspaceStorage(options); await storage.initialize();
  const agent = fakeAgent(options); const sync = createWorkspaceSync({ storage, source: agent.source });
  return { storage, agent, sync };
}

test('initial sync stores a full snapshot, later pulls are incremental', async () => {
  const { storage, agent, sync } = await setup();
  agent.log.push(msg(1), msg(2));
  assert.deepEqual((await sync.pull('a1')).cursor, cur(2));
  assert.deepEqual(agent.calls[0], ['snapshot', 'a1']);
  agent.log.push(msg(3));
  await sync.pull('a1');
  assert.deepEqual(agent.calls.at(-1), ['since', 'a1', 2]);
  assert.deepEqual(await ids(storage), ['m001', 'm002', 'm003']);
  const before = agent.calls.length;
  const state = await sync.pull('a1');
  assert.equal(state.appliedBatches, 0, 'caught up: nothing written');
  assert.equal(agent.calls.length, before + 1);
});

test('paged sources advance the cursor only with the data of each page', async () => {
  const { storage, agent, sync } = await setup({ pageSize: 2 });
  for (let n = 1; n <= 5; n++) agent.log.push(msg(n));
  const state = await sync.pull('a1');
  assert.deepEqual(state.cursor, cur(5)); assert.equal(state.appliedBatches, 3);
  assert.deepEqual(agent.calls.map(c => c[0]), ['snapshot', 'since', 'since']);
  assert.deepEqual(await ids(storage), ['m001', 'm002', 'm003', 'm004', 'm005']);
});

test('a crash before commit loses neither data nor cursor; the retry is complete', async () => {
  const store = createMemoryStore(); let crash = false;
  const storage = createMemoryWorkspaceStorage({ store, hooks: { beforeCommit: () => { if (crash) throw new Error('process killed'); } } });
  await storage.initialize();
  const agent = fakeAgent(); const sync = createWorkspaceSync({ storage, source: agent.source });
  agent.log.push(msg(1)); await sync.pull('a1');
  agent.log.push(msg(2), msg(3)); crash = true;
  await assert.rejects(sync.pull('a1'), /process killed/);
  // "Restart": new adapter instance and sync core over the same committed store.
  const restarted = createMemoryWorkspaceStorage({ store }); await restarted.initialize();
  assert.deepEqual((await restarted.getSyncState('a1')).cursor, cur(1), 'cursor never claims unsaved messages');
  await createWorkspaceSync({ storage: restarted, source: agent.source }).pull('a1');
  assert.deepEqual(await ids(restarted), ['m001', 'm002', 'm003']);
});

test('deterministic change-set ids make repeated deliveries idempotent', async () => {
  assert.equal(changeSetId('a1', cur(1), cur(2)), changeSetId('a1', cur(1), cur(2)));
  assert.notEqual(changeSetId('a1', cur(1), cur(2)), changeSetId('a2', cur(1), cur(2)));
  assert.notEqual(changeSetId('a1', null, cur(2), true), changeSetId('a1', null, cur(2), false));
  const { storage, agent, sync } = await setup();
  await sync.push('a1', { from: null, cursor: cur(1), operations: [msg(1)], reset: true });
  const batch = { from: cur(1), cursor: cur(2), operations: [msg(2)] };
  assert.equal((await sync.push('a1', batch)).status, 'applied');
  // The same push again (e.g. relay redelivery) does not duplicate anything.
  const calls = agent.calls.length;
  const again = await sync.push('a1', batch);
  assert.equal(again.status, 'duplicate');
  assert.equal(agent.calls.length, calls, 'redelivery needs no agent round trip');
  assert.deepEqual(await ids(storage), ['m001', 'm002']);
  assert.deepEqual((await storage.getSyncState('a1')).cursor, cur(2));
});

test('a pushed batch after a gap is not stored; the core pulls the missing range', async () => {
  const { storage, agent, sync } = await setup();
  agent.log.push(msg(1)); await sync.pull('a1');
  agent.log.push(msg(2), msg(3), msg(4));
  // Push for 3->4 arrives while 1->3 was missed.
  const result = await sync.push('a1', { from: cur(3), cursor: cur(4), operations: [msg(4)] });
  assert.equal(result.status, 'resynced'); assert.deepEqual(result.cursor, cur(4));
  assert.deepEqual(await ids(storage), ['m001', 'm002', 'm003', 'm004']);
});

test('epoch change or compacted history falls back to a full reset snapshot', async () => {
  const { storage, agent, sync } = await setup();
  agent.log.push(msg(1), msg(2)); await sync.pull('a1');
  agent.epoch = 'e2'; agent.log = [msg(7, 'c9')];
  const state = await sync.pull('a1');
  assert.deepEqual(state.cursor, cur(1, 'e2'));
  assert.deepEqual(await ids(storage), [], 'old epoch data replaced');
  assert.deepEqual(await ids(storage, 'a1', 'c9'), ['m007']);
  assert.deepEqual(agent.calls.slice(-2).map(c => c[0]), ['since', 'snapshot']);
});

test('an offline agent leaves the last stored state readable and unchanged', async () => {
  const { storage, agent, sync } = await setup();
  agent.log.push(msg(1)); await sync.pull('a1');
  agent.fail = Object.assign(new Error('agent offline'), { code: 'ECONNREFUSED' });
  await assert.rejects(sync.pull('a1'), /agent offline/);
  assert.deepEqual(await ids(storage), ['m001']);
  assert.deepEqual((await storage.getSyncState('a1')).cursor, cur(1));
});

test('per-agent serialisation: concurrent pulls never interleave, other agents proceed', async () => {
  const storage = createMemoryWorkspaceStorage(); await storage.initialize();
  let active = 0, maxActive = 0; const log = [msg(1), msg(2)];
  const source = {
    async snapshot() { active++; maxActive = Math.max(maxActive, active); await new Promise(r => setTimeout(r, 5)); active--; return { cursor: cur(2), operations: log, reset: true }; },
    async changesSince(_a, cursor) { return { cursor, operations: [] }; },
  };
  const sync = createWorkspaceSync({ storage, source });
  await Promise.all([sync.pull('a1'), sync.pull('a1'), sync.pull('a1')]);
  assert.equal(maxActive, 1);
  maxActive = 0;
  await Promise.all([sync.pull('b1', { full: true }), sync.pull('b2', { full: true })]);
  assert.equal(maxActive, 2, 'different agents sync in parallel');
  assert.deepEqual(await ids(storage, 'b2'), ['m001', 'm002']);
});

test('oversized batches are rejected instead of being written partially', async () => {
  const { storage, sync } = await setup();
  const operations = Array.from({ length: 1001 }, (_, n) => msg(n + 1));
  await assert.rejects(sync.push('a1', { reset: true, cursor: cur(1), operations }), { code: 'INVALID_ARGUMENT' });
  assert.equal((await storage.getSyncState('a1')).cursor, null);
});

test('a pull is bounded by maxRounds and reports whether it caught up', async () => {
  const storage = createMemoryWorkspaceStorage(); await storage.initialize();
  const agent = fakeAgent({ pageSize: 1 });
  for (let n = 1; n <= 5; n++) agent.log.push(msg(n));
  const sync = createWorkspaceSync({ storage, source: agent.source, maxRounds: 2 });
  const first = await sync.pull('a1');
  assert.equal(first.caughtUp, false); assert.deepEqual(first.cursor, cur(2));
  await sync.pull('a1');
  const last = await sync.pull('a1');
  assert.equal(last.caughtUp, true); assert.deepEqual(last.cursor, cur(5));
  assert.deepEqual(await ids(storage), ['m001', 'm002', 'm003', 'm004', 'm005']);
});

test('a redelivered reset push after newer data is a no-op', async () => {
  const { storage, agent, sync } = await setup();
  const reset = { from: null, reset: true, cursor: cur(1), operations: [msg(1)] };
  assert.equal((await sync.push('a1', reset)).status, 'applied');
  assert.equal((await sync.push('a1', { from: cur(1), cursor: cur(2), operations: [msg(2)] })).status, 'applied');
  const calls = agent.calls.length;
  assert.equal((await sync.push('a1', reset)).status, 'duplicate');
  assert.equal(agent.calls.length, calls);
  assert.deepEqual(await ids(storage), ['m001', 'm002'], 'reset did not wipe newer data');
  assert.deepEqual((await storage.getSyncState('a1')).cursor, cur(2));
});

test('a forced full resync with paged snapshots restores every page', async () => {
  const { storage, agent, sync } = await setup({ pageSize: 2 });
  for (let n = 1; n <= 5; n++) agent.log.push(msg(n));
  await sync.pull('a1');
  const state = await sync.pull('a1', { full: true });
  assert.deepEqual(state.cursor, cur(5)); assert.equal(state.appliedBatches, 3);
  assert.deepEqual(await ids(storage), ['m001', 'm002', 'm003', 'm004', 'm005']);
});

test('repeated forced full resyncs each replace the stored state', async () => {
  const { storage, agent, sync } = await setup({ pageSize: 2 });
  for (let n = 1; n <= 5; n++) agent.log.push(msg(n));
  await sync.pull('a1');
  await sync.pull('a1', { full: true });
  // Local corruption between two identical-cursor resyncs is repaired by the second one.
  await storage.applyChanges('a1', { id: 'tamper', operations: [{ type: 'message.delete', chatId: 'c1', id: 'm001' }] }, cur(6));
  await sync.pull('a1', { full: true });
  assert.deepEqual(await ids(storage), ['m001', 'm002', 'm003', 'm004', 'm005']);
  assert.deepEqual((await storage.getSyncState('a1')).cursor, cur(5));
});
