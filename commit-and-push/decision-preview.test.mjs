import test from 'node:test';
import assert from 'node:assert/strict';
import { previewDecision } from './decision-preview.mjs';
import { fingerprintReviewState } from './push-review.mjs';

const head = 'a'.repeat(40), tree = 'b'.repeat(40);
const snapshot = { root: '/repo', head, fingerprint: 'worktree', entries: [{ status: ' M', paths: ['a'] }] };
const target = { fingerprint: 'target', commits: [head] };
const args = { sessionKey: 's', paths: ['a'], remote: 'origin', ref: 'refs/heads/feature/topic' };
function deps(overrides = {}) {
  return { inspect: async () => snapshot, guard: async () => {}, target: async () => target, tree: async () => tree, commitPaths: async () => ['historic'], ...overrides };
}

test('preview binds the same state as review without granting a decision', async () => {
  const result = await previewDecision(args, deps());
  assert.equal(result.fingerprint, fingerprintReviewState(snapshot, target, tree));
  assert.deepEqual(result.paths, ['a']);
  assert.deepEqual(result.commitPaths, ['historic']);
  assert.equal('authorized' in result, false);
});

test('protected branch preview requires the exact feature target before review', async () => {
  const protectedSnapshot = { ...snapshot, branch: 'main' };
  let calls = 0;
  const d = deps({ inspect: async () => protectedSnapshot, target: async (_snapshot, _remote, ref) => { calls++; assert.equal(ref, 'refs/heads/feat/topic'); return target; } });
  await assert.rejects(previewDecision({ ...args, ref: 'refs/heads/main' }, d), /reviewed feature-branch target/);
  assert.equal(calls, 0);
  const result = await previewDecision({ ...args, ref: 'refs/heads/feat/topic' }, d);
  assert.equal(result.ref, 'refs/heads/feat/topic');
  assert.equal(calls, 2);
});

test('commit-only preview needs no remote and is bound to the local operation', async () => {
  const d = deps(); delete d.target;
  const result = await previewDecision({ ...args, noPush: true }, d);
  assert.deepEqual(result.commits, []);
  assert.notEqual(result.targetFingerprint, target.fingerprint);
});

test('preview rejects worktree and target drift and unselected changes', async () => {
  let n = 0;
  await assert.rejects(previewDecision(args, deps({ inspect: async () => ++n === 1 ? snapshot : { ...snapshot, fingerprint: 'changed' } })), /Worktree changed/);
  n = 0;
  await assert.rejects(previewDecision(args, deps({ target: async () => ++n === 1 ? target : { ...target, fingerprint: 'changed' } })), /target changed/);
  await assert.rejects(previewDecision({ ...args, paths: ['other'] }, deps()), /outside explicit path/);
});
