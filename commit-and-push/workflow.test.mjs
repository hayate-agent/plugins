import test from 'node:test';
import assert from 'node:assert/strict';
import { runWorkflow } from './workflow.mjs';
import { prepareCommit } from './prepare.mjs';
import { reviewPushSnapshot } from './push-review.mjs';

const input = { paths: ['a'], remote: 'origin', ref: 'refs/heads/feature/topic', message: 'change', noPush: true };
const provider = { authorizeControl: async () => true, authorizePaths: async () => true, authorizeEvidence: async () => true,
  review: async (_snapshot, _target, _signal, fingerprint) => ({ status: 'passed', findings: [], reviewedFingerprint: fingerprint }), validationCommands: async () => [{ file: 'npm', args: ['test'], timeoutMs: 1000 }] };
const api = implementation => ({ executionContexts: {}, services: { get: () => ({ version: 1, implementation }) } });

test('orchestrates trusted provider, preparation and finalization without accepting caller review', async () => {
  const prepared = { snapshot: { root: '/repo' }, tree: 'b'.repeat(40), validation: { count: 1 } };
  let reviewed = false;
  const result = await runWorkflow(api(provider), { ...input, review: 'PASS' }, { sessionKey: 's' }, {
    prepare: async options => {
      assert.equal(await options.authorizeControl('/repo', 's'), true);
      assert.equal(await options.authorizePaths({}, ['a']), true);
      assert.equal(await options.authorizeEvidence({ snapshot: { root: '/repo' }, target: { base: 'a'.repeat(40), commits: [] } }), true);
      assert.deepEqual(await options.review({}, { commits: [] }, undefined, 'fp', [], { staged: Buffer.alloc(0), unstaged: Buffer.alloc(0), untracked: [] }, 'tree', Buffer.alloc(0)), { status: 'passed', findings: [], reviewedFingerprint: 'fp' });
      assert.equal(options.validationCommands[0].file, 'npm');
      reviewed = true;
      return prepared;
    },
    finalize: async options => {
      assert.equal(reviewed, true);
      assert.equal(options.prepared, prepared);
      assert.equal(options.push, false);
      assert.equal(typeof options.verifyStaged, 'function');
      assert.equal(typeof options.verifyCommit, 'function');
      return { committed: true, pushed: false };
    },
  });
  assert.deepEqual(result, { committed: true, pushed: false, validation: { count: 1, status: 'passed' } });
});

test('workflow passes the host session key to path and disclosure decisions', async () => {
  const calls = [];
  const decisionProvider = { ...provider,
    authorizePaths: async (_snapshot, paths, _signal, key) => { calls.push(['paths', paths, key]); return true; },
    authorizeEvidence: async (_payload, _signal, key) => { calls.push(['evidence', key]); return true; },
  };
  await runWorkflow(api(decisionProvider), input, { sessionKey: 'session-1' }, {
    inspectCommitPaths: async () => ['history-file'],
    prepare: async options => {
      assert.equal(await options.authorizePaths({}, ['a']), true);
      assert.equal(await options.authorizeEvidence({ snapshot: {}, target: {} }), true);
      return { validation: { count: 0 } };
    },
    finalize: async () => ({}),
  });
  assert.deepEqual(calls, [['paths', ['a'], 'session-1'], ['paths', ['history-file'], 'session-1'], ['evidence', 'session-1']]);
});

test('reports an empty validation plan as not run', async () => {
  const result = await runWorkflow(api({ ...provider, validationCommands: async () => [] }), input, { sessionKey: 's' }, {
    prepare: async options => { assert.deepEqual(options.validationCommands, []); return { validation: { count: 0 } }; },
    finalize: async () => ({ committed: true, pushed: false }),
  });
  assert.deepEqual(result.validation, { count: 0, status: 'not-run' });
});

test('configured protected paths deny before provider authorization', async () => {
  let called = false;
  const configured = { ...provider, protectedPaths: ['private'], authorizePaths: async () => { called = true; return true; } };
  await runWorkflow(api(configured), input, { sessionKey: 's' }, {
    prepare: async options => {
      assert.equal(await options.authorizePaths({}, ['private/key']), false);
      assert.equal(called, false);
      assert.equal(await options.authorizePaths({}, ['public']), true);
      assert.equal(called, true);
      return { validation: { count: 0 } };
    },
    finalize: async () => ({}),
  });
});

test('provider path policy also blocks protected paths in existing unpushed commits', async () => {
  let disclosed = false, finalized = false;
  const trusted = { ...provider,
    authorizePaths: async (_snapshot, paths) => !paths.includes('protected/key'),
    authorizeEvidence: async () => { disclosed = true; return true; },
  };
  await runWorkflow(api(trusted), input, { sessionKey: 's' }, {
    inspectCommitPaths: async () => ['protected/key'],
    prepare: async options => {
      assert.equal(await options.authorizePaths({}, ['a']), true);
      assert.equal(await options.authorizeEvidence({ snapshot: { root: '/repo' }, target: {} }), false);
      assert.equal(disclosed, false);
      throw new Error('blocked');
    },
    finalize: async () => { finalized = true; },
  }).then(() => assert.fail('expected denial'), error => assert.equal(error.message, 'blocked'));
  assert.equal(finalized, false);
});

