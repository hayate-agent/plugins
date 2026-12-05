// Adapted from the PI credentialed Git guard. Never expose config values.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { lstat, readFile, readlink, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

const exec = promisify(execFile);
async function git(cwd, args, signal) {
  try {
    const { stdout } = await exec('git', args, { cwd, signal, maxBuffer: 2_000_000,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_COUNT: '0', GIT_TERMINAL_PROMPT: '0' } });
    return stdout.trim();
  } catch { throw new Error('Unable to inspect local Git control configuration'); }
}
async function fingerprint(path) {
  try {
    const stat = await lstat(path);
    if (stat.isFile()) {
      return { path, kind: 'file', hash: createHash('sha256').update(await readFile(path)).digest('hex') };
    }
    if (stat.isSymbolicLink()) {
      // Git follows symlinks: bind both their identity and target contents.
      // Broken or non-file targets fail closed rather than silently becoming
      // an unchanged pointer whose contents cannot be inspected.
      const link = await readlink(path);
      const target = await realpath(path);
      const bytes = await readFile(path);
      return { path, kind: 'symlink', link, target, hash: createHash('sha256').update(bytes).digest('hex') };
    }
    return { path, kind: stat.isDirectory() ? 'directory' : 'other' };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      // Only a genuinely absent path is missing; a dangling symlink is unsafe.
      try { await lstat(path); } catch (missing) {
        if (missing.code === 'ENOENT' || missing.code === 'ENOTDIR') return { path, kind: 'missing' };
        throw missing;
      }
    }
    throw error;
  }
}
export async function localGitConfigSnapshot(root, signal) {
  const run = (...args) => git(root, args, signal);
  const gitDir = await run('rev-parse', '--absolute-git-dir');
  const commonDir = await run('rev-parse', '--path-format=absolute', '--git-common-dir');
  const path = async name => { const p = await run('rev-parse', '--git-path', name); return isAbsolute(p) ? p : resolve(root, p); };
  const files = await Promise.all([join(root, '.git'), join(gitDir, 'commondir'), await path('config'), await path('config.worktree')].map(fingerprint));
  return { gitDir, commonDir, files };
}
export async function assertLocalGitConfigSafe(root, expected, signal) {
  // The inspection process disables injected config, whereas subsequent Git
  // processes inherit the environment. Reject overrides rather than inspecting
  // one configuration and executing with a different one.
  for (const [key, value] of Object.entries(process.env)) {
    if (value && (/^GIT_CONFIG_(?:PARAMETERS|COUNT|KEY_\d+|VALUE_\d+|GLOBAL|SYSTEM|NOSYSTEM)$/i.test(key) || /^GIT_SSH(?:_COMMAND)?$/i.test(key) || /^GIT_(?:INDEX_FILE|DIR|WORK_TREE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i.test(key))) {
      if (key.toUpperCase() === 'GIT_CONFIG_COUNT' && value === '0') continue;
      throw new Error('Unsafe Git environment configuration');
    }
  }
  const before = await localGitConfigSnapshot(root, signal);
  if (expected && JSON.stringify(before) !== JSON.stringify(expected)) throw new Error('Git control files changed after preparation');
  // --worktree may be unavailable unless worktreeConfig is enabled; local config
  // already covers it in that case. Do not ignore other Git errors.
  const local = await git(root, ['config', '--no-includes', '--local', '--name-only', '--list'], signal);
  let worktree = '';
  try { worktree = await git(root, ['config', '--no-includes', '--worktree', '--name-only', '--list'], signal); }
  catch {
    const enabled = await git(root, ['config', '--no-includes', '--local', '--name-only', '--list'], signal);
    if (enabled.split(/\r?\n/).some(k => k.toLowerCase() === 'extensions.worktreeconfig')) throw new Error('Unable to inspect worktree Git configuration');
  }
  for (const key of `${local}\n${worktree}`.toLowerCase().split(/\r?\n/)) {
    if (key === 'core.sshcommand' || key === 'include.path' || (key.startsWith('includeif.') && key.endsWith('.path')) || (key.startsWith('url.') && (key.endsWith('.insteadof') || key.endsWith('.pushinsteadof')))) throw new Error('Unsafe local Git configuration');
  }
  const after = await localGitConfigSnapshot(root, signal);
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Git control files changed during inspection');
  return after;
}
