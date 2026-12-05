import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyCreatedCommit } from './verify-commit.mjs';

const parent = 'a'.repeat(40), tree = 'b'.repeat(40), head = 'c'.repeat(40);
const prepared = { snapshot: { root: '/repo', head: parent } };
function runner(object = `tree ${tree}\nparent ${parent}\nauthor example\n\nmessage`, heads = [head, head]) {
  return async (_cwd, args) => args[0] === 'cat-file' ? object : heads.shift();
}
test('returns only the immutable ID of a commit with the reviewed parent and tree', async () => {
  assert.equal(await verifyCreatedCommit(prepared, tree, { run: runner() }), head);
});
test('rejects altered tree, parent, merge commits and a concurrently changed HEAD', async () => {
  for (const object of [
    `tree ${'d'.repeat(40)}\nparent ${parent}\n\nmessage`,
    `tree ${tree}\nparent ${'d'.repeat(40)}\n\nmessage`,
    `tree ${tree}\nparent ${parent}\nparent ${head}\n\nmessage`,
    `tree ${tree}\nparent ${parent}`,
  ]) await assert.rejects(verifyCreatedCommit(prepared, tree, { run: runner(object) }));
  await assert.rejects(verifyCreatedCommit(prepared, tree, { run: runner(undefined, [head, parent]) }), /HEAD changed/);
});
test('rejects absent or malformed reviewed tree and parent without running git', async () => {
  let calls = 0;
  const run = async () => { calls++; };
  await assert.rejects(verifyCreatedCommit(prepared, 'HEAD', { run }), /Invalid reviewed/);
  await assert.rejects(verifyCreatedCommit({ snapshot: { root: '/repo', head: 'bad' } }, tree, { run }), /Invalid reviewed/);
  assert.equal(calls, 0);
});
