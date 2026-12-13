import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod } from 'node:fs/promises';
import { request } from 'node:https';
import { tlsFixture } from './tls-fixture.mjs';
import { networkOptions } from '../access.mjs';

test('direct TLS authenticates every API, uses secure cookies and refuses CSRF, rebinding and forwarded identity', async t => {
  const f = await tlsFixture(); t.after(() => f.stop());
  for (const route of ['/', '/app.js', '/style.css']) assert.equal((await f.call(route)).status, 404);
  for (const route of ['/api/state', '/api/events', '/api/workspace/state', '/api/workspace/events', '/api/workspace/credentials', '/api/workspace/agents', '/api/workspace/files']) assert.equal((await f.call(route)).status, 401, route);
  assert.equal((await f.call('/api/state', { headers: { 'X-Forwarded-User': 'operator', 'X-Forwarded-Proto': 'https' } })).status, 401);
  assert.equal((await f.call('/api/auth/login', { method: 'POST', body: { username: 'admin', password: f.password }, headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await f.call('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'incorrect' } })).status, 401);
  const login = await f.call('/api/auth/login', { method: 'POST', body: { username: 'admin', password: f.password } });
  assert.equal(login.status, 200); const header = login.headers['set-cookie'][0];
  assert.match(header, /^__Host-hayate_operator=/); assert.match(header, /HttpOnly/); assert.match(header, /Secure/); assert.match(header, /SameSite=Strict/); assert.doesNotMatch(login.text, /token|fixture-password/);
  const Cookie = header.split(';')[0];
  assert.equal((await f.call('/api/state', { headers: { Cookie } })).status, 200);
  assert.equal((await f.call('/api/state', { headers: { Cookie, Host: 'evil.example' } })).status, 403);
  assert.equal((await f.call('/api/chats', { method: 'POST', body: {}, headers: { Cookie } })).status, 201);
  const logout = await f.call('/api/auth/logout', { method: 'POST', body: {}, headers: { Cookie } });
  assert.match(logout.headers['set-cookie'][0], /Max-Age=0/);
  assert.equal((await f.call('/api/state', { headers: { Cookie } })).status, 401);
  assert.equal((await f.call('/api/state', { headers: { Cookie: Cookie + '; ' + Cookie } })).status, 401);
});

test('password re-login replaces its browser cookie without revoking another browser', async t => {
  const f = await tlsFixture(); t.after(() => f.stop());
  const login = (Cookie, password = f.password) => f.call('/api/auth/login', {
    method: 'POST', body: { username: 'admin', password }, headers: { Cookie },
  });
  const cookie = response => { assert.equal(response.status, 200); return response.headers['set-cookie'][0].split(';')[0]; };
  const first = cookie(await login()), other = cookie(await login());
  const status = Cookie => f.call('/api/state', { headers: { Cookie } }).then(r => r.status);
  assert.equal((await login(first, 'incorrect')).status, 401);
  assert.equal(await status(first), 200);
  const next = cookie(await login(first));
  assert.notEqual(next, first, 'successful authentication rotates the token');
  assert.equal(await status(first), 401);
  assert.equal(await status(next), 200);
  assert.equal(await status(other), 200);
});

test('authenticated operator account setup returns an uncached response outside the command ledger', async t => {
  const f = await tlsFixture(); t.after(() => f.stop());
  const url = 'https://gateway.invalid/account?ticket=test-only';
  let calls = 0;
  f.workspace.mcpOAuth = { accountSetup: server => { assert.equal(server, 'hermes'); calls++; return { url }; } };
  const route = '/api/workspace/agents/local/request';
  const body = { capability: 'messages', input: { action: 'mcp-oauth', operation: 'account-setup', server: 'hermes' } };
  const login = await f.call('/api/auth/login', { method: 'POST', body: { username: 'admin', password: f.password } });
  const Cookie = login.headers['set-cookie'][0].split(';')[0];
  const rejected = await f.call(route, { method: 'POST', headers: { Cookie }, body: { ...body, opId: 'account-setup-test-1' } });
  assert.equal(rejected.status, 400);
  assert.equal(calls, 0);
  const response = await f.call(route, { method: 'POST', headers: { Cookie }, body });
  assert.equal(response.status, 200);
  assert.match(response.headers['cache-control'], /no-store/);
  assert.deepEqual(JSON.parse(response.text), { url });
  assert.equal(calls, 1);
  const hermes = { capability: 'messages', input: { action: 'hermes-mcp-server', operation: 'setup' } };
  const hermesRoute = '/api/workspace/agents/hermes-test/request';
  const unauthenticated = await f.call(hermesRoute, { method: 'POST', body: hermes });
  assert.equal(unauthenticated.status, 401);
  const durable = await f.call(hermesRoute, { method: 'POST', headers: { Cookie }, body: { ...hermes, opId: 'hermes-account-test-1' } });
  assert.equal(durable.status, 400);
  assert.equal(JSON.parse(durable.text).executed, false);
});

test('logout revokes already-open legacy and workspace SSE connections', async t => {
  const f = await tlsFixture(); t.after(() => f.stop());
  const login = await f.call('/api/auth/login', { method: 'POST', body: { username: 'admin', password: f.password } });
  const Cookie = login.headers['set-cookie'][0].split(';')[0];
  // Wrap the end promises so awaiting the first data does not assimilate them.
  const streams = ['/api/events', '/api/workspace/events'].map(route => new Promise((resolve, reject) => {
    const req = request(f.origin + route, { rejectUnauthorized: false, family: 4, headers: { Cookie } }, res => {
      assert.equal(res.statusCode, 200);
      const ended = new Promise(done => res.once('end', done));
      res.once('data', () => resolve({ ended })); res.resume();
    }); req.on('error', reject); req.end();
  }));
  const opened = await Promise.all(streams);
  await f.call('/api/auth/logout', { method: 'POST', body: {}, headers: { Cookie } });
  let timer;
  try { await Promise.race([Promise.all(opened.map(s => s.ended)), new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Revoked SSE stayed open')), 5000); })]); }
  finally { clearTimeout(timer); }
});

test('expired sessions cannot read or mutate either legacy or workspace state', async t => {
  const f = await tlsFixture(); t.after(() => f.stop());
  const login = await f.call('/api/auth/login', { method: 'POST', body: { username: 'admin', password: f.password } });
  const Cookie = login.headers['set-cookie'][0].split(';')[0];
  f.identity.now = () => Date.now() + 3600001;
  assert.equal((await f.call('/api/state', { headers: { Cookie } })).status, 200, 'one idle hour no longer ends the session');
  f.identity.now = () => Date.now() + f.identity.lifetime + 1;
  assert.equal((await f.call('/api/state', { headers: { Cookie } })).status, 401);
  assert.equal((await f.call('/api/workspace/state', { headers: { Cookie } })).status, 401);
  assert.equal((await f.call('/api/chats', { method: 'POST', body: {}, headers: { Cookie } })).status, 401);
  assert.equal((await f.call('/api/workspace/projects', { method: 'POST', body: { title: 'Forbidden', cwd: f.home }, headers: { Cookie } })).status, 401);
  assert.equal(f.workspace.snapshot('operator').projects.length, 0);
  f.identity.stop(); assert.equal((await f.call('/api/state', { headers: { Cookie } })).status, 401);
});

test('network configuration fails closed for missing identity, HTTP origin, ambiguous authority or unsafe key permissions', async t => {
  const f = await tlsFixture(); t.after(() => f.stop());
  await assert.rejects(networkOptions(f.network, { get: () => undefined }), /identity/);
  for (const patch of [{ origin: 'http://localhost' }, { origin: 'https://user:pass@localhost' }, { origin: 'https://localhost/path' }, { host: 'localhost' }]) await assert.rejects(networkOptions({ ...f.network, ...patch }, f.services));
  await chmod(f.network.keyFile, 0o644);
  await assert.rejects(networkOptions(f.network, f.services), /private/);
});


test('explicit renewal refreshes secure cookie and rejects missing session and cross-origin requests', async t => {
  const f = await tlsFixture(); t.after(() => f.stop());
  assert.equal((await f.call('/api/auth/renew', { method: 'POST', body: {} })).status, 401);
  const login = await f.call('/api/auth/login', { method: 'POST', body: { username: 'admin', password: f.password } });
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  assert.equal((await f.call('/api/auth/renew', { method: 'POST', headers: { Cookie: cookie, Origin: 'https://evil.example' }, body: {} })).status, 403);
  const result = await f.call('/api/auth/renew', { method: 'POST', headers: { Cookie: cookie }, body: {} });
  assert.equal(result.status, 200);
  assert.equal(result.headers['set-cookie'][0].split(';')[0], cookie);
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Max-Age=']) assert.ok(result.headers['set-cookie'][0].includes(flag));
  assert.ok(JSON.parse(result.text).expiresAt > Date.now());
  await f.call('/api/auth/logout', { method: 'POST', headers: { Cookie: cookie }, body: {} });
  assert.equal((await f.call('/api/auth/renew', { method: 'POST', headers: { Cookie: cookie }, body: {} })).status, 401);
});

test('OpenID Connect sign-in (Keycloak or any provider): provider redirect, browser-bound callback, secure session cookie', async t => {
  const { fakeProvider } = await import('../../shared/test/oidc-provider.mjs');
  const idp = await fakeProvider({ claims: { email: 'karsten@example.org', email_verified: true } }); t.after(() => idp.stop());
  const f = await tlsFixture({ oidc: { issuer: idp.issuer, clientId: 'hayate', operators: { emails: ['karsten@example.org'] } } }); t.after(() => f.stop());
  assert.deepEqual(JSON.parse((await f.call('/api/auth')).text).methods, ['password', 'oidc']);
  const start = await f.call('/api/auth/oidc/start');
  assert.equal(start.status, 302);
  const binding = start.headers['set-cookie'][0];
  assert.match(binding, /^__Host-hayate_oidc=/); assert.match(binding, /HttpOnly/); assert.match(binding, /Secure/); assert.match(binding, /SameSite=Lax/); assert.match(binding, /Path=\//);
  const back = idp.authorize(start.headers.location);
  assert.equal(back.redirect, f.origin + '/api/auth/oidc/callback');
  const query = `?state=${encodeURIComponent(back.state)}&code=${encodeURIComponent(back.code)}`;
  // Without the browser binding (another browser, a CSRF login) the callback fails and consumes the state.
  const foreign = await f.call('/api/auth/oidc/callback' + query, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(foreign.status, 302); assert.equal(foreign.headers.location, '/?login=failed');
  assert.ok(!foreign.headers['set-cookie'].some(c => c.startsWith('__Host-hayate_operator=')));
  const again = await f.call('/api/auth/oidc/start'); const ok = idp.authorize(again.headers.location);
  const done = await f.call(`/api/auth/oidc/callback?state=${encodeURIComponent(ok.state)}&code=${encodeURIComponent(ok.code)}`,
    { headers: { Cookie: again.headers['set-cookie'][0].split(';')[0], 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(done.status, 302); assert.equal(done.headers.location, '/');
  const session = done.headers['set-cookie'].find(c => c.startsWith('__Host-hayate_operator='));
  assert.match(session, /HttpOnly/); assert.match(session, /SameSite=Strict/);
  assert.equal((await f.call('/api/state', { headers: { Cookie: session.split(';')[0] } })).status, 200);
  // Other cross-site requests stay refused.
  const previous = session.split(';')[0];
  assert.equal((await f.call('/api/state', { headers: { Cookie: previous, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  const other = (await f.call('/api/auth/login', { method: 'POST', body: { username: 'admin', password: f.password } })).headers['set-cookie'][0].split(';')[0];
  const reauth = await f.call('/api/auth/oidc/start', { headers: { Cookie: previous } });
  const returned = idp.authorize(reauth.headers.location);
  // On the cross-site callback, SameSite=Strict withholds the previous session;
  // the callback must not replace an unrelated session even if one is supplied.
  const rotated = await f.call(`/api/auth/oidc/callback?state=${encodeURIComponent(returned.state)}&code=${encodeURIComponent(returned.code)}`,
    { headers: { Cookie: reauth.headers['set-cookie'][0].split(';')[0] + '; ' + other, 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(rotated.headers.location, '/');
  const next = rotated.headers['set-cookie'].find(c => c.startsWith('__Host-hayate_operator=')).split(';')[0];
  assert.equal((await f.call('/api/state', { headers: { Cookie: previous } })).status, 401);
  for (const Cookie of [other, next]) assert.equal((await f.call('/api/state', { headers: { Cookie } })).status, 200);
});
