import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { collectWorktreeEvidence } from './worktree-evidence.mjs';

test('collects staged, unstaged, binary untracked and symlink contents', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'evidence-'));
  try {
    await writeFile(path.join(root, 'binary'), Buffer.from([0, 255]));
    await symlink('binary', path.join(root, 'link'));
    const calls = [];
    const result = await collectWorktreeEvidence({ root, entries: [
      { status: '??', paths: ['binary'] }, { status: '??', paths: ['link'] },
    ] }, { run: async (_root, args) => { calls.push(args); return Buffer.from(args.includes('--cached') ? 'staged' : 'unstaged'); } });
    assert.equal(result.staged.toString(), 'staged');
    assert.equal(result.unstaged.toString(), 'unstaged');
    assert.deepEqual(result.untracked[0].content, Buffer.from([0, 255]));
    assert.equal(result.untracked[1].kind, 'symlink');
    assert.equal(result.untracked[1].content.toString(), 'binary');
    assert.ok(calls.every(args => args.includes('--no-textconv')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('rejects intermediate symlinks escaping the worktree', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'evidence-escape-'));
  const root = path.join(parent, 'repo');
  const outside = path.join(parent, 'outside');
  const { mkdir } = await import('node:fs/promises');
  try {
    await mkdir(root);
    await mkdir(outside);
    await writeFile(path.join(outside, 'secret'), 'outside');
    await symlink(outside, path.join(root, 'link'));
    await assert.rejects(collectWorktreeEvidence({ root, entries: [{ status: '??', paths: ['link/secret'] }] }, { run: async () => Buffer.alloc(0) }), /outside/);
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test('rejects escaping paths', async () => {
  await assert.rejects(collectWorktreeEvidence({ root: '/repo', entries: [{ status: '??', paths: ['../outside'] }] }, { run: async () => Buffer.alloc(0) }), /outside/);
});
