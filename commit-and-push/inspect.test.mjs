import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspectChanges, parseStatus } from './inspect.mjs';

test('parses NUL-delimited renames and untracked paths', () => {
  assert.deepEqual(parseStatus(Buffer.from('R  new name\0old name\0?? new\nfile\0')), [
    { status: 'R ', paths: ['new name', 'old name'] },
    { status: '??', paths: ['new\nfile'] },
  ]);
  assert.throws(() => parseStatus(Buffer.from('R  dest\0')));
});

test('rejects invalid UTF-8 paths and unterminated status instead of changing path identities', () => {
  assert.throws(() => parseStatus(Buffer.from([0x3f, 0x3f, 0x20, 0xff, 0])), /encoding/);
  assert.throws(() => parseStatus(Buffer.from('?? incomplete')), /Malformed/);
  assert.deepEqual(parseStatus(Buffer.alloc(0)), []);
});

test('does not expose underlying Git errors through the inspection API', async () => {
  const missing = path.join(os.tmpdir(), `hayate-missing-${process.pid}-${Date.now()}`, 'secret-path');
  await assert.rejects(inspectChanges(missing), error => {
    assert.equal(error.message, 'Unable to inspect worktree');
    assert.equal(error.cause, undefined);
    assert.equal(String(error).includes(missing), false);
    return true;
  });
});

test('does not read untracked files through an intermediate symlink outside the worktree', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hayate-inspect-root-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'hayate-inspect-outside-'));
  try {
    await writeFile(path.join(outside, 'file'), 'outside');
    await symlink(outside, path.join(root, 'link'));
    const git = async (_cwd, args) => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return Buffer.from(root);
      if (args[0] === 'symbolic-ref') return Buffer.from('feature');
      if (args[0] === 'rev-parse') return Buffer.from('abc');
      if (args[0] === 'status') return Buffer.from('?? link/file\0');
      return Buffer.alloc(0);
    };
    await assert.rejects(inspectChanges(root, { git }), /outside worktree/);
  } finally { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test('fingerprint captures untracked bytes and index and worktree changes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hayate-inspect-'));
  try {
    await writeFile(path.join(root, 'new'), 'first');
    let staged = '';
    let unstaged = '';
    let index = 'initial-index';
    let branch = 'feature';
    const git = async (_cwd, args) => {
      const key = args.join(' ');
      if (key === 'rev-parse --show-toplevel') return Buffer.from(root);
      if (key === 'symbolic-ref --quiet --short HEAD') return Buffer.from(branch);
      if (key === 'rev-parse --verify HEAD') return Buffer.from('abc');
      if (key === 'status --porcelain=v1 -z --untracked-files=all') return Buffer.from('?? new\0');
      if (key === 'ls-files --stage -z') return Buffer.from(index);
      if (key === 'diff --cached --binary --no-ext-diff --no-textconv HEAD --') return Buffer.from(staged);
      if (key === 'diff --binary --no-ext-diff --no-textconv --') return Buffer.from(unstaged);
      throw new Error(`unexpected command ${key}`);
    };
    const first = await inspectChanges(root, { git });
    assert.equal(first.branch, 'feature');
    branch = 'feat/new';
    const switched = await inspectChanges(root, { git });
    assert.notEqual(first.fingerprint, switched.fingerprint);
    assert.equal(first.contentFingerprint, switched.contentFingerprint);
    await writeFile(path.join(root, 'new'), 'second');
    const second = await inspectChanges(root, { git });
    assert.notEqual(switched.fingerprint, second.fingerprint);
    assert.notEqual(switched.contentFingerprint, second.contentFingerprint);
    // These can cancel in a combined diff against HEAD, but the index and
    // worktree are independently relevant to the commit workflow.
    staged = 'staged-change';
    unstaged = 'reverse-change';
    const separated = await inspectChanges(root, { git });
    staged = 'different-staged-change';
    unstaged = 'different-reverse-change';
    const changed = await inspectChanges(root, { git });
    assert.notEqual(separated.fingerprint, changed.fingerprint);
    assert.notEqual(separated.contentFingerprint, changed.contentFingerprint);
    index = 'different-index';
    const indexChanged = await inspectChanges(root, { git });
    assert.notEqual(changed.fingerprint, indexChanged.fingerprint);
    assert.notEqual(changed.contentFingerprint, indexChanged.contentFingerprint);
  } finally { await rm(root, { recursive: true, force: true }); }
});
