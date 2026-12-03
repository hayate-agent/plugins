import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OpenBaoSession, parseSecretRef } from '../../shared/openbao.mjs';
import plugin from '../index.mjs';
import { Identity } from '../../identity/service.mjs';
import { fakeProvider } from '../../shared/test/oidc-provider.mjs';

/** Minimal OpenBao: AppRole/Kubernetes login, renew-self with max TTL, revoke-self, KV v2 reads. */
async function fakeBao({ ttl = 3, maxTtl = 60 } = {}) {
  const state = { ttl, maxTtl, tokens: new Map(), logins: 0, renewals: 0, revoked: [], failRenew: false, failLogin: false, secrets: { 'hayate/oidc/hayate-webui': { 'client-secret': 'first' } }, now: () => Date.now() };
  let next = 0;
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const json = (status, data) => { res.writeHead(status, { 'content-type': 'application/json', connection: 'close' }); res.end(data === undefined ? '' : JSON.stringify(data)); };
    const url = new URL(req.url, 'http://x');
    const token = req.headers['x-vault-token']; const lease = token && state.tokens.get(token);
    const alive = lease && lease.expiresAt > state.now();
    if (req.method === 'POST' && /^\/v1\/auth\/(approle|kubernetes)\/login$/.test(url.pathname)) {
      const input = JSON.parse(body); state.lastLogin = input;
      if (state.failLogin || (input.secret_id !== undefined && input.secret_id !== 'secret-id') || (input.jwt !== undefined && input.jwt !== 'sa-jwt')) return json(400, { errors: ['invalid'] });
      state.logins++; const t = `tok-${++next}`; const now = state.now();
      state.tokens.set(t, { expiresAt: now + state.ttl * 1000, deadline: now + state.maxTtl * 1000 });
      return json(200, { auth: { client_token: t, lease_duration: state.ttl, renewable: true } });
    }
    if (req.method === 'POST' && url.pathname === '/v1/auth/token/renew-self') {
      if (!alive || state.failRenew) return json(403, { errors: ['permission denied'] });
      state.renewals++; const now = state.now();
      const seconds = Math.max(0, Math.min(state.ttl, Math.floor((lease.deadline - now) / 1000)));
      lease.expiresAt = now + seconds * 1000;
      return json(200, { auth: { client_token: token, lease_duration: seconds, renewable: true } });
    }
    if (req.method === 'POST' && url.pathname === '/v1/auth/token/revoke-self') { state.revoked.push(token); state.tokens.delete(token); return json(204); }
    const kv = /^\/v1\/kv\/data\/(.+)$/.exec(url.pathname);
    if (req.method === 'GET' && kv) {
      if (!alive) return json(403, { errors: ['permission denied'] });
      const data = state.secrets[kv[1]]; return data ? json(200, { data: { data } }) : json(404, { errors: [] });
    }
    json(404, {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  state.address = `http://127.0.0.1:${server.address().port}`;
  state.stop = () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); });
  return state;
}

