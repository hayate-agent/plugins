import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectCommitPaths } from './commit-paths.mjs';
import { protectedPathPolicy } from './protected-paths.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = 'a'.repeat(40), first = 'b'.repeat(40), second = 'c'.repeat(40);
test('checks paths in every unpushed commit, including names removed later', async () => {
  const calls = [];
  const paths = await inspectCommitPaths({ root: '/repo' }, { base, commits: [first, second] }, { run: async (_root, args) => {
    calls.push(args);
    return Buffer.from(args.at(-1) === first ? 'private/key\0old-name\0' : 'old-name\0new-name\0');
  } });
  assert.deepEqual(paths, ['private/key', 'old-name', 'new-name']);
  assert.ok(calls.every(args => args.includes('--no-renames') && args.includes('--first-parent')));
  assert.equal(protectedPathPolicy(['private'])(paths), false);
});
test('real root and merge commit output contains only repository paths, never commit IDs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'commit-paths-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' } }).trim();
  const commit = name => {
    writeFileSync(join(root, name), name); git('add', '--', name);
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', name);
    return git('rev-parse', 'HEAD');
  };
  try {
    git('init', '-q', '-b', 'main');
    const initial = commit('root-file');
    git('checkout', '-qb', 'side'); commit('side-file');
    git('checkout', '-q', 'main'); commit('main-file');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'merge', '--no-ff', '-qm', 'merge', 'side');
    const head = git('rev-parse', 'HEAD');
    assert.deepEqual(await inspectCommitPaths({ root, head }, { base: null, commits: [initial] }), ['root-file']);
    assert.deepEqual((await inspectCommitPaths({ root, head }, { base: initial, commits: [head] })).sort(), ['main-file', 'side-file']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('rejects invalid and unrepresentable commit paths', async () => {
  await assert.rejects(inspectCommitPaths({ root: '/repo' }, { base, commits: ['invalid'] }), /Invalid/);
  await assert.rejects(inspectCommitPaths({ root: '/repo' }, { base, commits: [first] }, { run: async () => Buffer.from([255, 0]) }), /encoding/);
  await assert.rejects(inspectCommitPaths({ root: '/repo' }, { base, commits: [first] }, { run: async () => Buffer.from('unterminated') }), /output/);
});
