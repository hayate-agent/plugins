import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlugin } from './index.mjs';
import { createWorktreeCleanup } from './cleanup-worktree.mjs';

const input = { provider: 'github', repo: 'a/b', worktree: '/topic', repository: '/repo', cleanup: true, paths: ['src/x'], message: 'change', remote: 'origin', branch: 'topic', base: 'main', title: 'Title', body: 'Body' };
function host({ wrongBase = false, mergeFails = false, dirty = false } = {}) {
  const calls = [];
  const cleanup = createWorktreeCleanup({ resolve: async p => p, run: async (_cmd, args) => {
    calls.push(args.includes('list') ? 'list' : args.includes('status') ? 'status' : 'remove');
    return { stdout: args.includes('list') ? 'worktree /repo\0HEAD x\0\0worktree /topic\0HEAD y\0\0' : args.includes('status') && dirty ? '?? foreign\0' : '' };
  } });
  const plugin = createPlugin({
    commitPush: async () => { calls.push('commit-push'); return { head: 'abc', branch: 'topic' }; },
    findOrCreate: async () => { calls.push('create'); return { number: 7 }; },
    reviewWorkflow: async ({ action }) => { calls.push(action); if (action === 'merge' && mergeFails) throw Error('merge uncertain'); return JSON.stringify(action === 'prepare' ? { reviewId: 'id', head: 'abc', repo: 'a/b', number: 7, base: wrongBase ? 'other' : 'main' } : action === 'review' ? { outcome: 'pass', independent: true } : {}); },
    verifyMerged: async () => { calls.push('verify'); return { merged: true, head: 'abc' }; }, cleanup,
  });
  let command;
  plugin.activate({ cwd: '/repo', registerTool() {}, registerCommand(c) { command = c; }, foregroundWork(fn) { calls.push('foreground'); return fn(); }, onStop() {} });
  return { calls, run: async (value = input) => JSON.parse(await command.run(JSON.stringify(value), { sessionKey: 's' })) };
}
test('host command orchestrates then removes only verified clean worktree', async () => {
  const h = host(); assert.equal((await h.run()).status, 'complete');
  assert.deepEqual(h.calls, ['foreground', 'commit-push', 'create', 'prepare', 'review', 'merge', 'verify', 'list', 'status', 'remove']);
});
test('invalid forge input fails before commit/push', async () => {
  const h = host(); await assert.rejects(h.run({ ...input, repo: 'invalid' }), /owner\/name/);
  assert.deepEqual(h.calls, ['foreground']);
});
test('created PR identity mismatch stops before review and merge', async () => {
  const h = host({ wrongBase: true }); assert.equal((await h.run()).stage, 'prepare');
  assert.equal(h.calls.includes('review'), false); assert.equal(h.calls.includes('remove'), false);
});
test('merge failure and dirty cleanup never remove worktree', async () => {
  const failed = host({ mergeFails: true }); const result = await failed.run();
  assert.equal(result.stage, 'merge'); assert.equal(result.reconciliationRequired, true); assert.equal(failed.calls.includes('remove'), false);
  const dirty = host({ dirty: true }); assert.equal((await dirty.run()).stage, 'cleanup'); assert.equal(dirty.calls.includes('remove'), false);
});
