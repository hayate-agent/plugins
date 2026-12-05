import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function git(root, args, signal) {
  try {
    return (await exec('git', args, { cwd: root, signal, encoding: 'buffer', maxBuffer: 20_000_000 })).stdout;
  } catch { throw new Error('Unable to inspect paths in unpushed commits'); }
}

// Examine each first-parent commit, not just the net range: a later deletion
// must not hide a protected path carried by an earlier commit. Disable rename
// detection so both old and new names are checked.
export async function inspectCommitPaths(snapshot, target, { run = git, signal } = {}) {
  if (!snapshot?.root || !Array.isArray(target?.commits) || !(target.base === null ? oid.test(snapshot.head ?? '') : oid.test(target.base ?? '')) ||
      !target.commits.every(id => oid.test(id) && id.length === (target.base ?? snapshot.head).length)) throw new Error('Invalid commit range');
  const paths = new Set();
  for (const id of target.commits) {
    const bytes = await run(snapshot.root, ['diff-tree', '--no-commit-id', '--root', '--first-parent', '-m', '-r', '--name-only', '-z', '--no-renames', '--no-ext-diff', id], signal);
    if (!Buffer.isBuffer(bytes) || (bytes.length && bytes[bytes.length - 1] !== 0)) throw new Error('Invalid commit path output');
    let decoded;
    try { decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new Error('Unsupported commit path encoding'); }
    for (const name of decoded.split('\0').filter(Boolean)) paths.add(name);
  }
  return [...paths];
}
