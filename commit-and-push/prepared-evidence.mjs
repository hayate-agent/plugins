import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function git(root, args, signal) {
  try {
    return (await exec('git', args, { cwd: root, signal, encoding: 'buffer', maxBuffer: 20_000_000 })).stdout;
  } catch {
    // Git diagnostics may contain sensitive repository data.
    throw new Error('Unable to collect prepared tree evidence');
  }
}

// A clean filter or attributes can change what Git stages. Raw worktree diffs
// alone therefore cannot show the reviewer the actual prepared commit tree.
export async function collectPreparedEvidence(snapshot, tree, { run = git, signal } = {}) {
  if (!snapshot || typeof snapshot.root !== 'string' || !snapshot.root ||
      !oid.test(snapshot.head ?? '') || !oid.test(tree ?? '') || tree.length !== snapshot.head.length) {
    throw new Error('Invalid prepared tree evidence input');
  }
  if (signal?.aborted) throw new Error('Prepared tree evidence collection interrupted');
  const patch = await run(snapshot.root, ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-color', snapshot.head, tree, '--'], signal);
  if (!Buffer.isBuffer(patch)) throw new Error('Invalid prepared tree evidence');
  if (signal?.aborted) throw new Error('Prepared tree evidence collection interrupted');
  return patch;
}
