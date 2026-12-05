import test from 'node:test';
import assert from 'node:assert/strict';
import { createReviewerAdapter } from './reviewer-adapter.mjs';

const args = () => [{ root: '/repo' }, { commits: ['abc'], remote: 'origin', ref: 'refs/heads/main' }, undefined, 'fingerprint', [{ id: 'abc', metadata: 'm', patch: 'p' }], { staged: Buffer.from('stage'), unstaged: Buffer.from('unstage'), untracked: [] }, 'tree', Buffer.from('prepared')];
const pass = fingerprint => ({ status: 'passed', findings: [], reviewedFingerprint: fingerprint });

test('passes complete push evidence to the independent backend', async () => {
  const input = args(); let seen;
  const review = createReviewerAdapter(async p => { seen = p; return pass(p.fingerprint); });
  assert.deepEqual(await review(...input), pass('fingerprint'));
  assert.equal(seen.target.ref, 'refs/heads/main');
  assert.equal(seen.commits[0].patch, 'p');
  assert.equal(seen.worktree.staged.toString(), 'stage');
  assert.equal(seen.tree, 'tree');
  assert.equal(seen.preparedEvidence.toString(), 'prepared');
});
test('rejects mismatched evidence and mismatched or failed receipts', async () => {
  assert.throws(() => createReviewerAdapter(null));
  const bad = args(); bad[4] = [];
  const review = createReviewerAdapter(async () => pass('wrong'));
  await assert.rejects(review(...bad), /Invalid complete/);
  const missingPrepared = args(); missingPrepared.pop();
  await assert.rejects(review(...missingPrepared), /Invalid complete/);
  await assert.rejects(review(...args()), /did not pass/);
  await assert.rejects(createReviewerAdapter(async () => ({ status: 'blocked' }))(...args()), /did not pass/);
});
test('rejects backend mutation without mutating workflow evidence', async () => {
  const input = args();
  const review = createReviewerAdapter(async p => { p.worktree.staged[0] = 0; return pass(p.fingerprint); });
  await assert.rejects(review(...input), /changed/);
  assert.equal(input[5].staged.toString(), 'stage');
});
test('rejects prepared tree diff mutation without modifying the workflow copy', async () => {
  const input = args();
  const review = createReviewerAdapter(async p => { p.preparedEvidence[0] ^= 1; return pass(p.fingerprint); });
  await assert.rejects(review(...input), /changed/);
  assert.equal(input[7].toString(), 'prepared');
});
test('cancellation after review never produces a pass', async () => {
  const controller = new AbortController(); const input = args(); input[2] = controller.signal;
  await assert.rejects(createReviewerAdapter(async p => { controller.abort(); return pass(p.fingerprint); })(...input), /did not pass/);
});
