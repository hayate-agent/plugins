import test from 'node:test';
import assert from 'node:assert/strict';
import { serialize, deserialize } from 'node:v8';
import { reviewPushSnapshot } from './push-review.mjs';

const tree = 'b'.repeat(40);
const snapshot = { root: '/repo', head: 'a'.repeat(40), fingerprint: 'worktree', entries: [{ status: ' M', paths: ['a'] }] };
const target = { fingerprint: 'composite', remote: 'origin', ref: 'refs/heads/main', base: 'base', commits: ['existing'] };
const passed = { status: 'passed', findings: [] };
const evidence = [{ id: 'existing', metadata: 'metadata', patch: 'patch' }];
const worktreeEvidence = { staged: Buffer.from('staged'), unstaged: Buffer.from('unstaged'), untracked: [] };
const options = overrides => ({ paths: ['a'], authorizeEvidence: async () => true, prepareTree: async () => tree, inspect: async () => snapshot, inspectTarget: async () => target, collectWorktreeEvidence: async () => worktreeEvidence, collectPreparedEvidence: async () => Buffer.from('prepared patch'), collectCommitEvidence: async (s, t) => { assert.equal(s, snapshot); assert.equal(t, target); return evidence; }, ...overrides });

test('passes exact worktree and existing push range to reviewer and returns both', async () => {
  let reviewedFingerprint;
  const result = await reviewPushSnapshot('/repo', 'origin', 'refs/heads/main', async (worktree, actualTarget, _signal, fingerprint, commits, changes, reviewedTree, preparedPatch) => {
    assert.equal(reviewedTree, tree);
    assert.equal(preparedPatch.toString(), 'prepared patch');
    assert.equal(commits, evidence);
    assert.equal(changes, worktreeEvidence);
    assert.equal(worktree.fingerprint, 'worktree');
    assert.deepEqual(actualTarget, target);
    assert.match(fingerprint, /^[a-f0-9]{64}$/);
    reviewedFingerprint = fingerprint;
    return { ...passed, reviewedFingerprint: fingerprint };
  }, options());
  assert.deepEqual(result, { snapshot, target, tree, review: { ...passed, reviewedFingerprint } });
});

test('never discloses review evidence without trusted policy approval', async () => {
  let called = false;
  const reviewer = async () => { called = true; throw new Error('must not run'); };
  await assert.rejects(reviewPushSnapshot('/repo', 'origin', 'refs/heads/main', reviewer, options({ authorizeEvidence: undefined })), /disclosure policy/);
  await assert.rejects(reviewPushSnapshot('/repo', 'origin', 'refs/heads/main', reviewer, options({ authorizeEvidence: async payload => {
    assert.equal(payload.commits, evidence);
    assert.equal(payload.worktree, worktreeEvidence);
    return false;
  } })), /disclosure not authorized/);
  assert.equal(called, false);
});

test('disclosure policy sees the exact reviewer payload schema', async () => {
  let authorized;
  await reviewPushSnapshot('/repo', 'origin', 'refs/heads/main', async (s, t, _signal, fingerprint, commits, worktree, actualTree, preparedEvidence) => {
    assert.deepEqual(authorized, { snapshot: s, target: t, fingerprint, commits, worktree, tree: actualTree, preparedEvidence });
    return { ...passed, reviewedFingerprint: fingerprint };
  }, options({ authorizeEvidence: async payload => { authorized = deserialize(serialize(payload)); return true; } }));
});

test('credential policy can deny each evidence source before reviewer receives it', async () => {
  const marker = 'fixture-sensitive-token';
  const cases = [
    { commits: [{ ...evidence[0], metadata: marker }], changes: worktreeEvidence },
    { commits: [{ ...evidence[0], patch: marker }], changes: worktreeEvidence },
    { commits: evidence, changes: { ...worktreeEvidence, staged: Buffer.from(marker) } },
    { commits: evidence, changes: { ...worktreeEvidence, unstaged: Buffer.from(marker) } },
    { commits: evidence, changes: { ...worktreeEvidence, untracked: [{ path: 'a', content: Buffer.from(marker) }] } },
    { commits: evidence, changes: worktreeEvidence, prepared: Buffer.from(marker) },
  ];
  for (const { commits, changes, prepared = Buffer.from('safe') } of cases) {
    let reviewed = false;
    await assert.rejects(reviewPushSnapshot('/repo', 'origin', 'refs/heads/main', async () => { reviewed = true; }, options({
      collectCommitEvidence: async () => commits,
      collectWorktreeEvidence: async () => changes,
      collectPreparedEvidence: async () => prepared,
      authorizeEvidence: async payload => !JSON.stringify(payload).includes(marker) &&
        !Buffer.concat([payload.preparedEvidence, payload.worktree.staged, payload.worktree.unstaged,
          ...payload.worktree.untracked.map(item => item.content)]).includes(marker),
    })), /disclosure not authorized/);
    assert.equal(reviewed, false);
  }
});

