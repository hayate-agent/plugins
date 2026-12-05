import test from 'node:test';
import assert from 'node:assert/strict';
import { finalizeCommit } from './finalize.mjs';
import { previewDecision } from './decision-preview.mjs';

const head = 'a'.repeat(40);
function fixture(branch = 'main', push = true) {
  const snapshot = { root: '/repo', branch, head, fingerprint: 'reviewed', contentFingerprint: 'content', entries: [{ status: ' M', paths: ['a'] }] };
  const target = { remote: 'origin', ref: 'refs/heads/feat/reviewed', base: null, fingerprint: 'target' };
  const calls = [];
  let current = snapshot;
  const args = { prepared: { snapshot, target, paths: ['a'], gitConfig: {} }, message: 'A change', push,
    inspect: async () => current, inspectTarget: async () => target, authorizeControl: async () => true,
    verifyStaged: async () => true, verifyCommit: async () => head, guardGit: async () => {},
    git: async (_root, argv) => { calls.push(argv); if (argv[0] === 'switch') current = { ...snapshot, branch: argv[2], fingerprint: 'switched' }; } };
  return { args, calls, setCurrent: value => { current = value; } };
}

test('preview target stays bound through feature-branch finalization', async () => {
  const { args, calls } = fixture();
  const snapshot = args.prepared.snapshot;
  const target = { ...args.prepared.target, commits: [head] };
  const preview = await previewDecision({ sessionKey: 's', paths: ['a'], remote: 'origin', ref: target.ref }, {
    inspect: async () => snapshot, guard: async () => {}, target: async () => target,
    tree: async () => 'b'.repeat(40), commitPaths: async () => ['historic'],
  });
  assert.deepEqual(preview.commits, [head]);
  assert.equal(preview.ref, target.ref);
  assert.equal(preview.targetFingerprint, target.fingerprint);
  args.prepared.target = target;
  args.inspectTarget = async (_snapshot, remote, ref) => {
    assert.equal(remote, preview.remote); assert.equal(ref, preview.ref); return target;
  };
  const result = await finalizeCommit(args);
  assert.equal(result.branch, 'feat/reviewed');
  assert.equal(calls.at(-1).at(-1), `${head}:${preview.ref}`);
});

test('protected branches switch to the reviewed target before commit and push', async () => {
  for (const branch of ['main', 'MASTER', 'trunk', 'develop', 'development', 'release/1', 'hotfix/x']) {
    const { args, calls } = fixture(branch);
    const result = await finalizeCommit(args);
    assert.equal(result.branch, 'feat/reviewed');
    assert.deepEqual(calls.map(x => x[0]), ['switch', '--literal-pathspecs', 'commit', 'push']);
    assert.equal(calls[3].at(-1), `${head}:refs/heads/feat/reviewed`);
  }
});

test('commit-only creates a feature branch without inspecting remote', async () => {
  const { args, calls } = fixture('main', false);
  args.inspectTarget = async () => { throw Error('unexpected remote'); };
  const result = await finalizeCommit(args);
  assert.match(result.branch, /^feat\/a-change-[a-f0-9]{16}$/);
  assert.deepEqual(calls.map(x => x[0]), ['switch', '--literal-pathspecs', 'commit']);
});

test('protected push target is refused before effects', async () => {
  const { args, calls } = fixture();
  args.prepared.target.ref = 'refs/heads/main';
  await assert.rejects(finalizeCommit(args), /reviewed feature-branch target/);
  assert.equal(calls.length, 0);
});

test('interrupted switch is uncertain and never retried', async () => {
  const { args, calls } = fixture();
  args.git = async (_root, argv) => { calls.push(argv); throw Error('interrupted'); };
  await assert.rejects(finalizeCommit(args), e => e.phase === 'branch-switch' && e.effect === 'unknown');
  assert.deepEqual(calls.map(x => x[0]), ['switch']);
});

test('changed content after branch creation stops before staging', async () => {
  const { args, calls } = fixture();
  let reads = 0;
  args.inspect = async () => ++reads === 1 ? args.prepared.snapshot : { ...args.prepared.snapshot, branch: 'feat/reviewed', contentFingerprint: 'changed' };
  await assert.rejects(finalizeCommit(args), e => e.phase === 'verify-branch-switch' && e.effect === 'unknown');
  assert.deepEqual(calls.map(x => x[0]), ['switch']);
});

test('normal branches do not switch', async () => {
  const { args, calls } = fixture('topic');
  assert.equal((await finalizeCommit(args)).branch, 'topic');
  assert.deepEqual(calls.map(x => x[0]), ['--literal-pathspecs', 'commit', 'push']);
});
