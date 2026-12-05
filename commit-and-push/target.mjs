import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

// Deliberately discard Git stderr: remote configuration can contain credentials.
async function git(cwd, args, signal) {
  try {
    const result = await exec('git', args, { cwd, signal, encoding: 'utf8', maxBuffer: 20_000_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    return result.stdout;
  } catch {
    throw new Error('Unable to inspect push target');
  }
}

function digest(parts) {
  const h = createHash('sha256');
  for (const part of parts) {
    const b = Buffer.from(part);
    h.update(`${b.length}:`); h.update(b);
  }
  return h.digest('hex');
}

// Commit-only review binds the operation and HEAD without contacting a remote.
export async function inspectCommitOnlyTarget(snapshot, remote, ref) {
  if (!snapshot || !oid.test(snapshot.head ?? '') || typeof snapshot.fingerprint !== 'string' || !snapshot.fingerprint ||
      typeof remote !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote) ||
      typeof ref !== 'string' || !ref.startsWith('refs/heads/') || /[\0\r\n]/.test(ref)) {
    throw new Error('Invalid commit-only target input');
  }
  return { remote, ref, base: snapshot.head, commits: [], mode: 'commit-only',
    fingerprint: digest(['commit-only', snapshot.fingerprint, snapshot.head, remote, ref]) };
}

// Bind review to the actual advertised destination and every existing commit
// the push would carry, rather than only to the current worktree diff. The
// returned fingerprint is not itself review evidence or an authorization.
export async function inspectPushTarget(snapshot, remote, ref, { run = git, signal } = {}) {
  if (!snapshot || typeof snapshot.root !== 'string' || typeof snapshot.fingerprint !== 'string' ||
      !snapshot.fingerprint || !oid.test(snapshot.head ?? '') ||
      typeof remote !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote) ||
      typeof ref !== 'string' || !ref.startsWith('refs/heads/') || /[\0\r\n]/.test(ref)) {
    throw new Error('Invalid push target input');
  }
  const command = (...args) => run(snapshot.root, args, signal);
  await command('check-ref-format', ref);
  const urls = async () => {
    const output = await command('remote', 'get-url', '--push', '--all', remote);
    const lines = output.trimEnd().split('\n');
    if (lines.length !== 1 || !lines[0] || lines[0].includes('\r')) throw new Error('Expected exactly one push URL');
    return lines[0];
  };
  const url = await urls();
  // ls-remote uses the fetch URL, not pushurl; require the same endpoint.
  const fetchUrls = (await command('remote', 'get-url', '--all', remote)).trimEnd().split('\n');
  if (fetchUrls.length !== 1 || fetchUrls[0] !== url) throw new Error('Fetch and push endpoints differ');
  const advertised = (await command('ls-remote', '--refs', remote, ref)).trimEnd();
  let base = null;
  if (advertised) {
    const [value, advertisedRef, extra] = advertised.split('\t');
    if (!oid.test(value ?? '') || advertisedRef !== ref || extra !== undefined) throw new Error('Invalid remote branch advertisement');
    base = value;
    await command('merge-base', '--is-ancestor', base, snapshot.head);
  }
  // Retain the complete advertisement for race detection and fingerprinting,
  // but use only the default branch's merge base as the review boundary.
  const remoteRefs = async () => {
    const output = (await command('ls-remote', '--refs', remote)).trimEnd();
    const lines = output ? output.split('\n') : [];
    for (const line of lines) {
      const [value, name, extra] = line.split('\t');
      if (!oid.test(value ?? '') || !name?.startsWith('refs/') || /[\0\r\n]/.test(name) || extra !== undefined) {
        throw new Error('Invalid remote ref advertisement');
      }
    }
    return lines.sort();
  };
  const refs = base ? null : await remoteRefs();
  const defaultBoundary = async () => {
    try {
      const head = (await command('rev-parse', '--verify', `${remote}/HEAD`)).trim();
      if (!oid.test(head)) throw new Error('Invalid default branch');
      // A local tracking ref is not remote custody. Only exclude history whose
      // boundary is actually advertised by a remote branch in this inspection.
      if (!refs?.some(line => line.startsWith(`${head}\trefs/heads/`))) return null;
      const mergeBase = (await command('merge-base', snapshot.head, head)).trim();
      if (!oid.test(mergeBase)) throw new Error('Invalid merge base');
      return { head, mergeBase };
    } catch {
      // Like Pi, review all reachable commits if no usable default base exists.
      return null;
    }
  };
  const boundary = base ? null : await defaultBoundary();
  const reviewBase = base ?? boundary?.mergeBase;
  const commits = (await command('rev-list', '--reverse', '--topo-order', reviewBase ? `${reviewBase}..${snapshot.head}` : snapshot.head)).trim().split('\n').filter(Boolean);
  if (commits.some(commit => !oid.test(commit))) throw new Error('Invalid commit list');
  if (await urls() !== url) throw new Error('Push URL changed during inspection');
  const finalFetchUrls = (await command('remote', 'get-url', '--all', remote)).trimEnd().split('\n');
  if (finalFetchUrls.length !== 1 || finalFetchUrls[0] !== url) throw new Error('Fetch URL changed during inspection');
  const finalAdvertisement = (await command('ls-remote', '--refs', remote, ref)).trimEnd();
  if (finalAdvertisement !== advertised) throw new Error('Remote branch changed during inspection');
  if (refs && JSON.stringify(await remoteRefs()) !== JSON.stringify(refs)) throw new Error('Remote refs changed during inspection');
  if (refs && JSON.stringify(await defaultBoundary()) !== JSON.stringify(boundary)) throw new Error('Default branch changed during inspection');
  return { remote, ref, base, commits, fingerprint: digest([snapshot.fingerprint, snapshot.head, remote, ref, url, base ?? '', boundary?.head ?? '', boundary?.mergeBase ?? '', ...(refs ?? []), ...commits]) };
}
