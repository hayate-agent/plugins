import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function git(cwd, args, signal) {
  try {
    const result = await exec('git', args, { cwd, signal, encoding: 'utf8', maxBuffer: 1024 * 1024 });
    return result.stdout;
  } catch {
    throw new Error('Unable to verify created commit');
  }
}

// expectedTree must be independently established from the complete reviewed
// staged index, not supplied by the tool caller or read from the new commit.
export async function verifyCreatedCommit(prepared, expectedTree, { run = git, signal } = {}) {
  const root = prepared?.snapshot?.root;
  const parent = prepared?.snapshot?.head;
  if (typeof root !== 'string' || !root || !oid.test(parent ?? '') || !oid.test(expectedTree ?? '') || parent.length !== expectedTree.length) {
    throw new Error('Invalid reviewed commit verification input');
  }
  const command = (...args) => run(root, args, signal);
  const head = (await command('rev-parse', '--verify', 'HEAD')).trim();
  if (!oid.test(head) || head.length !== parent.length) throw new Error('Invalid created commit ID');
  const object = await command('cat-file', 'commit', head);
  const headerEnd = object.indexOf('\n\n');
  if (headerEnd < 0) throw new Error('Invalid created commit object');
  const lines = object.slice(0, headerEnd).split('\n');
  const trees = lines.filter(line => line.startsWith('tree '));
  const parents = lines.filter(line => line.startsWith('parent '));
  if (trees.length !== 1 || trees[0] !== `tree ${expectedTree}` || parents.length !== 1 || parents[0] !== `parent ${parent}`) {
    throw new Error('Created commit does not match reviewed tree and parent');
  }
  if ((await command('rev-parse', '--verify', 'HEAD')).trim() !== head) throw new Error('HEAD changed during commit verification');
  return head;
}
