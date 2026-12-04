import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlugin } from './index.mjs';
import { createCommitPush } from './commit-push.mjs';
import { createForgeAdapters } from './forge-adapters.mjs';
import { createReviewWorkflow } from './review-workflow.mjs';
import { createWorktreeCleanup } from './cleanup-worktree.mjs';

test('host composes real adapters with fake git and forge transports', async () => {
  const calls = []; const sha = 'a'.repeat(40); let staged = false;
  const git = async (_cmd, args) => {
    calls.push(args);
    if (args.includes('symbolic-ref')) return { stdout: 'topic\n' };
    if (args.includes('--cached')) return { stdout: staged ? 'src/x\0' : '' };
    if (args.includes('add')) staged = true;
    if (args.includes('rev-parse')) return { stdout: sha };
    if (args.includes('list')) return { stdout: 'worktree /repo\0HEAD x\0\0worktree /topic\0HEAD y\0\0' };
    return { stdout: '' };
  };
  const run = async input => {
    calls.push(input.operation);
    if (input.operation === 'create') return 'https://github.com/a/b/pull/7';
    if (input.operation === 'inspect') return JSON.stringify({ number: 7, state: 'MERGED', headRefOid: sha });
    if (input.operation === 'review-snapshot') return JSON.stringify({ repo: 'a/b', number: 7, head: sha, base: 'main', baseOid: 'b'.repeat(40), diffSha256: 'hash', diff: 'diff' });
    if (input.operation === 'checked-merge') return 'merged';
    throw Error('Unexpected operation');
  };
  let command;
  const plugin = createPlugin({ commitPush: createCommitPush({ run: git }), ...createForgeAdapters(run), reviewWorkflow: createReviewWorkflow(run, async () => ({ outcome: 'pass', findings: 'No blockers' })), cleanup: createWorktreeCleanup({ run: git, resolve: async p => p }) });
  plugin.activate({ cwd: '/repo', registerTool() {}, registerCommand(c) { command = c; }, foregroundWork(fn) { return fn(); }, onStop() {} });
  const input = { provider: 'github', repo: 'a/b', worktree: '/topic', repository: '/repo', cleanup: true, paths: ['src/x'], message: 'change', remote: 'origin', branch: 'topic', base: 'main', title: 'Title', body: 'Body' };
  const result = JSON.parse(await command.run(JSON.stringify(input), { sessionKey: 's' }));
  assert.equal(result.status, 'complete', JSON.stringify(result));
  assert.ok(calls.some(c => Array.isArray(c) && c.includes('push')));
  assert.ok(calls.indexOf('checked-merge') < calls.indexOf('inspect'));
  assert.ok(calls.at(-1).includes('remove'));
});
