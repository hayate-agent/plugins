import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, readFile, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';

const exec = promisify(execFile);

async function git(root, args, signal) {
  try {
    const { stdout } = await exec('git', args, { cwd: root, signal, encoding: 'buffer', maxBuffer: 20_000_000 });
    return stdout;
  } catch {
    throw new Error('Unable to collect worktree review evidence');
  }
}

// Internal evidence may contain sensitive file contents. Never put it in a tool
// response or log; the eventual integration must apply its credential policy.
export async function collectWorktreeEvidence(snapshot, { run = git, signal } = {}) {
  if (!snapshot || typeof snapshot.root !== 'string' || !path.isAbsolute(snapshot.root) || !Array.isArray(snapshot.entries)) {
    throw new Error('Invalid worktree evidence snapshot');
  }
  const staged = await run(snapshot.root, ['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', 'HEAD', '--'], signal);
  const unstaged = await run(snapshot.root, ['diff', '--binary', '--no-ext-diff', '--no-textconv', '--'], signal);
  const untracked = [];
  for (const entry of snapshot.entries) {
    if (entry.status !== '??') continue;
    if (!Array.isArray(entry.paths) || entry.paths.length !== 1 || typeof entry.paths[0] !== 'string') throw new Error('Invalid untracked path');
    const name = entry.paths[0];
    const root = path.resolve(snapshot.root);
    const file = path.resolve(root, name);
    if (path.isAbsolute(name) || !file.startsWith(`${root}${path.sep}`)) throw new Error('Untracked path outside worktree');
    // Lexical containment alone permits an intermediate symlink to escape.
    // Resolve the parent, but not the final component: a tracked symlink's
    // evidence is its link text, not the contents of its target.
    const realRoot = await realpath(root);
    const realParent = await realpath(path.dirname(file));
    if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${path.sep}`)) throw new Error('Untracked path outside worktree');
    const stat = await lstat(file);
    if (stat.isSymbolicLink()) untracked.push({ path: name, mode: stat.mode, kind: 'symlink', content: Buffer.from(await readlink(file)) });
    else if (stat.isFile()) untracked.push({ path: name, mode: stat.mode, kind: 'file', content: await readFile(file) });
    else throw new Error('Unsupported untracked file type');
  }
  return { staged, unstaged, untracked };
}
