import test from 'node:test';
import assert from 'node:assert/strict';
import { defineWorkspaceStorageContract } from '../workspace-storage/contract-suite.mjs';
import { createMemoryStore, createMemoryWorkspaceStorage } from '../workspace-storage/memory.mjs';

let store;
defineWorkspaceStorageContract(test, {
  name: 'memory adapter',
  open: async ({ hooks }) => { store = createMemoryStore(); return createMemoryWorkspaceStorage({ store, hooks }); },
  reopen: async ({ hooks }) => createMemoryWorkspaceStorage({ store, hooks }),
});

test('memory adapter: instances over one store serialise writers like a database lock', async () => {
  const shared = createMemoryStore();
  const hooks = { beforeCommit: () => new Promise(resolve => setTimeout(resolve, 5)) };
  const [one, two] = [createMemoryWorkspaceStorage({ store: shared, hooks }), createMemoryWorkspaceStorage({ store: shared, hooks })];
  await one.initialize(); await two.initialize();
  const cursor = { epoch: 'e', seq: 1, positions: {} };
  const results = await Promise.allSettled([one, two].map((s, i) => s.applyChanges('a1', { id: `w${i}`, operations: [] }, cursor, { expectedCursor: null })));
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'CURSOR_CONFLICT');
});
