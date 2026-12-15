import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { automation } from '../automation/engine.mjs';
import { feed, forgejo } from '../automation/providers.mjs';
import plugin from '../automation/plugin.mjs';

const secret = async () => 'a'.repeat(48);
const binding = {
  id: 'notes',
  project: 'project1',
  identity: 'lead',
  provider: 'feed',
  allow: ['import'],
  origin: 'https://example.test',
  reader: 'reader',
  webhook: 'hook',
};
const config = { database: ':memory:', bindings: [binding] };
const state = { controller: 'lead', cards: [] };
const bytes = Buffer.from('{"source":"notes"}');
const headers = {
  'x-project-signature': createHmac('sha256', await secret())
    .update(bytes)
    .digest('hex'),
};

test('no automatic installation; settings bounded by project and capability', async () => {
  assert.equal(plugin.apiVersion, 1);
  const engine = automation({ ...config, providers: new Map([['feed', feed({ secret })]]) });
  assert.deepEqual(engine.settings('project2'), []);
  assert.throws(() => engine.settings('project2', { id: 'notes', rules: ['import'] }));
  assert.throws(() => engine.settings('project1', { id: 'notes', rules: ['merge'] }));
  assert.equal(await engine.webhook('notes', headers, bytes), 409);
  assert.equal(await engine.webhook('notes', {}, bytes), 403);
  assert.equal(await engine.webhook('notes', headers, Buffer.from('{}')), 403);
  assert.equal(await engine.webhook('notes', headers, Buffer.alloc(262145)), 403);
  await engine.stop();
});

test('authenticated delivery, duplicate suppression across restart, retry and revocation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'events-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let n = 0,
    now = 1,
    paused = false;
  const log = [];
  const provider = feed({
    secret,
    request: async () => {
      if (++n === 2) throw Error('private data');
      return { items: [{ url: 'https://example.test/1', title: 'Document' }] };
    },
  });
  const open = () =>
    automation({
      ...config,
      database: join(dir, 'inbox'),
      providers: new Map([['feed', provider]]),
      now: () => now,
      board: async (project, actor, action, args) => {
        assert.equal(project, 'project1');
        assert.equal(actor, 'lead');
        if (action === 'board.read') return { ...state, paused };
        log.push([action, args]);
      },
    });
  let e = open();
  e.settings('project1', { id: 'notes', rules: ['import'] });
  await e.flush();
  assert.equal(n, 1);
  assert.equal(await e.webhook('notes', headers, bytes), 202);
  await e.flush();
  assert.equal(n, 2);
  await e.stop();
  e = open();
  await e.webhook('notes', headers, bytes);
  await e.flush();
  assert.equal(n, 2);
  now += 11000;
  await e.flush();
  assert.equal(n, 3);
  assert.equal(log.length, 2);
  assert.equal(log[0][0], 'board.ingest');
  assert.ok(!JSON.stringify(e.settings('project1')).includes('private data'));
  paused = true;
  e.settings('project1', { id: 'notes', refresh: true });
  await e.flush();
  assert.equal(n, 3);
  e.settings('project1', { id: 'notes', rules: [] });
  paused = false;
  now += 20000;
  await e.flush();
  assert.equal(n, 3);
  await e.stop();
});

const sha = 'a'.repeat(40),
  base = 'b'.repeat(40),
  repo = 'org/repo';
const route = {
  ...binding,
  provider: 'forgejo',
  repo,
  base: 'main',
  actor: 'hayate-merge-test',
  guard: 'pre-receive-v2',
  credential: 'bot',
  policyCredential: 'policy',
  reviewers: ['lead'],
  allow: ['import', 'evidence', 'merge'],
};
async function scenario(opts = {}) {
  const s = {
    ...state,
    cards: [
      {
        managed: true,
        id: 'card',
        key: 'A',
        lane: 'review',
        source: 'https://example.test/org/repo/issues/1',
      },
    ],
  };
  const pr = {
    id: 123,
    number: 8,
    title: 'A: feature',
    body: 'Closes #1',
    state: 'open',
    merged: false,
    mergeable: true,
    user: { id: 42 },
    base: { ref: 'main', sha: base, repo: { full_name: repo } },
    head: { sha, repo: { full_name: repo } },
  };
  const writes = [];
  let reads = 0;
  const request = async (b, cred, path, body) => {
    if (body) {
      assert.equal(cred, 'bot');
      writes.push(body);
      pr.merged = true;
      pr.state = 'closed';
      return true;
    }
    if (path === 'user') return { login: route.actor, is_admin: false };
    path = path.slice(('repos/' + repo + '/').length);
    if (path.startsWith('branch_protections/')) {
      assert.equal(cred, 'policy');
      return {
        enable_approvals_whitelist: true,
        approvals_whitelist_username: ['lead'],
        rule_name: 'main',
        apply_to_admins: true,
        enable_push: false,
        enable_status_check: true,
        status_check_contexts: ['CI'],
        block_on_rejected_reviews: true,
        required_approvals: 1,
        dismiss_stale_approvals: !opts.weak,
      };
    }
    if (path.includes('page=2')) return [];
    if (path.startsWith('pulls?')) return [pr];
    if (path === 'pulls/8') return structuredClone(pr);
    if (path.startsWith('pulls/8/reviews'))
      return [
        {
          id: 1,
          state: 'APPROVED',
          commit_id: opts.stale ? base : sha,
          user: { id: opts.self ? 42 : 99, login: opts.wrong ? 'other' : 'lead' },
          official: true,
        },
      ];
    if (path.startsWith('commits/'))
      return {
        sha,
        state: opts.red ? 'failure' : 'success',
        statuses: [{ context: 'CI', status: 'success' }],
      };
    if (path.startsWith('issues/8/comments')) return [];
    throw Error(path);
  };
  const provider = forgejo({ secret, request });
  const ctx = {
    binding: route,
    state: s,
    allowed: (k) => k !== 'import',
    audit: () => {},
    invoke: async (action, args) => {
      if (action === 'read') return { ...s, paused: opts.pause && ++reads > 1 };
      if (action === 'evidence') s.cards[0].evidence = args;
    },
  };
  if (opts.weak || opts.pause)
    await assert.rejects(provider.handle(ctx), opts.weak ? /rules insufficient/ : /Changed/);
  else await provider.handle(ctx);
  return { writes, card: s.cards[0] };
}

test('guarded merge uses fresh head, exact base, formal independent approval and CI', async () => {
  const { writes, card } = await scenario();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].MergeTitleField, `Hayate-v2 123 main ${base} ${sha}`);
  assert.equal(card.evidence.state, 'merged');
  for (const field of ['stale', 'red', 'self', 'wrong', 'weak', 'pause'])
    assert.equal((await scenario({ [field]: true })).writes.length, 0, field);
});
