import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, rename, symlink, appendFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { assertLocalGitConfigSafe } from './git-config-guard.mjs';

test('Git control guard detects local rewrites and changes without disclosing values', async () => {
  const root = await mkdtemp(join(tmpdir(), 'git-guard-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  try {
    git('init', '-q');
    const baseline = await assertLocalGitConfigSafe(root);
    git('config', 'user.name', 'test');
    await assert.rejects(assertLocalGitConfigSafe(root, baseline), /changed after preparation/);
    git('config', 'url.https://example.invalid/.pushInsteadOf', 'secret-value');
    await assert.rejects(assertLocalGitConfigSafe(root), error => /Unsafe local Git configuration/.test(error.message) && !error.message.includes('secret-value'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Git control guard rejects injected configuration and SSH commands without exposing their values', async () => {
  const root = await mkdtemp(join(tmpdir(), 'git-guard-env-'));
  const names = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_SSH_COMMAND', 'GIT_SSH'];
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    for (const name of names) {
      process.env[name] = name === 'GIT_CONFIG_COUNT' ? '1' : 'secret-value';
      await assert.rejects(assertLocalGitConfigSafe(root), error => /Unsafe Git environment/.test(error.message) && !error.message.includes('secret-value'));
      if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name];
    }
  } finally {
    for (const name of names) if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name];
    await rm(root, { recursive: true, force: true });
  }
});

test('Git control guard fingerprints symlink target contents and rejects dangling targets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'git-guard-link-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    const config = join(root, '.git', 'config');
    const target = join(root, '.git', 'actual-config');
    await rename(config, target);
    await symlink('actual-config', config);
    const baseline = await assertLocalGitConfigSafe(root);
    await appendFile(target, '\n[user]\n  name = changed\n');
    await assert.rejects(assertLocalGitConfigSafe(root, baseline), /changed after preparation/);
    await unlink(target);
    await assert.rejects(assertLocalGitConfigSafe(root));
  } finally { await rm(root, { recursive: true, force: true }); }
});
