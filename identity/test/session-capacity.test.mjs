import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import plugin, { SESSION_PRUNE_INTERVAL_MS } from '../index.mjs';
import { passwordRecord } from '../service.mjs';

const audience = 'https://agent.example';
const password = 'fixture-password-long';
const hash = token => createHash('sha256').update(token).digest('hex');

async function activate(home, foregroundWork = work => Promise.resolve().then(work)) {
  const services = new Map(), stops = [];
  await plugin.activate({ home, foregroundWork, onStop: fn => stops.push(fn),
    registerService: (name, version, implementation) => services.set(name, implementation) });
  return { identity: services.get('identity'), stop: () => stops[0]() };
}

test('new authentication at the former session cap preserves every valid session across restart', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'identity-session-capacity-'));
  let run;
  t.after(async () => { try { await run?.stop(); } finally { await rm(home, { recursive: true, force: true }); } });
  const account = { username: 'admin', password: await passwordRecord(password) };
  const accountFile = path.join(home, 'identity/account.json');
  await writeFile(path.join(home, 'identity.json'), JSON.stringify(account), { mode: 0o600 });
  await mkdir(path.dirname(accountFile), { mode: 0o700 });
  const tokens = Array.from({ length: 256 }, (_, i) => Buffer.alloc(32, i).toString('base64url'));
  const expiresAt = Date.now() + 86400000;
  const sessions = tokens.map(token => ({ hash: hash(token), audience, expiresAt, principal: 'operator' }));
  await writeFile(accountFile, JSON.stringify({ version: 1, account, sessions }), { mode: 0o600 });
  const persisted = () => readFile(accountFile, 'utf8');
  const context = { audience, client: 'fixture' };

  run = await activate(home);
  await assert.rejects(run.identity.login('admin', 'incorrect', context), { status: 401 });
  assert.deepEqual(JSON.parse(await persisted()).sessions, sessions);
  const next = await run.identity.login('admin', password, context);
  assert.ok(run.identity.authenticate(next.token, audience));
  const saved = await persisted();
  assert.equal(JSON.parse(saved).sessions.length, 257);
  assert.ok(!saved.includes(next.token), 'only hashes are persisted');
  await run.stop();
  run = undefined;

  run = await activate(home);
  for (const token of tokens) assert.deepEqual(run.identity.authenticate(token, audience), { principal: 'operator', expiresAt });
  assert.ok(run.identity.authenticate(next.token, audience));
  const afterRestart = await run.identity.login('admin', password, context);
  assert.ok(run.identity.authenticate(afterRestart.token, audience));
  await run.identity.renew(next.token, audience);
  assert.equal(JSON.parse(await persisted()).sessions.length, 258, 'renewal does not create a second token');
  await run.identity.revoke(next.token, audience);
  assert.equal(run.identity.authenticate(next.token, audience), null);
  assert.equal(JSON.parse(await persisted()).sessions.length, 257);
  assert.ok(run.identity.authenticate(tokens[0], audience));
  assert.ok(run.identity.authenticate(afterRestart.token, audience));
});

test('activation and idle maintenance durably remove expired sessions without touching valid ones', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1000 });
  const home = await mkdtemp(path.join(os.tmpdir(), 'identity-session-prune-'));
  let run;
  t.after(async () => { try { await run?.stop(); } finally { await rm(home, { recursive: true, force: true }); } });
  const account = { username: 'admin', password: await passwordRecord(password) };
  const accountFile = path.join(home, 'identity/account.json');
  await writeFile(path.join(home, 'identity.json'), JSON.stringify(account), { mode: 0o600 });
  await mkdir(path.dirname(accountFile), { mode: 0o700 });
  const tokens = ['a', 'b', 'c'].map(value => value.repeat(43));
  const sessions = [1000, 1001, 1000 + 2 * SESSION_PRUNE_INTERVAL_MS + 1].map((expiresAt, i) => ({
    hash: hash(tokens[i]), audience, expiresAt, principal: 'operator',
  }));
  await writeFile(accountFile, JSON.stringify({ version: 1, account, sessions }), { mode: 0o600 });
  const saved = async () => JSON.parse(await readFile(accountFile, 'utf8')).sessions;
  const maintenance = [];
  run = await activate(home, work => { const task = Promise.resolve().then(work); maintenance.push(task); return task; });
  assert.deepEqual(await saved(), sessions.slice(1));
  t.mock.timers.tick(1);
  assert.equal(run.identity.authenticate(tokens[1], audience), null, 'expiry denies use even before cleanup');
  t.mock.timers.tick(SESSION_PRUNE_INTERVAL_MS - 1);
  assert.equal(maintenance.length, 1);
  await maintenance[0];
  assert.deepEqual(await saved(), sessions.slice(2));
  assert.ok(run.identity.authenticate(tokens[2], audience));
  await run.stop();
  run = undefined;
  t.mock.timers.tick(SESSION_PRUNE_INTERVAL_MS);
  assert.equal(maintenance.length, 1, 'stop cancels maintenance');
});
