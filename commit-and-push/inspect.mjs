import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { lstat, readFile, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';

const exec = promisify(execFile);

async function runGit(cwd, args, signal) {
  try {
    const { stdout } = await exec('git', args, { cwd, signal, encoding: 'buffer', maxBuffer: 20_000_000 });
    return stdout;
  } catch {
    // Git stderr, arguments and the underlying error can expose credentials.
    throw new Error('Unable to inspect worktree');
  }
}

// Porcelain v1 -z uses destination first and a second NUL-delimited source for renames.
export function parseStatus(bytes) {
  if (!Buffer.isBuffer(bytes) || (bytes.length && bytes[bytes.length - 1] !== 0)) throw new Error('Malformed Git status');
  let decoded;
  try { decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error('Unsupported Git status path encoding'); }
  const entries = decoded.split('\0');
  const result = [];
  for (let i = 0; i < entries.length && entries[i]; i++) {
    const item = entries[i];
    if (item.length < 4 || item[2] !== ' ') throw new Error('Malformed Git status');
    const status = item.slice(0, 2);
    const paths = [item.slice(3)];
    if (status.includes('R') || status.includes('C')) {
      if (!entries[++i]) throw new Error('Malformed Git rename status');
      paths.push(entries[i]);
    }
    result.push({ status, paths });
  }
  return result;
}

/** Read-only snapshot for a later review/finalization phase. Never stages or modifies Git. */
export async function inspectChanges(cwd, { signal, git = runGit } = {}) {
  const command = (...args) => git(cwd, args, signal);
  const root = (await command('rev-parse', '--show-toplevel')).toString().trim();
  const branch = (await command('symbolic-ref', '--quiet', '--short', 'HEAD')).toString().trim();
  const head = (await command('rev-parse', '--verify', 'HEAD')).toString().trim();
  const statusBytes = await command('status', '--porcelain=v1', '-z', '--untracked-files=all');
  const entries = parseStatus(statusBytes);
  // Preserve the actual staged object IDs/modes, including unmerged entries.
  const index = await command('ls-files', '--stage', '-z');
  // Capture the index and worktree separately: their changes can cancel out in
  // `git diff HEAD`, yet finalizing either state would produce different effects.
  // Use the same raw diff representation as worktree-evidence.mjs. A
  // configured textconv can otherwise hide changed bytes from the fingerprint.
  const stagedDiff = await command('diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', 'HEAD', '--');
  const unstagedDiff = await command('diff', '--binary', '--no-ext-diff', '--no-textconv', '--');
  const hash = createHash('sha256');
  const contentHash = createHash('sha256');
  function addTo(h, data) { const b = Buffer.isBuffer(data) ? data : Buffer.from(data); h.update(`${b.length}:`); h.update(b); }
  function add(data) { addTo(hash, data); addTo(contentHash, data); }
  add(root); addTo(hash, branch); add(head); add(statusBytes); add(index); add(stagedDiff); add(unstagedDiff);
  for (const entry of entries) {
    if (entry.status !== '??') continue;
    const name = entry.paths[0];
    const file = path.resolve(root, name);
    if (!file.startsWith(`${path.resolve(root)}${path.sep}`)) throw new Error('Untracked path outside worktree');
    // Do not fingerprint data reached through an intermediate symlink outside
    // the worktree. Preserve final symlinks as link text, not their target.
    const realRoot = await realpath(root);
    const realParent = await realpath(path.dirname(file));
    if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${path.sep}`)) throw new Error('Untracked path outside worktree');
    const stat = await lstat(file);
    add(name); add(String(stat.mode));
    if (stat.isSymbolicLink()) add(await readlink(file));
    else if (stat.isFile()) add(await readFile(file));
    else throw new Error(`Unsupported untracked file type: ${name}`);
  }
  return { root, branch, head, entries, fingerprint: hash.digest('hex'), contentFingerprint: contentHash.digest('hex') };
}