async function credentials(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'openbao-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'role-id'), 'role-id\n', { mode: 0o600 });
  await writeFile(path.join(dir, 'secret-id'), 'secret-id\n', { mode: 0o600 });
  await writeFile(path.join(dir, 'jwt'), 'sa-jwt\n', { mode: 0o600 });
  return { dir, approle: { method: 'approle', roleIdFile: path.join(dir, 'role-id'), secretIdFile: path.join(dir, 'secret-id') } };
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('secret references are validated and contain no value', () => {
  assert.deepEqual(parseSecretRef('openbao:kv/hayate/oidc/hayate-webui#client-secret'), { mount: 'kv', path: 'hayate/oidc/hayate-webui', field: 'client-secret' });
  for (const bad of ['kv/x#y', 'openbao:kv/../sys#y', 'openbao:kv/a', 'openbao:kv/a#', 'openbao:k v/a#b', 'openbao:kv//a#b'])
    assert.throws(() => parseSecretRef(bad), /Invalid OpenBao secret reference/, bad);
  assert.throws(() => new OpenBaoSession({ address: 'http://bao.example', auth: { method: 'approle', roleIdFile: 'a', secretIdFile: 'b' } }), /HTTPS/);
  assert.throws(() => new OpenBaoSession({ address: 'https://bao.example', auth: { method: 'token' } }), /kubernetes or approle/);
});

test('AppRole login reads a secret, renews the token before its lease ends and keeps it valid past the original TTL', async t => {
  const bao = await fakeBao({ ttl: 3, maxTtl: 60 }); t.after(() => bao.stop());
  const { approle } = await credentials(t);
  const session = new OpenBaoSession({ address: bao.address, auth: approle, minimumDelayMs: 50 }); t.after(() => session.stop());
  assert.equal(await session.secret('openbao:kv/hayate/oidc/hayate-webui#client-secret'), 'first');
  assert.equal(bao.logins, 1);
  const first = await session.token();
  await sleep(4500); // longer than the 3 s lease: only a timely renewal keeps the same token alive
  assert.ok(bao.renewals >= 1, 'renewed in time');
  assert.equal(await session.token(), first, 'same token, renewed rather than replaced');
  bao.secrets['hayate/oidc/hayate-webui']['client-secret'] = 'rotated';
  assert.equal(await session.secret('openbao:kv/hayate/oidc/hayate-webui#client-secret'), 'rotated', 'rotation applies on the next read');
  assert.equal(bao.logins, 1, 'no extra login while renewal works');
});

test('when renewal is refused or the max TTL caps the lease, the session logs in again and revokes the old token', async t => {
  const bao = await fakeBao({ ttl: 2, maxTtl: 3 }); t.after(() => bao.stop());
  const { approle } = await credentials(t);
  const session = new OpenBaoSession({ address: bao.address, auth: approle, minimumDelayMs: 50 }); t.after(() => session.stop());
  const first = await session.token();
  await sleep(3800);
  const second = await session.token();
  assert.notEqual(second, first, 'max TTL forced a fresh login');
  assert.ok(bao.revoked.includes(first), 'replaced token revoked');
  bao.failRenew = true;
  await sleep(1700);
  assert.notEqual(await session.token(), second, 'refused renewal forced a fresh login');
  assert.equal(await session.secret('openbao:kv/hayate/oidc/hayate-webui#client-secret'), 'first');
});

test('fails closed: wrong credentials, missing secret or field, and an expired token are never used', async t => {
  const bao = await fakeBao({ ttl: 2 }); t.after(() => bao.stop());
  const { dir, approle } = await credentials(t);
  await writeFile(path.join(dir, 'secret-id'), 'wrong', { mode: 0o600 });
  const session = new OpenBaoSession({ address: bao.address, auth: approle, minimumDelayMs: 50, retryMs: 100000 }); t.after(() => session.stop());
  await assert.rejects(session.secret('openbao:kv/hayate/oidc/hayate-webui#client-secret'), error => !/wrong|secret-id/.test(error.message));
  await writeFile(path.join(dir, 'secret-id'), 'secret-id', { mode: 0o600 });
  await assert.rejects(session.secret('openbao:kv/hayate/oidc/missing#client-secret'), /not found|404/);
  await assert.rejects(session.secret('openbao:kv/hayate/oidc/hayate-webui#other'), /field missing/);
  // The server forgets the token (e.g. revoked out of band) and login fails: no stale token is reused after expiry.
  bao.tokens.clear(); bao.failLogin = true; bao.failRenew = true;
  await sleep(2300);
  assert.equal(session.status().authenticated, false);
  await assert.rejects(session.token());
  bao.failLogin = false;
  assert.ok(await session.token(), 'recovers once login works again');
});

test('Kubernetes login sends the service-account token; stop revokes the token and refuses further use', async t => {
  const bao = await fakeBao(); t.after(() => bao.stop());
  const { dir } = await credentials(t);
  const session = new OpenBaoSession({ address: bao.address, auth: { method: 'kubernetes', role: 'hayate-webui', jwtFile: path.join(dir, 'jwt') } });
  const token = await session.token();
  assert.deepEqual(bao.lastLogin, { role: 'hayate-webui', jwt: 'sa-jwt' });
  await session.stop();
  assert.ok(bao.revoked.includes(token));
  await assert.rejects(session.token(), /stopped/);
});

test('plugin registers the openbao service from openbao.json; identity resolves an openbao: client secret at every token exchange', async t => {
  const bao = await fakeBao({ ttl: 30 }); t.after(() => bao.stop());
  const { dir, approle } = await credentials(t);
  await writeFile(path.join(dir, 'openbao.json'), JSON.stringify({ address: bao.address, auth: approle }), { mode: 0o600 });
  const services = new Map(), stops = [];
  await plugin.activate({ home: dir, registerService: (name, version, implementation) => services.set(name, { version, implementation }), onStop: action => stops.push(action) });
  t.after(async () => { for (const stop of stops) await stop(); });
  const openbao = services.get('openbao').implementation;
  assert.equal(await openbao.secret('openbao:kv/hayate/oidc/hayate-webui#client-secret'), 'first');

  const idp = await fakeProvider({ claims: { email: 'karsten@example.org', email_verified: true } }); t.after(() => idp.stop());
  const audience = 'https://agent.example', redirectUri = audience + '/api/auth/oidc/callback';
  const oidc = { issuer: idp.issuer, clientId: 'hayate', clientSecret: 'openbao:kv/hayate/oidc/hayate-webui#client-secret', operators: { emails: ['karsten@example.org'] } };
  assert.throws(() => new Identity({ oidc }), /Invalid OIDC configuration/, 'an openbao: reference without the service fails closed');
  const identity = new Identity({ oidc, secrets: openbao }); t.after(() => identity.stop());
  const basic = value => 'Basic ' + Buffer.from(`hayate:${value}`).toString('base64');
  const signIn = async () => { const start = await identity.oidcStart({ audience, redirectUri }); const back = idp.authorize(start.url); return identity.oidcComplete({ audience, redirectUri, state: back.state, code: back.code, binding: start.binding }); };
  assert.ok((await signIn()).token);
  assert.equal(idp.tokenRequests.at(-1).authorization, basic('first'));
  bao.secrets['hayate/oidc/hayate-webui']['client-secret'] = 'rotated';
  assert.ok((await signIn()).token);
  assert.equal(idp.tokenRequests.at(-1).authorization, basic('rotated'), 'rotation without restart');
  delete bao.secrets['hayate/oidc/hayate-webui'];
  const start = await identity.oidcStart({ audience, redirectUri }); const back = idp.authorize(start.url);
  await assert.rejects(identity.oidcComplete({ audience, redirectUri, state: back.state, code: back.code, binding: start.binding }), { status: 503 }, 'unavailable secret fails closed');
});
