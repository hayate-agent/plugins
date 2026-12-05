import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewSnapshot } from './review.mjs';

const snapshot = fingerprint => ({ fingerprint, entries: [{ status: ' M', paths: ['file'] }] });
const passed = async () => ({ status: 'passed', findings: [] });

test('accepts a passing review only for the unchanged snapshot', async () => {
  const result = await reviewSnapshot('/repo', passed, { inspect: async () => snapshot('a') });
  assert.equal(result.snapshot.fingerprint, 'a');
});

test('rejects concurrent edits, malformed output and unresolved P1 findings', async () => {
  let calls = 0;
  await assert.rejects(reviewSnapshot('/repo', passed, { inspect: async () => snapshot(++calls === 1 ? 'a' : 'b') }), /changed during review/);
  await assert.rejects(reviewSnapshot('/repo', async () => ({ status: 'passed' }), { inspect: async () => snapshot('a') }), /valid passing/);
  await assert.rejects(reviewSnapshot('/repo', async () => ({ status: 'passed', findings: [null] }), { inspect: async () => snapshot('a') }), /malformed findings/);
  await assert.rejects(reviewSnapshot('/repo', async () => ({ status: 'passed', findings: [{ priority: 'P1' }] }), { inspect: async () => snapshot('a') }), /unresolved/);
});

test('rejects missing fingerprints rather than treating two missing values as equal', async () => {
  await assert.rejects(reviewSnapshot('/repo', passed, { inspect: async () => ({ entries: [{ status: ' M', paths: ['a'] }] }) }), /Invalid review snapshot/);
  let calls = 0;
  await assert.rejects(reviewSnapshot('/repo', passed, { inspect: async () => ++calls === 1 ? snapshot('a') : {} }), /changed during review/);
});

test('requires evidence for false-positive P0/P1 assessments', async () => {
  const inspect = async () => snapshot('a');
  for (const priority of ['P0', 'P1']) {
    for (const evidence of [undefined, '', '  ']) {
      const review = async () => ({ status: 'passed', findings: [{ priority, disposition: 'false-positive', evidence }] });
      await assert.rejects(reviewSnapshot('/repo', review, { inspect }), /unresolved/);
    }
    const review = async () => ({ status: 'passed', findings: [{ priority, disposition: 'false-positive', evidence: 'Verified against source' }] });
    assert.equal((await reviewSnapshot('/repo', review, { inspect })).snapshot.fingerprint, 'a');
  }
});
