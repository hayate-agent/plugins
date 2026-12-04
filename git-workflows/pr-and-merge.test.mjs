import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrAndMerge } from './pr-and-merge.mjs';

function harness({ blocked = false, mismatch = false, merged = true, fail = '' } = {}) {
  const calls = [];
  const call = (name, value) => { calls.push(name); if (fail === name) throw Error(`failed ${name}`); return value; };
  const workflow = createPrAndMerge({
    commitPush: async () => call('push', { head: 'abc', branch: 'topic' }),
    findOrCreate: async () => call('pr', { number: 7 }),
    reviewWorkflow: async ({ action }) => JSON.stringify(call(action, action === 'prepare' ? { reviewId: 'id', head: mismatch ? 'other' : 'abc', base: 'main', repo: 'a/b', number: 7 } : action === 'review' ? { outcome: blocked ? 'blocked' : 'pass', independent: true } : { merged: true })),
    verifyMerged: async () => call('verify', { merged, head: 'abc' }),
    cleanup: async () => call('cleanup', { removed: true }),
  });
  return { calls, run: () => workflow({ provider: 'github', repo: 'a/b', worktree: '/topic', repository: '/repo', cleanup: true, paths: [], remote: 'origin', branch: 'topic', base: 'main', number: 7 }, { sessionKey: 's' }) };
}

test('orchestrates push, PR, independent review, merge, verification and cleanup in order', async () => {
  const h = harness(); const result = await h.run();
  assert.equal(result.status, 'complete');
  assert.deepEqual(h.calls, ['push', 'pr', 'prepare', 'review', 'merge', 'verify', 'cleanup']);
});
test('head mismatch and blocked review stop before merge', async () => {
  for (const opts of [{ mismatch: true }, { blocked: true }]) {
    const h = harness(opts); assert.equal((await h.run()).status, 'stopped');
    assert.equal(h.calls.includes('merge'), false); assert.equal(h.calls.includes('cleanup'), false);
  }
});
test('unverified merge never cleans up and failed merge requires reconciliation', async () => {
  const h = harness({ merged: false }); const result = await h.run();
  assert.equal(result.stage, 'verify-merged'); assert.equal(h.calls.includes('cleanup'), false);
  const m = harness({ fail: 'merge' }); const stopped = await m.run();
  assert.equal(stopped.reconciliationRequired, true); assert.equal(m.calls.includes('cleanup'), false);
});
test('cleanup failure preserves prior receipts and requires reconciliation', async () => {
  const h = harness({ fail: 'cleanup' }); const result = await h.run();
  assert.equal(result.stage, 'cleanup'); assert.equal(result.reconciliationRequired, true);
  assert.equal(result.completed.at(-1).stage, 'verify-merged');
});
