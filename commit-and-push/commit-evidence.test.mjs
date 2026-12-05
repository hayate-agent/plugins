import test from 'node:test';
import assert from 'node:assert/strict';
import { collectCommitEvidence } from './commit-evidence.mjs';

const base = 'a'.repeat(40), one = 'b'.repeat(40), two = 'c'.repeat(40);
const snapshot = { root: '/repo' };

test('collects ordered metadata and patches for all inspected unpushed commits', async () => {
  const calls = [];
  const evidence = await collectCommitEvidence(snapshot, { base, commits: [one, two] }, {
    run: async (root, args) => { calls.push([root, args]); return `${args[0]}:${args.at(-1)}`; },
  });
  assert.deepEqual(evidence.map(x => x.id), [one, two]);
  assert.equal(evidence[0].metadata, `show:${one}`);
  assert.equal(evidence[1].patch, `diff-tree:${two}`);
  assert.equal(calls.length, 4);
  assert.ok(calls[1][1].includes('--binary'));
  assert.ok(calls[1][1].includes('--no-ext-diff'));
  assert.ok(calls[1][1].includes('--no-textconv'));
});

test('collects each commit when the destination branch does not exist', async () => {
  const evidence = await collectCommitEvidence({ ...snapshot, head: two }, { base: null, commits: [base, one, two] }, {
    run: async (_root, args) => `${args[0]}:${args.at(-1)}`,
  });
  assert.deepEqual(evidence.map(x => x.id), [base, one, two]);
  assert.equal(evidence[0].patch, `diff-tree:${base}`);
});

test('rejects malformed commit IDs without running Git', async () => {
  let calls = 0;
  await assert.rejects(collectCommitEvidence(snapshot, { base, commits: ['--bad'] }, { run: async () => { calls++; } }), /Invalid/);
  assert.equal(calls, 0);
});

test('honors cancellation before collecting commits', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(collectCommitEvidence(snapshot, { base, commits: [one] }, { signal: controller.signal }), /interrupted/);
});
