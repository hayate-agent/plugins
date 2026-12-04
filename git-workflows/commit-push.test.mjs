import test from 'node:test';
import assert from 'node:assert/strict';
import { createCommitPush } from './commit-push.mjs';

const sha = 'a'.repeat(40);
function harness({ staged = false, fail = '' } = {}) {
  const calls = [];
  const commitPush = createCommitPush({ run: async (_cmd, args) => {
    calls.push(args);
    if (args.includes(fail) && fail) throw Error(`failed ${fail}`);
    if (args.includes('symbolic-ref')) return { stdout: 'topic\n' };
    if (args.includes('rev-parse')) return { stdout: `${sha}\n` };
    if (args.includes('--cached')) return { stdout: staged || calls.some(c => c.includes('add')) ? 'x\0' : '' };
    return { stdout: '' };
  } });
  const input = { worktree: '/repo/topic', paths: ['src/a'], message: 'change', remote: 'origin', branch: 'topic' };
  return { calls, run: (override = {}) => commitPush({ ...input, ...override }) };
}
test('stages literal selected paths then commits and pushes explicit branch', async () => {
  const h = harness(); assert.deepEqual(await h.run(), { head: sha, branch: 'topic', remote: 'origin' });
  assert.ok(h.calls.some(c => c.includes('--literal-pathspecs')));
  assert.deepEqual(h.calls.at(-1), ['-C', '/repo/topic', 'push', '--', 'origin', 'HEAD:refs/heads/topic']);
});
test('rejects pre-staged changes and unsafe paths before any mutation', async () => {
  const h = harness({ staged: true }); await assert.rejects(h.run(), /staged/);
  assert.equal(h.calls.some(c => c.includes('add') || c.includes('push')), false);
  const p = harness(); await assert.rejects(p.run({ paths: ['../other'] }), /relative/); assert.equal(p.calls.length, 0);
});
test('push and commit failures propagate without retry', async () => {
  for (const fail of ['commit', 'push']) {
    const h = harness({ fail }); await assert.rejects(h.run(), /failed/);
    assert.equal(h.calls.filter(c => c.includes(fail)).length, 1);
  }
});
