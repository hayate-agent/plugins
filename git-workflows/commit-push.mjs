import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
const exec = promisify(execFile);

// Explicit path selection avoids committing unrelated unstaged files. Existing
// index contents are rejected rather than being silently included in a commit.
export function createCommitPush({ run = exec } = {}) {
  return async function commitPush(input, { signal } = {}) {
    const { worktree, paths = [], message, remote, branch } = input;
    if (!path.isAbsolute(worktree || '')) throw Error('Absolute worktree path required');
    if (!Array.isArray(paths) || paths.some(p => typeof p !== 'string' || !p || path.isAbsolute(p) || p.split('/').includes('..') || p.startsWith(':'))) throw Error('Paths must be relative literal paths within the worktree');
    if (paths.length && (typeof message !== 'string' || !message.trim())) throw Error('Commit message required');
    if (typeof remote !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote)) throw Error('Explicit remote name required');
    if (typeof branch !== 'string' || !branch || branch.startsWith('-')) throw Error('Explicit branch required');
    const git = async args => (await run('git', ['-C', worktree, ...args], { signal, maxBuffer: 8 * 1024 * 1024 })).stdout;
    const actual = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim();
    if (actual !== branch) throw Error('Current branch differs from requested branch');
    await git(['check-ref-format', '--branch', branch]);
    if ((await git(['diff', '--cached', '--name-only', '-z'])).length) throw Error('Index already contains staged changes');
    if (paths.length) {
      await git(['--literal-pathspecs', 'add', '--', ...paths]);
      if ((await git(['diff', '--cached', '--name-only', '-z'])).length) await git(['commit', '-m', message]);
    }
    const head = (await git(['rev-parse', '--verify', 'HEAD'])).trim();
    if (!/^[a-f0-9]{40,64}$/i.test(head)) throw Error('Invalid HEAD');
    await git(['push', '--', remote, `HEAD:refs/heads/${branch}`]);
    return { head, branch, remote };
  };
}
