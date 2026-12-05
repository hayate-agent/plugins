import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyStagedTree } from './verify-staged.mjs';

const parent = 'a'.repeat(40), tree = 'b'.repeat(40), other = 'c'.repeat(40);
const prepared = { snapshot: { root: '/repo', head: parent } };
function runner(outputs, calls = []) {
  return async (root, args) => { assert.equal(root, '/repo'); calls.push(args); return outputs.shift(); };
}

test('requires complete staged tree and unchanged parent before and after', async () => {
  const calls = [];
  assert.equal(await verifyStagedTree(prepared, tree, { run: runner([parent, tree, parent], calls) }), true);
  assert.deepEqual(calls, [['rev-parse', '--verify', 'HEAD'], ['write-tree'], ['rev-parse', '--verify', 'HEAD']]);
  assert.equal(await verifyStagedTree(prepared, tree, { run: runner([other]) }), false);
  assert.equal(await verifyStagedTree(prepared, tree, { run: runner([parent, other]) }), false);
  assert.equal(await verifyStagedTree(prepared, tree, { run: runner([parent, tree, other]) }), false);
});

test('rejects invalid reviewed tree without running git', async () => {
  let calls = 0;
  await assert.rejects(verifyStagedTree(prepared, 'bad', { run: async () => { calls++; } }), /Invalid/);
  assert.equal(calls, 0);
});
