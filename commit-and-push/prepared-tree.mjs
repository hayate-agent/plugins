import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, copyFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspectChanges } from './inspect.mjs';
import { selectOwnedChanges } from './selection.mjs';

const exec = promisify(execFile);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function git(root, args, indexFile, signal) {
  try {
    const env = { ...process.env };
    delete env.GIT_INDEX_FILE;
    if (indexFile) env.GIT_INDEX_FILE = indexFile;
    const { stdout } = await exec('git', args, { cwd: root, env, signal, encoding: 'utf8', maxBuffer: 1024 * 1024 });
    return stdout;
  } catch {
    throw new Error('Unable to prepare review tree');
  }
}

// Produces the same tree as staging the selected paths, using a private copy
// of the real index. Git may write objects but the real index is not changed.
// This tree is evidence only; it is not itself a review or authorization.
export async function prepareReviewTree(snapshot, paths, { inspect = inspectChanges, run = git, signal } = {}) {
  if (!snapshot || typeof snapshot.root !== 'string' || !path.isAbsolute(snapshot.root) ||
      typeof snapshot.fingerprint !== 'string' || !snapshot.fingerprint || !oid.test(snapshot.head ?? '')) {
    throw new Error('Invalid review snapshot');
  }
  const selected = selectOwnedChanges(snapshot.entries, paths);
  const check = async () => {
    const current = await inspect(snapshot.root, { signal });
    if (current?.root !== snapshot.root || current?.head !== snapshot.head || current?.fingerprint !== snapshot.fingerprint) {
      throw new Error('Worktree changed while preparing review tree');
    }
  };
  await check();
  const indexPath = (await run(snapshot.root, ['rev-parse', '--git-path', 'index'], undefined, signal)).trim();
  if (!indexPath || indexPath.includes('\0') || indexPath.includes('\n')) throw new Error('Invalid Git index path');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'hayate-review-index-'));
  try {
    const index = path.join(directory, 'index');
    await copyFile(path.resolve(snapshot.root, indexPath), index);
    await run(snapshot.root, ['--literal-pathspecs', 'add', '-A', '--', ...selected], index, signal);
    const tree = (await run(snapshot.root, ['write-tree'], index, signal)).trim();
    if (!oid.test(tree) || tree.length !== snapshot.head.length) throw new Error('Invalid prepared tree');
    await check();
    return tree;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
