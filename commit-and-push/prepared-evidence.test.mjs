import test from 'node:test';
import assert from 'node:assert/strict';
import { collectPreparedEvidence } from './prepared-evidence.mjs';

const snapshot = { root: '/repo', head: 'a'.repeat(40) };
const tree = 'b'.repeat(40);

test('collects binary-safe actual prepared tree diff rather than worktree bytes', async () => {
  const patch = Buffer.from([0, 255, 1]);
  const result = await collectPreparedEvidence(snapshot, tree, { run: async (root, args) => {
    assert.equal(root, snapshot.root);
    assert.deepEqual(args, ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-color', snapshot.head, tree, '--']);
    return patch;
  } });
  assert.equal(result, patch);
});

test('rejects invalid object ids and nonbinary output', async () => {
  await assert.rejects(collectPreparedEvidence(snapshot, 'bad'), /Invalid/);
  await assert.rejects(collectPreparedEvidence(snapshot, tree, { run: async () => 'text' }), /Invalid/);
});
