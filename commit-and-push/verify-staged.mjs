import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function git(root, args, signal) {
  try {
    const { stdout } = await exec('git', args, { cwd: root, signal, encoding: 'utf8', maxBuffer: 1024 * 1024 });
    return stdout;
  } catch {
    throw new Error('Unable to verify staged tree');
  }
}

// expectedTree must be independently computed from the exact reviewed content,
// never read from the index after staging or accepted from model tool input.
// write-tree may write Git objects but does not alter the index or create a commit.
export async function verifyStagedTree(prepared, expectedTree, { run = git, signal } = {}) {
  const root = prepared?.snapshot?.root;
  const head = prepared?.snapshot?.head;
  if (typeof root !== 'string' || !root || !oid.test(head ?? '') ||
      !oid.test(expectedTree ?? '') || head.length !== expectedTree.length) {
    throw new Error('Invalid reviewed staged tree verification input');
  }
  const command = (...args) => run(root, args, signal);
  if ((await command('rev-parse', '--verify', 'HEAD')).trim() !== head) return false;
  if ((await command('write-tree')).trim() !== expectedTree) return false;
  return (await command('rev-parse', '--verify', 'HEAD')).trim() === head;
}
