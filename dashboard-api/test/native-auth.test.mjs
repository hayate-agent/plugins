import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { tlsFixture } from './tls-fixture.mjs';
import { fakeProvider } from '../../shared/test/oidc-provider.mjs';

const app = 'net.example.hayate:/oauth/callback';
const operators = { emails: ['karsten@example.org'] };
const pkce = () => { const verifier = randomBytes(32).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }; };
const startQuery = (challenge, extra = {}) => '?' + new URLSearchParams({ redirect_uri: app, code_challenge: challenge, code_challenge_method: 'S256', state: 'app-state-12345', ...extra });
// A native HTTP client: no Origin, no X-Hayate-WebUI, no browser cookies.
const nativePost = (f, body, headers = {}) => f.call('/api/auth/native/token', { method: 'POST', body, headers: { Origin: undefined, 'X-Hayate-WebUI': undefined, ...headers } });

async function fixture(t, nativeRedirectUris = [app], claims = { email: 'karsten@example.org', email_verified: true }) {
  const idp = await fakeProvider({ claims }); t.after(() => idp.stop());
  const f = await tlsFixture({ oidc: { issuer: idp.issuer, clientId: 'hayate', operators, ...(nativeRedirectUris ? { nativeRedirectUris } : {}) } }); t.after(() => f.stop());
  return { idp, f };
}
/** System browser: start → provider → backend callback. Returns the callback response. */
async function browserRound({ idp, f }, challenge, { cookie = true } = {}) {
  const start = await f.call('/api/auth/native/start' + startQuery(challenge));
  assert.equal(start.status, 302);
  const binding = start.headers['set-cookie'][0];
  assert.match(binding, /^__Host-hayate_oidc=/); assert.match(binding, /SameSite=Lax/);
  const back = idp.authorize(start.headers.location);
  assert.equal(back.redirect, f.origin + '/api/auth/oidc/callback');
  return f.call(`/api/auth/oidc/callback?state=${encodeURIComponent(back.state)}&code=${encodeURIComponent(back.code)}`,
    { headers: { ...(cookie ? { Cookie: binding.split(';')[0] } : {}), 'Sec-Fetch-Site': 'cross-site' } });
}

test('native app OIDC: system browser gets no session, the app redeems a PKCE-bound single-use grant for the normal session cookie', async t => {
  const env = await fixture(t); const { f } = env; const { verifier, challenge } = pkce();
  const auth = JSON.parse((await f.call('/api/auth')).text);
  assert.equal(auth.nativeOidc, true); assert.deepEqual(auth.methods, ['password', 'oidc']);
  const callback = await browserRound(env, challenge);
  assert.equal(callback.status, 302); assert.equal(callback.headers['x-hayate-native-return'], '1');
  assert.ok(!callback.headers['set-cookie'].some(c => c.startsWith('__Host-hayate_operator=')), 'no session in the system browser');
  assert.ok(callback.headers['set-cookie'].some(c => /^__Host-hayate_oidc=;.*Max-Age=0/.test(c)), 'binding cleared');
  const location = new URL(callback.headers.location);
  assert.equal(location.href.split('?')[0], app);
  assert.equal(location.searchParams.get('state'), 'app-state-12345');
  const code = location.searchParams.get('code'); assert.match(code, /^[A-Za-z0-9_-]{43}$/);
  assert.equal([...location.searchParams.keys()].sort().join(), 'code,state', 'only the grant and app state reach the app');
  const exchanged = await nativePost(f, { code, code_verifier: verifier, redirect_uri: app });
  assert.equal(exchanged.status, 200);
  const body = JSON.parse(exchanged.text);
  assert.equal(body.authenticated, true); assert.equal(body.principal, 'operator'); assert.ok(body.expiresAt > Date.now());
  assert.doesNotMatch(exchanged.text, /token|eyJ/);
  const session = exchanged.headers['set-cookie'][0];
  for (const flag of ['__Host-hayate_operator=', 'HttpOnly', 'Secure', 'SameSite=Strict']) assert.ok(session.includes(flag), flag);
  const Cookie = session.split(';')[0];
  assert.equal((await f.call('/api/workspace/state', { headers: { Cookie } })).status, 200, 'normal REST identity');
  assert.equal((await f.call('/api/chats', { method: 'POST', body: {}, headers: { Cookie } })).status, 201, 'mutations keep the existing Origin + X-Hayate-WebUI contract');
  assert.equal((await f.call('/api/chats', { method: 'POST', body: {}, headers: { Cookie, 'X-Hayate-WebUI': undefined } })).status, 403, 'CSRF header still required');
  assert.equal((await nativePost(f, { code, code_verifier: verifier, redirect_uri: app })).status, 401, 'single use');
  assert.equal((await f.call('/api/auth/renew', { method: 'POST', body: {}, headers: { Cookie } })).status, 200);
  await f.call('/api/auth/logout', { method: 'POST', body: {}, headers: { Cookie } });
  assert.equal((await f.call('/api/workspace/state', { headers: { Cookie } })).status, 401);
});

