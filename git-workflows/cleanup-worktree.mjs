import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import path from 'node:path';

const exec = promisify(execFile);

// Called only after forge merge verification. `repository` is a surviving
// worktree, and `worktree` is the caller's explicitly controlled worktree.
// Injection allows testing without removing any real worktree.
export function createWorktreeCleanup({ run = exec, resolve = realpath } = {}) {
  return async function cleanup({ repository, worktree }, { signal } = {}) {
    if (!path.isAbsolute(repository || '') || !path.isAbsolute(worktree || '')) throw Error('Absolute repository and controlled worktree paths are required');
    const [repo, target] = await Promise.all([resolve(repository), resolve(worktree)]);
    if (repo === target || repo.startsWith(target + path.sep)) throw Error('Repository must be outside the worktree to remove');
    const git = async (args) => (await run('git', ['-C', repo, ...args], { signal, maxBuffer: 8 * 1024 * 1024 })).stdout;
    // porcelain -z avoids ambiguity from newlines and escaped paths.
    const list = await git(['worktree', 'list', '--porcelain', '-z']);
    const entries = list.split('\0\0').filter(Boolean).map(block => block.split('\0'));
    const paths = entries.map(fields => fields.find(field => field.startsWith('worktree '))?.slice(9));
    if (!paths[0]) throw Error('Cannot determine main worktree');
    const main = await resolve(paths[0]);
    if (target === main) throw Error('Refusing to remove main worktree');
    const matches = [];
    for (const candidate of paths.slice(1)) {
      if (candidate && await resolve(candidate) === target) matches.push(candidate);
    }
    if (matches.length !== 1) throw Error('Controlled worktree is not uniquely registered');
    // Include ignored files: git worktree remove can otherwise discard them.
    const status = await git(['-C', target, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching']);
    if (status.length) throw Error('Worktree has tracked, untracked or ignored changes; preserved');
    // Never force. Git makes the final cleanliness and lock checks.
    await git(['worktree', 'remove', '--', target]);
    return { removed: true, worktree: target };
  };
}
