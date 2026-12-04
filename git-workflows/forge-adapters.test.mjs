import test from 'node:test';
import assert from 'node:assert/strict';
import { createForgeAdapters } from './forge-adapters.mjs';
const base = { provider: 'github', repo: 'a/b', title: 't', body: 'b', base: 'main', push: { branch: 'topic' } };
test('creates through PR operation, existing PR needs no mutation', async () => {
  const calls = []; const a = createForgeAdapters(async x => { calls.push(x); return 'https://github.com/a/b/pull/42\n'; });
  assert.equal((await a.findOrCreate(base)).number, 42);
  assert.equal(calls[0].head, 'topic'); assert.equal(calls[0].operation, 'create');
  assert.deepEqual(await a.findOrCreate({ ...base, number: 7 }), { number: 7, existing: true });
  assert.equal(calls.length, 1);
});
test('ambiguous create response stops for reconciliation', async () => {
  const a = createForgeAdapters(async () => 'created, unknown URL');
  await assert.rejects(a.findOrCreate(base), /reconcile/);
});
test('verify exact merged head and number on both providers', async () => {
  for (const [provider, value] of [['github', { number: 3, state: 'MERGED', headRefOid: 'abc' }], ['forgejo', { number: 3, merged: true, head: { sha: 'abc' } }]]) {
    const a = createForgeAdapters(async () => JSON.stringify(value));
    const input = { ...base, provider, number: 3, head: 'abc' };
    assert.equal((await a.verifyMerged(input)).merged, true);
    await assert.rejects(a.verifyMerged({ ...input, head: 'def' }), /did not confirm/);
    await assert.rejects(a.verifyMerged({ ...input, number: 4 }), /did not confirm/);
  }
});
