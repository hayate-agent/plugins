import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectPushTarget } from './target.mjs';

const a = 'a'.repeat(40), b = 'b'.repeat(40), c = 'c'.repeat(40);
const snapshot = { root: '/repo', head: c, fingerprint: 'worktree' };
function runner({ url = 'https://user:secret@example.test/repo', base = a, commits = [b, c], changeUrl = false, changeFetch = false, changeBase = false } = {}) {
  let urls = 0, fetches = 0, advertisements = 0;
  return async (_cwd, args) => {
    switch (args[0]) {
      case 'check-ref-format': return '';
      case 'remote': return `${url}${args.includes('--push') ? (changeUrl && ++urls > 1 ? '-changed' : '') : (changeFetch && ++fetches > 1 ? '-changed' : '')}\n`;
      case 'ls-remote': return `${changeBase && ++advertisements > 1 ? b : base}\trefs/heads/main\n`;
      case 'merge-base': return '';
      case 'rev-list': return `${commits.join('\n')}\n`;
      default: throw new Error('unexpected command');
    }
  };
}
const inspect = (run, snap = snapshot, remote = 'origin', ref = 'refs/heads/main') =>
  inspectPushTarget(snap, remote, ref, { run });

test('binds state, advertised base, existing commits, target and private URL without exposing it', async () => {
  const result = await inspect(runner());
  assert.deepEqual(result.commits, [b, c]);
  assert.equal(result.base, a);
  assert.ok(!JSON.stringify(result).includes('secret'));
  for (const other of [
    await inspect(runner(), { ...snapshot, fingerprint: 'changed' }),
    await inspect(runner({ base: b })),
    await inspect(runner({ commits: [c] })),
    await inspect(runner({ url: 'https://elsewhere.test/repo' })),
    await inspect(runner(), snapshot, 'other'),
  ]) assert.notEqual(result.fingerprint, other.fingerprint);
});

test('empty remote reviews all reachable commits and detects branch appearance', async () => {
  const calls = [];
  let advertisements = 0;
  const run = async (_root, args) => {
    calls.push(args);
    if (args[0] === 'check-ref-format') return '';
    if (args[0] === 'remote') return 'https://example.test/repo\n';
    if (args[0] === 'ls-remote') { advertisements++; return ''; }
    if (args[0] === 'rev-list') return `${a}\n${b}\n${c}\n`;
    throw new Error('unexpected command');
  };
  const target = await inspect(run);
  assert.equal(target.base, null);
  assert.deepEqual(target.commits, [a, b, c]);
  assert.deepEqual(calls.find(args => args[0] === 'rev-list'), ['rev-list', '--reverse', '--topo-order', c]);
  assert.equal(advertisements, 4);
  let count = 0;
  await assert.rejects(inspect(async (root, args) => args[0] === 'ls-remote' && args.length === 4 && ++count === 2
    ? `${a}\trefs/heads/main\n` : run(root, args)), /Remote branch changed/);
});

test('new branch uses default merge base and binds remote ref evidence', async () => {
  const calls = [];
  const makeRun = (remoteOid = a, change = false) => {
    let listings = 0;
    return async (_root, args) => {
      calls.push(args);
      if (args[0] === 'check-ref-format') return '';
      if (args[0] === 'remote') return 'https://example.test/repo\n';
      if (args[0] === 'ls-remote') {
        if (args.length === 4) return '';
        return `${change && ++listings === 2 ? b : remoteOid}\trefs/heads/other\n`;
      }
      if (args[0] === 'rev-parse') return `${a}\n`;
      if (args[0] === 'merge-base') return `${a}\n`;
      if (args[0] === 'rev-list') return `${b}\n${c}\n`;
      throw new Error('unexpected command');
    };
  };
  const target = await inspect(makeRun());
  assert.deepEqual(target.commits, [b, c]);
  assert.deepEqual(calls.find(args => args[0] === 'rev-list'), ['rev-list', '--reverse', '--topo-order', `${a}..${c}`]);
  assert.notEqual(target.fingerprint, (await inspect(makeRun(b))).fingerprint);
  await assert.rejects(inspect(makeRun(a, true)), /Remote refs changed/);
});

test('new branch detects default-branch boundary changes during inspection', async () => {
  let reads = 0;
  const run = async (_root, args) => {
    if (args[0] === 'check-ref-format') return '';
    if (args[0] === 'remote') return 'https://example.test/repo\n';
    if (args[0] === 'ls-remote') return args.length === 4 ? '' : `${a}\trefs/heads/main\n${b}\trefs/heads/other\n`;
    if (args[0] === 'rev-parse') return `${++reads === 1 ? a : b}\n`;
    if (args[0] === 'merge-base') return `${a}\n`;
    if (args[0] === 'rev-list') return `${b}\n${c}\n`;
    throw new Error('unexpected command');
  };
  await assert.rejects(inspect(run), /Default branch changed/);
});

test('real Git reviews other-branch commits and ignores unavailable unrelated objects', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'target-test-'));
  const remote = join(dir, 'remote'), local = join(dir, 'local');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (cwd, content) => {
    writeFileSync(join(cwd, 'file'), content);
    git(cwd, 'add', 'file');
    git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', content);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  try {
    git(dir, 'init', '-b', 'main', remote);
    const shared = commit(remote, 'shared');
    git(remote, 'checkout', '-b', 'other');
    const first = commit(remote, 'other branch commit');
    git(remote, 'checkout', 'main');
    git(dir, 'clone', '--local', remote, local);
    git(local, 'checkout', '-b', 'new', 'origin/other');
    const head = commit(local, 'second');
    const snap = { root: local, head, fingerprint: 'state' };
    const result = await inspectPushTarget(snap, 'origin', 'refs/heads/new');
    assert.deepEqual(result.commits, [first, head]);
    assert.ok(!result.commits.includes(shared));
    // Forged/local-ahead tracking HEAD must not hide either unpushed commit.
    git(local, 'update-ref', 'refs/remotes/origin/main', head);
    const forged = await inspectPushTarget(snap, 'origin', 'refs/heads/new');
    assert.deepEqual(forged.commits, [shared, first, head]);
    git(local, 'update-ref', 'refs/remotes/origin/main', shared);
    git(remote, 'checkout', '-b', 'unrelated');
    const missing = commit(remote, 'not fetched');
    assert.throws(() => git(local, 'cat-file', '-e', missing));
    const after = await inspectPushTarget(snap, 'origin', 'refs/heads/new');
    assert.deepEqual(after.commits, [first, head]);
    assert.notEqual(after.fingerprint, result.fingerprint);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects malformed or ambiguous target and URL changes', async () => {
  await assert.rejects(inspect(runner(), snapshot, '--upload-pack=bad'), /Invalid/);
  await assert.rejects(inspect(runner(), snapshot, 'origin', 'main'), /Invalid/);
  await assert.rejects(inspect(runner({ base: 'bad' })), /advertisement/);
  await assert.rejects(inspect(runner({ url: 'a\nb' })), /exactly one/);
  await assert.rejects(inspect(runner({ changeUrl: true })), /changed/);
  await assert.rejects(inspect(runner({ changeFetch: true })), /Fetch URL changed/);
  await assert.rejects(inspect(runner({ changeBase: true })), /Remote branch changed/);
  await assert.rejects(inspect(runner({ commits: ['bad'] })), /commit list/);
});
