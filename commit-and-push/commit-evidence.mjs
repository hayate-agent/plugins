import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function git(root, args, signal) {
  try {
    const { stdout } = await exec('git', args, { cwd: root, signal, encoding: 'utf8', maxBuffer: 20_000_000 });
    return stdout;
  } catch {
    // Git diagnostics may contain credentials; do not expose them.
    throw new Error('Unable to collect unpushed commit evidence');
  }
}

// Give a trusted reviewer the actual contents, not just IDs, of every commit
// the inspected push would carry. Never accept commit IDs from model input.
export async function collectCommitEvidence(snapshot, target, { run = git, signal } = {}) {
  if (!snapshot || typeof snapshot.root !== 'string' || !snapshot.root ||
      !target || !Array.isArray(target.commits) || !(target.base === null ? oid.test(snapshot.head ?? '') : oid.test(target.base ?? '')) ||
      !target.commits.every(id => oid.test(id) && id.length === (target.base ?? snapshot.head).length)) {
    throw new Error('Invalid inspected commit evidence');
  }
  const evidence = [];
  for (const id of target.commits) {
    if (signal?.aborted) throw new Error('Commit evidence collection interrupted');
    const metadata = await run(snapshot.root, ['show', '-s', '--format=fuller', id], signal);
    const patch = await run(snapshot.root, ['diff-tree', '--root', '--patch', '--binary', '--first-parent', '-m', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=3', id], signal);
    evidence.push({ id, metadata, patch });
  }
  return evidence;
}