test('native exchange refuses wrong verifier, foreign origins and browsers; the start validates its input', async t => {
  const env = await fixture(t); const { f } = env; const { verifier, challenge } = pkce();
  const grant = async () => new URL((await browserRound(env, challenge)).headers.location).searchParams.get('code');
  let code = await grant();
  assert.equal((await nativePost(f, { code, code_verifier: pkce().verifier, redirect_uri: app })).status, 401);
  assert.equal((await nativePost(f, { code, code_verifier: verifier, redirect_uri: app })).status, 401, 'a failed attempt consumes the grant');
  code = await grant();
  assert.equal((await nativePost(f, { code, code_verifier: verifier, redirect_uri: app }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await nativePost(f, { code, code_verifier: verifier, redirect_uri: app }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await nativePost(f, { code, code_verifier: verifier, redirect_uri: app }, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await nativePost(f, { code, code_verifier: verifier, redirect_uri: app })).status, 200, 'refused requests did not touch the grant');
  for (const extra of [{ redirect_uri: 'https://evil.example/cb' }, { code_challenge_method: 'plain' }, { code_challenge: 'short' }, { state: '' }])
    assert.equal((await f.call('/api/auth/native/start' + startQuery(challenge, extra))).status, 400, JSON.stringify(extra));
  // The browser OIDC callback without the starting browser's binding yields neither a session nor an app return.
  const foreign = await browserRound(env, challenge, { cookie: false });
  assert.equal(foreign.headers.location, '/?login=failed'); assert.equal(foreign.headers['x-hayate-native-return'], undefined);
});

test('a refused operator returns to the app with an error, never a grant', async t => {
  const env = await fixture(t, [app], { email: 'stranger@example.org', email_verified: true }); const { challenge } = pkce();
  const callback = await browserRound(env, challenge);
  const location = new URL(callback.headers.location);
  assert.equal(location.searchParams.get('error'), 'access_denied'); assert.equal(location.searchParams.get('code'), null);
  assert.equal(location.searchParams.get('state'), 'app-state-12345');
  assert.ok(!callback.headers['set-cookie'].some(c => c.startsWith('__Host-hayate_operator=')));
});

test('without configured app redirects native sign-in is absent and browser OIDC is unchanged', async t => {
  const env = await fixture(t, null); const { f, idp } = env;
  assert.equal(JSON.parse((await f.call('/api/auth')).text).nativeOidc, undefined);
  assert.equal((await f.call('/api/auth/native/start' + startQuery(pkce().challenge))).status, 404);
  assert.equal((await nativePost(f, { code: 'x'.repeat(43), code_verifier: 'y'.repeat(43), redirect_uri: app })).status, 404);
  const start = await f.call('/api/auth/oidc/start'); const ok = idp.authorize(start.headers.location);
  const done = await f.call(`/api/auth/oidc/callback?state=${encodeURIComponent(ok.state)}&code=${encodeURIComponent(ok.code)}`,
    { headers: { Cookie: start.headers['set-cookie'][0].split(';')[0], 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(done.headers.location, '/'); assert.ok(done.headers['set-cookie'].some(c => c.startsWith('__Host-hayate_operator=')));
});
