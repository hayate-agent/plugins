import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareCommit } from './prepare.mjs';

const tree = 'b'.repeat(40);
const snapshot = { root: '/repo', head: 'a'.repeat(40), fingerprint: 'one', entries: [{ status: ' M', paths: ['a'] }] };
const target = { remote: 'origin', ref: 'refs/heads/feature/topic', fingerprint: 'target', commits: ['existing'] };
const args = () => ({ sessionKey: 's', paths: ['a'], remote: target.remote, ref: target.ref, inspectSession: async () => snapshot,
  authorizeControl: async (root, session) => root === '/repo' && session === 's',
  authorizePaths: async () => true,
  reviewChanges: async () => ({ snapshot, target, tree, review: { status: 'passed', findings: [] } }),
  validationCommands: [{ file: 'npm', args: ['test'], timeoutMs: 1000 }],
  validate: async (actual, commands) => ({ fingerprint: actual.fingerprint, count: commands.length }),
  inspectTarget: async () => target, guardGit: async () => ({ config: 'baseline' }) });

test('commit-only preparation binds review to local state without remote inspection', async () => {
  const options = args();
  options.noPush = true;
  options.inspectTarget = async () => { throw Error('remote must not be used'); };
  options.reviewChanges = async (_root, remote, ref, _review, reviewOptions) => ({
    snapshot, target: await reviewOptions.inspectTarget(snapshot, remote, ref), tree, review: { status: 'passed', findings: [] },
  });
  const result = await prepareCommit(options);
  assert.equal(result.target.mode, 'commit-only');
  assert.deepEqual(result.target.commits, []);
});

test('retains the zero-check result for an empty validation plan', async () => {
  const prepared = await prepareCommit({ ...args(), validationCommands: [] });
  assert.deepEqual(prepared.validation, { fingerprint: 'one', count: 0 });
});

test('guards preparation before review and rechecks after validation', async () => {
  let calls = 0;
  const options = args();
  options.guardGit = async (_root, expected) => {
    calls++;
    if (calls > 1) assert.deepEqual(expected, { baseline: true });
    if (calls === 2) throw new Error('config changed');
    return { baseline: true };
  };
  await assert.rejects(prepareCommit(options), /config changed/);
  assert.equal(calls, 2);
});

test('prepares only explicit controlled unchanged reviewed changes', async () => {
  const prepared = await prepareCommit(args());
  assert.deepEqual(prepared.paths, ['a']);
  assert.deepEqual(prepared.target, target);
  assert.deepEqual(prepared.validation, { fingerprint: 'one', count: 1 });
  await assert.rejects(prepareCommit({ ...args(), authorizeControl: undefined }), /verifier/);
  await assert.rejects(prepareCommit({ ...args(), authorizeControl: async () => false }), /not controlled/);
  await assert.rejects(prepareCommit({ ...args(), paths: ['foreign'] }), /outside/);
  let reviewed = false;
  await assert.rejects(prepareCommit({ ...args(), authorizePaths: async () => false, reviewChanges: async () => { reviewed = true; } }), /Protected path/);
  assert.equal(reviewed, false);
  await assert.rejects(prepareCommit({ ...args(), reviewChanges: async () => ({ snapshot: { ...snapshot, fingerprint: 'two' } }) }), /changed/);
  await assert.rejects(prepareCommit({ ...args(), reviewChanges: async () => ({ snapshot }) }), /invalid push target/);
  await assert.rejects(prepareCommit({ ...args(), reviewChanges: async () => ({ snapshot, target: { ...target, remote: 'other' } }) }), /invalid push target/);
});

test('captures validation configuration before asynchronous review', async () => {
  const options = args();
  const configured = options.validationCommands;
  options.reviewChanges = async () => {
    configured[0].args[0] = 'other';
    configured.push({ file: 'npm', args: ['run', 'other'], timeoutMs: 1000 });
    return { snapshot, target, tree, review: { status: 'passed', findings: [] } };
  };
  options.validate = async (actual, plan) => {
    assert.deepEqual(plan, [{ file: 'npm', args: ['test'], timeoutMs: 1000 }]);
    return { fingerprint: actual.fingerprint, count: plan.length };
  };
  const prepared = await prepareCommit(options);
  assert.equal(prepared.validation.count, 1);
});

test('rejects a push target changed during validation', async () => {
  let validated = false;
  await assert.rejects(prepareCommit({ ...args(),
    validate: async () => { validated = true; return { fingerprint: 'one', count: 1 }; },
    inspectTarget: async (actual, remote, ref) => {
      assert.equal(validated, true);
      assert.equal(actual, snapshot);
      assert.equal(remote, target.remote);
      assert.equal(ref, target.ref);
      return { ...target, fingerprint: 'new-target' };
    },
  }), /Push target changed during validation/);
});

test('requires validation of precisely the reviewed snapshot', async () => {
  await assert.rejects(prepareCommit({ ...args(), validate: async () => ({ fingerprint: 'other', count: 1 }) }), /Validation did not verify/);
  await assert.rejects(prepareCommit({ ...args(), validate: async () => ({ fingerprint: 'one', count: 0 }) }), /Validation did not verify/);
  const twoCommands = [...args().validationCommands, { file: 'npm', args: ['run', 'typecheck'], timeoutMs: 1000 }];
  await assert.rejects(prepareCommit({ ...args(), validationCommands: twoCommands, validate: async () => ({ fingerprint: 'one', count: 1 }) }), /all configured commands/);
  await assert.rejects(prepareCommit({ ...args(), validationCommands: undefined, validate: async () => ({ fingerprint: 'one', count: 0 }) }), /Configured validation commands/);
  await assert.rejects(prepareCommit({ ...args(), validate: async () => { throw new Error('validation failed'); } }), /validation failed/);
});