test('integrates workflow, evidence review and validation without Git effects', async () => {
  const head = 'a'.repeat(40), tree = 'b'.repeat(40);
  const snapshot = { root: '/repo', head, fingerprint: 'worktree', entries: [{ status: ' M', paths: ['a'] }] };
  const commit = 'c'.repeat(40);
  const target = { remote: input.remote, ref: input.ref, fingerprint: 'target', base: head, commits: [commit] };
  const evidence = [{ id: commit, metadata: 'existing commit', patch: 'existing change' }];
  const changes = { staged: Buffer.from(''), unstaged: Buffer.from('change'), untracked: [] };
  let disclosed = false, reviewed = false, validated = false, finalized = false;
  const trusted = { ...provider,
    authorizeEvidence: async payload => { assert.equal(payload.worktree, changes); assert.deepEqual(payload.commits, evidence); disclosed = true; return true; },
    review: async (_snapshot, actualTarget, _signal, fingerprint, commits, actualChanges, actualTree) => {
      assert.equal(disclosed, true); assert.deepEqual(actualTarget, target); assert.deepEqual(commits, evidence);
      assert.deepEqual(actualChanges, changes); assert.equal(actualTree, tree); reviewed = true;
      return { status: 'passed', findings: [], reviewedFingerprint: fingerprint };
    },
  };
  const prepare = options => prepareCommit({ ...options, guardGit: async () => ({ baseline: true }),
    inspectSession: async () => snapshot,
    inspectTarget: async () => target,
    reviewChanges: (root, remote, ref, review, extra) => reviewPushSnapshot(root, remote, ref, review, { ...extra,
      inspect: async () => snapshot, inspectTarget: async () => target, prepareTree: async () => tree,
      collectCommitEvidence: async () => evidence, collectWorktreeEvidence: async () => changes, collectPreparedEvidence: async () => Buffer.from('prepared'),
    }),
    validate: async (actual, commands) => { assert.equal(reviewed, true); validated = true; return { fingerprint: actual.fingerprint, count: commands.length }; },
  });
  const result = await runWorkflow(api(trusted), { ...input, noPush: false }, { sessionKey: 's' }, { prepare,
    inspectCommitPaths: async (_snapshot, actualTarget) => { assert.equal(actualTarget, target); return ['existing-file']; },
    finalize: async ({ prepared, push }) => { assert.equal(validated, true); assert.equal(prepared.tree, tree); assert.equal(push, true); finalized = true; return { simulated: true }; },
  });
  assert.deepEqual(result, { simulated: true, validation: { count: 1, status: 'passed' } });
  assert.equal(finalized, true);
});

test('credential-sensitive evidence denied by the provider never reaches review or finalization', async () => {
  const head = 'a'.repeat(40), tree = 'b'.repeat(40);
  const snapshot = { root: '/repo', head, fingerprint: 'worktree', entries: [{ status: ' M', paths: ['a'] }] };
  const target = { remote: input.remote, ref: input.ref, fingerprint: 'target', base: head, commits: [] };
  const changes = { staged: Buffer.from(''), unstaged: Buffer.from('fixture-credential'), untracked: [] };
  let reviewed = false, finalized = false, checked = false;
  const trusted = { ...provider,
    authorizeEvidence: async payload => { checked = true; return !payload.worktree.unstaged.includes('fixture-credential'); },
    review: async () => { reviewed = true; throw Error('unexpected review'); },
  };
  const prepare = options => prepareCommit({ ...options, guardGit: async () => ({ baseline: true }), inspectSession: async () => snapshot,
    reviewChanges: (root, remote, ref, review, extra) => reviewPushSnapshot(root, remote, ref, review, { ...extra,
      inspect: async () => snapshot, inspectTarget: async () => target, prepareTree: async () => tree,
      collectCommitEvidence: async () => [], collectWorktreeEvidence: async () => changes, collectPreparedEvidence: async () => Buffer.from('prepared'),
    }),
  });
  await assert.rejects(runWorkflow(api(trusted), input, { sessionKey: 's' }, { prepare,
    finalize: async () => { finalized = true; },
  }), /disclosure not authorized/);
  assert.equal(checked, true);
  assert.equal(reviewed, false);
  assert.equal(finalized, false);
});

test('requires complete versioned trusted provider before preparation', async () => {
  let called = false;
  await assert.rejects(runWorkflow(api({ ...provider, review: undefined }), input, { sessionKey: 's' }, { prepare: async () => { called = true; } }), /provider unavailable/);
  await assert.rejects(runWorkflow({ services: { get: () => ({ version: 2, implementation: provider }) } }, input, { sessionKey: 's' }), /provider unavailable/);
  assert.equal(called, false);
});
