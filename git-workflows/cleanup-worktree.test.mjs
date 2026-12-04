import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorktreeCleanup } from './cleanup-worktree.mjs';

function fake({ status = '', list = 'worktree /repo\0HEAD x\0\0worktree /topic\0HEAD y\0\0', failure = false } = {}) {
  const calls = [];
  const cleanup = createWorktreeCleanup({ resolve: async p => p, run: async (_cmd, args) => {
    calls.push(args);
    if (args.includes('list')) return { stdout: list };
    if (args.includes('status')) return { stdout: status };
    if (failure) throw Error('remove failed');
    return { stdout: '' };
  } });
  return { calls, run: () => cleanup({ repository: '/repo', worktree: '/topic' }) };
}
test('removes only a clean registered non-main worktree without force', async () => {
  const f = fake(); assert.deepEqual(await f.run(), { removed: true, worktree: '/topic' });
  assert.deepEqual(f.calls.at(-1), ['-C', '/repo', 'worktree', 'remove', '--', '/topic']);
});
test('preserves dirty, untracked and ignored worktrees', async () => {
  for (const status of [' M file\0', '?? file\0', '!! build/\0']) {
    const f = fake({ status }); await assert.rejects(f.run(), /preserved/);
    assert.equal(f.calls.some(args => args.includes('remove')), false);
  }
});
test('rejects unknown and primary worktrees, and reports remove failure', async () => {
  const unknown = fake({ list: 'worktree /repo\0HEAD x\0\0' });
  await assert.rejects(unknown.run(), /not uniquely registered/);
  const primary = fake({ list: 'worktree /topic\0HEAD x\0\0worktree /repo\0HEAD y\0\0' });
  await assert.rejects(primary.run(), /main worktree/);
  await assert.rejects(fake({ failure: true }).run(), /remove failed/);
});
