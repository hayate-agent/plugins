import test from 'node:test';
import assert from 'node:assert/strict';
import { finalizeCommit } from './finalize.mjs';
const snapshot = { root: '/repo', branch: 'feature', head: 'a', fingerprint: 'f', entries: [{ status: ' M', paths: ['a'] }] };
const target = { remote: 'upstream', ref: 'refs/heads/destination', base: 'b'.repeat(40), fingerprint: 'target' };
const commit = 'a'.repeat(40);
const make = () => {
  const commands = [];
  return { commands, args: { prepared: { snapshot, target, paths: ['a'], gitConfig: { config: 'baseline' } }, message: 'change',
    inspect: async () => snapshot, inspectTarget: async () => target, authorizeControl: async () => true, verifyStaged: async () => true, verifyCommit: async () => commit,
    guardGit: async () => {}, git: async (root, argv) => { commands.push([root, argv]); } } };
};
test('refuses Git effects when control files change at an effect boundary', async () => {
  for (const failAt of [1, 2, 3, 4, 5]) {
    const { args, commands } = make();
    let calls = 0;
    args.guardGit = async () => { if (++calls === failAt) throw new Error('changed'); };
    await assert.rejects(finalizeCommit(args), error => {
      assert.match(error.message, /changed|verification failed/);
      if (failAt === 3) { assert.equal(error.effect, 'unknown'); assert.equal(error.phase, 'verify-git-config'); }
      return true;
    });
    assert.equal(commands.some(([, argv]) => argv[0] === 'push'), false);
    if (failAt <= 2) assert.equal(commands.length, 0);
    if (failAt === 3) assert.equal(commands.length, 1);
  }
});

test('plans literal staging, commit and branch push through injected Git', async () => {
  const { args, commands } = make();
  assert.deepEqual(await finalizeCommit(args), { committed: true, pushed: true, branch: 'feature' });
  assert.deepEqual(commands.map(x => x[1]), [['--literal-pathspecs', 'add', '-A', '--', 'a'], ['commit', '-m', 'change'], ['push', '--no-force', '--no-mirror', '--no-follow-tags', '--recurse-submodules=no', 'upstream', `${commit}:refs/heads/destination`]]);
});
test('permits a reviewed absent remote branch through injected Git', async () => {
  const { args, commands } = make();
  const absent = { ...target, base: null };
  args.prepared.target = absent;
  args.inspectTarget = async () => absent;
  assert.equal((await finalizeCommit(args)).pushed, true);
  assert.equal(commands.at(-1)[1][0], 'push');
});
test('cannot push using a commit-only review', async () => {
  const { args, commands } = make();
  args.prepared.target = { ...target, mode: 'commit-only' };
  await assert.rejects(finalizeCommit(args), /target/);
  assert.equal(commands.length, 0);
});
test('rejects a missing or invalid reviewed remote base before Git', async () => {
  for (const base of [undefined, 'HEAD', 'bad']) {
    const { args, commands } = make();
    await assert.rejects(finalizeCommit({ ...args, prepared: { ...args.prepared, target: { ...target, base } } }), /target/);
    assert.equal(commands.length, 0);
  }
});
test('rejects stale snapshot or missing control before Git and supports no push', async () => {
  const { args, commands } = make();
  await assert.rejects(finalizeCommit({ ...args, inspect: async () => ({ ...snapshot, fingerprint: 'different' }) }), /changed/);
  await assert.rejects(finalizeCommit({ ...args, authorizeControl: async () => false }), /not controlled/);
  assert.equal(commands.length, 0);
  await finalizeCommit({ ...args, push: false });
  assert.equal(commands.length, 2);
});
test('refuses to commit when the staged index does not match the reviewed content', async () => {
  const { args, commands } = make();
  await assert.rejects(finalizeCommit({ ...args, verifyStaged: async () => false }), error => error.effect === 'unknown' && /Staging completed/.test(error.message));
  assert.deepEqual(commands.map(x => x[1][1]), ['add']);
  await assert.rejects(finalizeCommit({ ...args, verifyStaged: undefined }), /dependency/);
  assert.equal(commands.length, 1);
});
test('reports index effect and hides verifier diagnostics after staging', async () => {
  const { args, commands } = make();
  await assert.rejects(finalizeCommit({ ...args, verifyStaged: async () => { throw new Error('sensitive diagnostic'); } }), error =>
    error.effect === 'unknown' && error.phase === 'verify-staged' && !error.message.includes('sensitive diagnostic'));
  assert.equal(commands.length, 1);
});
test('verifies created commits even without a push', async () => {
  const missing = make();
  await assert.rejects(finalizeCommit({ ...missing.args, push: false, verifyCommit: undefined }), /verifier is required/);
  assert.equal(missing.commands.length, 0);
  const mismatch = make();
  await assert.rejects(finalizeCommit({ ...mismatch.args, push: false, verifyCommit: async () => false }), /Commit created.*push was not attempted/);
  assert.equal(mismatch.commands.length, 2);
});
test('redacts diagnostics when post-commit verification fails', async () => {
  const { args, commands } = make();
  await assert.rejects(finalizeCommit({ ...args, verifyCommit: async () => { throw Error('sensitive-git-diagnostic'); } }), error =>
    /Commit created.*push was not attempted/.test(error.message) && error.cause === undefined && !String(error).includes('sensitive-git-diagnostic'));
  assert.equal(commands.length, 2);
});
test('requires a verified immutable commit before push', async () => {
  const missing = make();
  await assert.rejects(finalizeCommit({ ...missing.args, verifyCommit: undefined }), /verifier is required/);
  assert.equal(missing.commands.length, 0);
  for (const result of [false, 'HEAD', 'b'.repeat(39)]) {
    const attempt = make();
    await assert.rejects(finalizeCommit({ ...attempt.args, verifyCommit: async () => result }), /Commit created.*push was not attempted/);
    assert.equal(attempt.commands.length, 2);
  }
});
test('rejects forged manifests before invoking Git', async () => {
  const { args, commands } = make();
  for (const paths of [['a', 'foreign'], ['../a'], ['foreign'], []]) {
    await assert.rejects(finalizeCommit({ ...args, prepared: { snapshot, paths } }));
  }
  assert.equal(commands.length, 0);
});
test('requires reviewed target and rechecks it before staging and before push', async () => {
  const first = make();
  await assert.rejects(finalizeCommit({ ...first.args, inspectTarget: async () => ({ ...target, fingerprint: 'stale' }) }), /target changed/);
  assert.equal(first.commands.length, 0);
  await assert.rejects(finalizeCommit({ ...first.args, prepared: { snapshot, paths: ['a'], gitConfig: {} } }), /target/);
  let calls = 0;
  await assert.rejects(finalizeCommit({ ...first.args, inspectTarget: async () => ++calls === 1 ? target : { ...target, fingerprint: 'stale' } }), /Commit created.*push was not attempted/);
  assert.deepEqual(first.commands.map(x => x[1][0]), ['--literal-pathspecs', 'commit']);
});
test('does not retry or continue after an uncertain Git effect', async () => {
  const { args } = make(); let count = 0;
  await assert.rejects(finalizeCommit({ ...args, git: async () => { count++; throw Error('sensitive-git-diagnostic'); } }), error =>
    error.phase === 'stage' && error.effect === 'unknown' && error.cause === undefined && !String(error).includes('sensitive-git-diagnostic'));
  assert.equal(count, 1);
});