test('rejects disclosure policy mutations before sending evidence to review', async () => {
  for (const mutate of [
    payload => { payload.worktree.staged[0] ^= 1; },
    payload => { payload.preparedEvidence[0] ^= 1; },
    payload => { payload.commits[0].patch = 'different'; },
    payload => { payload.target.ref = 'refs/heads/other'; },
  ]) {
    const localEvidence = [{ ...evidence[0] }];
    const localWorktree = { ...worktreeEvidence, staged: Buffer.from('staged') };
    const localTarget = { ...target };
    let called = false;
    await assert.rejects(reviewPushSnapshot('/repo', 'origin', 'refs/heads/main', async () => { called = true; }, options({
      inspectTarget: async () => localTarget,
      collectCommitEvidence: async () => localEvidence,
      collectWorktreeEvidence: async () => localWorktree,
      authorizeEvidence: async payload => { mutate(payload); return true; },
    })), /evidence changed/);
    assert.equal(called, false);
  }
});

test('rejects review receipt when reviewer mutates evidence', async () => {
  const localWorktree = { ...worktreeEvidence, staged: Buffer.from('staged') };
  await assert.rejects(reviewPushSnapshot('/repo', 'origin', 'refs/heads/main',
    async (_snapshot, _target, _signal, fingerprint, _commits, changes) => {
      changes.staged[0] ^= 1;
      return { ...passed, reviewedFingerprint: fingerprint };
    }, options({ collectWorktreeEvidence: async () => localWorktree })), /evidence changed during review/);
});

test('does not expose disclosure policy or reviewer exceptions', async () => {
  const secret = 'sensitive-review-payload';
  await assert.rejects(reviewPushSnapshot('/repo', 'origin', 'refs/heads/main', async () => ({}),
    options({ authorizeEvidence: async () => { throw new Error(secret); } })),
    error => /policy failed/.test(error.message) && !error.message.includes(secret) && !error.cause);
  await assert.rejects(reviewPushSnapshot('/repo', 'origin', 'refs/heads/main', async () => { throw new Error(secret); }, options()),
    error => /review failed/.test(error.message) && !error.message.includes(secret) && !error.cause);
});

test('rejects a target changed during review and never trusts a bare PASS', async () => {
  let count = 0;
  await assert.rejects(reviewPushSnapshot('/repo', 'origin', 'refs/heads/main', async (_s, _t, _signal, fingerprint) => ({ ...passed, reviewedFingerprint: fingerprint }),
    options({ collectCommitEvidence: async () => evidence, inspectTarget: async () => ({ ...target, fingerprint: ++count === 1 ? 'before' : 'after' }) })), /changed/);
  await assert.rejects(reviewPushSnapshot('/repo', 'origin', 'refs/heads/main', async () => 'PASS', options()), /Review evidence/);
  await assert.rejects(reviewPushSnapshot('/repo', 'origin', 'refs/heads/main', async () => ({ ...passed, reviewedFingerprint: 'stale' }), options()), /Review evidence/);
  await assert.rejects(reviewPushSnapshot('/repo', 'origin', 'refs/heads/main', async () => passed,
    options({ inspectTarget: async () => ({ ...target, fingerprint: '' }) })), /Invalid target/);
});

test('rejects a tree changed during review', async () => {
  let count = 0;
  await assert.rejects(reviewPushSnapshot('/repo', 'origin', 'refs/heads/main',
    async (_s, _t, _signal, fingerprint) => ({ ...passed, reviewedFingerprint: fingerprint }),
    options({ prepareTree: async () => ++count === 1 ? tree : 'c'.repeat(40) })), /changed/);
});

test('rejects a target changed while collecting commit evidence', async () => {
  let changed = false;
  await assert.rejects(reviewPushSnapshot('/repo', 'origin', 'refs/heads/main',
    async (_s, _t, _signal, fingerprint) => ({ ...passed, reviewedFingerprint: fingerprint }),
    options({
      inspectTarget: async () => changed ? { ...target, fingerprint: 'changed' } : target,
      collectCommitEvidence: async () => { changed = true; return evidence; },
    })), /changed/);
});

test('rejects incomplete or mismatched commit evidence before review', async () => {
  for (const bad of [[], [{ ...evidence[0], id: 'other' }], [{ id: 'existing', metadata: 'm' }]]) {
    let called = false;
    await assert.rejects(reviewPushSnapshot('/repo', 'origin', 'refs/heads/main', async () => { called = true; },
      options({ collectCommitEvidence: async () => bad })), /does not cover/);
    assert.equal(called, false);
  }
});

test('does not call reviewer if commit evidence collection fails', async () => {
  let called = false;
  await assert.rejects(reviewPushSnapshot('/repo', 'origin', 'refs/heads/main', async () => { called = true; },
    options({ collectCommitEvidence: async () => { throw Error('cannot collect'); } })), /cannot collect/);
  assert.equal(called, false);
});
