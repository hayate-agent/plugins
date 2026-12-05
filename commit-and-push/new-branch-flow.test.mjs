import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectPushTarget } from './target.mjs';
import { collectCommitEvidence } from './commit-evidence.mjs';
import { reviewPushSnapshot } from './push-review.mjs';
import { finalizeCommit } from './finalize.mjs';

// All Git effects are injected; no commit or push is performed by this test.
test('new branch review covers all reachable commits and uncertain push is not replayed', async () => {
  const root = 'a'.repeat(40), head = 'b'.repeat(40), tree = 'c'.repeat(40), created = 'd'.repeat(40);
  const snapshot = { root: '/repo', branch: 'feature', head, fingerprint: 'state', entries: [{ status: ' M', paths: ['a'] }] };
  const gitRead = async (_root, args) => {
    if (args[0] === 'check-ref-format') return '';
    if (args[0] === 'remote') return 'https://example.test/repo\n';
    if (args[0] === 'ls-remote') return '';
    if (args[0] === 'rev-list') { assert.equal(args.at(-1), head); return `${root}\n${head}\n`; }
    throw Error('unexpected Git read');
  };
  const targetFor = (s, r, ref) => inspectPushTarget(s, r, ref, { run: gitRead });
  let reviewed = false;
  const result = await reviewPushSnapshot('/repo', 'origin', 'refs/heads/feature', async (_s, target, _signal, fingerprint, commits) => {
    assert.equal(target.base, null);
    assert.deepEqual(commits.map(x => x.id), [root, head]);
    assert.deepEqual(commits.map(x => x.patch), [`diff-tree:${root}`, `diff-tree:${head}`]);
    reviewed = true;
    return { status: 'passed', findings: [], reviewedFingerprint: fingerprint };
  }, {
    paths: ['a'], inspect: async () => snapshot, inspectTarget: targetFor, prepareTree: async () => tree,
    authorizeEvidence: async () => true,
    collectCommitEvidence: (s, t) => collectCommitEvidence(s, t, { run: async (_r, args) => `${args[0]}:${args.at(-1)}` }),
    collectWorktreeEvidence: async () => ({ staged: Buffer.alloc(0), unstaged: Buffer.from('change'), untracked: [] }),
    collectPreparedEvidence: async () => Buffer.from('prepared'),
  });
  assert.equal(reviewed, true);
  const effects = [];
  await assert.rejects(finalizeCommit({ prepared: { ...result, paths: ['a'], gitConfig: {} }, message: 'change',
    inspect: async () => snapshot, inspectTarget: targetFor, authorizeControl: async () => true,
    verifyStaged: async () => true, verifyCommit: async () => created, guardGit: async () => {},
    git: async (_root, args) => { effects.push(args[0]); if (args[0] === 'push') throw Error('connection lost'); },
  }), error => error.phase === 'push' && error.effect === 'unknown' && /inspect Git state before retrying/.test(error.message));
  assert.deepEqual(effects, ['--literal-pathspecs', 'commit', 'push']);
});
