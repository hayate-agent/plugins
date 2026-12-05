import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { prepareReviewTree } from './prepared-tree.mjs';

const head = 'a'.repeat(40), tree = 'b'.repeat(40);
test('prepares from a private index and rechecks snapshot without modifying original index', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'prepared-tree-'));
  try {
    await writeFile(path.join(root, 'index'), 'original');
    const snapshot = { root, head, fingerprint: 'fingerprint', entries: [{ status: ' M', paths: ['a'] }] };
    const calls = [];
    const run = async (_root, args, index) => {
      calls.push({ args, index });
      if (args[0] === 'rev-parse') return 'index\n';
      assert.notEqual(index, path.join(root, 'index'));
      if (args[0] === '--literal-pathspecs') { await writeFile(index, 'changed'); return ''; }
      return tree;
    };
    assert.equal(await prepareReviewTree(snapshot, ['a'], { run, inspect: async () => snapshot }), tree);
    assert.equal(await readFile(path.join(root, 'index'), 'utf8'), 'original');
    assert.deepEqual(calls[1].args, ['--literal-pathspecs', 'add', '-A', '--', 'a']);
    await assert.rejects(readFile(calls[1].index));
    let count = 0;
    await assert.rejects(prepareReviewTree(snapshot, ['a'], { run, inspect: async () => ++count === 1 ? snapshot : { ...snapshot, fingerprint: 'changed' } }), /changed/);
    assert.equal(await readFile(path.join(root, 'index'), 'utf8'), 'original');
  } finally { await rm(root, { recursive: true, force: true }); }
});
