import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Identity, validNativeRedirect, NATIVE_GRANT_LIFETIME_MS } from '../service.mjs';
import { fakeProvider } from '../../shared/test/oidc-provider.mjs';

const audience = 'https://agent.example', redirectUri = audience + '/api/auth/oidc/callback';
const operators = { emails: ['karsten@example.org'] };
const app = 'net.example.hayate:/oauth/callback';
const pkce = () => { const verifier = randomBytes(32).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }; };
const native = (challenge, extra = {}) => ({ redirectUri: app, codeChallenge: challenge, codeChallengeMethod: 'S256', state: 'app-state-12345', ...extra });

async function setup(t, { nativeRedirectUris = [app], claims = { email: 'karsten@example.org', email_verified: true }, now } = {}) {
  const idp = await fakeProvider({ claims }); t.after(() => idp.stop());
  const identity = new Identity({ oidc: { issuer: idp.issuer, clientId: 'hayate', operators, ...(nativeRedirectUris ? { nativeRedirectUris } : {}) }, ...(now ? { now } : {}) }); t.after(() => identity.stop());
  return { idp, identity };
}
async function signIn({ idp, identity }, challenge, extra) {
  const start = await identity.oidcStart({ audience, redirectUri, native: native(challenge, extra) });
  const back = idp.authorize(start.url);
  return { start, back, result: () => identity.oidcComplete({ audience, redirectUri, state: back.state, code: back.code, binding: start.binding }) };
}

test('native sign-in: provider returns to the backend callback, the app gets a PKCE-bound single-use grant and then a normal session', async t => {
  const env = await setup(t); const { identity, idp } = env; const { verifier, challenge } = pkce();
  assert.equal(identity.nativeOidc(), true);
  const { start, back, result } = await signIn(env, challenge);
  assert.equal(back.redirect, redirectUri, 'provider registration stays the existing backend callback');
  assert.notEqual(new URL(start.url).searchParams.get('code_challenge'), challenge, 'the app challenge is not sent to the provider');
  const completed = await result();
  assert.deepEqual(Object.keys(completed), ['native']);
  assert.equal(completed.native.redirectUri, app); assert.equal(completed.native.state, 'app-state-12345');
  assert.match(completed.native.code, /^[A-Za-z0-9_-]{43}$/);
  assert.doesNotMatch(JSON.stringify(completed), /eyJ|id_token|access_token/, 'no provider tokens leave Identity');
  assert.equal(idp.tokenRequests.length, 1);
  // A wrong verifier consumes the grant (single use even on failure).
  await assert.rejects(identity.nativeExchange({ audience, code: completed.native.code, codeVerifier: pkce().verifier, redirectUri: app }), { status: 401 });
  await assert.rejects(identity.nativeExchange({ audience, code: completed.native.code, codeVerifier: verifier, redirectUri: app }), { status: 401 });
  const again = await (await signIn(env, challenge)).result();
  for (const wrong of [{ audience: 'https://other.example' }, { redirectUri: 'net.example.hayate:/other' }]) {
    const next = await (await signIn(env, challenge)).result();
    await assert.rejects(identity.nativeExchange({ audience, code: next.native.code, codeVerifier: verifier, redirectUri: app, ...wrong }), { status: 401 });
  }
  const session = await identity.nativeExchange({ audience, code: again.native.code, codeVerifier: verifier, redirectUri: app });
  assert.equal(identity.authenticate(session.token, audience).principal, 'operator');
  assert.equal(identity.authenticate(session.token, 'https://other.example'), null, 'audience-bound like every session');
  await assert.rejects(identity.nativeExchange({ audience, code: again.native.code, codeVerifier: verifier, redirectUri: app }), { status: 401 }, 'replay');
});

test('native grants expire after a short lifetime', async t => {
  let clock = Date.now(); const env = await setup(t, { now: () => clock }); const { verifier, challenge } = pkce();
  const completed = await (await signIn(env, challenge)).result();
  clock += NATIVE_GRANT_LIFETIME_MS + 1;
  await assert.rejects(env.identity.nativeExchange({ audience, code: completed.native.code, codeVerifier: verifier, redirectUri: app }), { status: 401 });
});

test('native start requires an exact configured redirect, S256 and well-formed challenge and state; disabled without configuration', async t => {
  const env = await setup(t); const { challenge } = pkce();
  for (const bad of [{ redirectUri: app + '/x' }, { redirectUri: 'net.example.hayate:/OAUTH/callback' }, { redirectUri: 'https://evil.example/cb' }, { codeChallengeMethod: 'plain' },
    { codeChallengeMethod: undefined }, { codeChallenge: 'short' }, { codeChallenge: challenge + '=' }, { state: 'x' }, { state: undefined }])
    await assert.rejects(env.identity.oidcStart({ audience, redirectUri, native: native(challenge, bad) }), { status: 400 }, JSON.stringify(bad));
  const disabled = await setup(t, { nativeRedirectUris: null });
  assert.equal(disabled.identity.nativeOidc(), false);
  await assert.rejects(disabled.identity.oidcStart({ audience, redirectUri, native: native(challenge) }), { status: 404 });
  await assert.rejects(disabled.identity.nativeExchange({ audience, code: 'x'.repeat(43), codeVerifier: 'y'.repeat(43), redirectUri: app }), { status: 401 });
  const browser = await disabled.identity.oidcStart({ audience, redirectUri });
  const back = disabled.idp.authorize(browser.url);
  assert.ok((await disabled.identity.oidcComplete({ audience, redirectUri, state: back.state, code: back.code, binding: browser.binding })).token, 'browser OIDC unchanged');
});

test('a native attempt that fails after the browser binding was proven reports back to the app; a foreign browser gets nothing', async t => {
  const env = await setup(t, { claims: { email: 'stranger@example.org', email_verified: true } }); const { challenge } = pkce();
  const forbidden = await signIn(env, challenge);
  await assert.rejects(forbidden.result(), error => error.status === 403 && error.nativeReturn?.redirectUri === app && error.nativeReturn.state === 'app-state-12345');
  const foreign = await signIn(env, challenge);
  await assert.rejects(env.identity.oidcComplete({ audience, redirectUri, state: foreign.back.state, code: foreign.back.code, binding: 'other' }),
    error => error.status === 401 && error.nativeReturn === undefined);
});

test('native redirect configuration accepts only exact app URIs', () => {
  for (const ok of ['net.example.hayate:/oauth', 'https://app.example.org/native/callback', 'http://127.0.0.1:53682/callback', 'http://[::1]:53682/cb']) assert.equal(validNativeRedirect(ok), true, ok);
  for (const bad of ['javascript:alert(1)', 'hayate:/cb', 'data:text/html,x', 'http://example.org/cb', 'http://127.0.0.1/cb', 'http://localhost:1/cb', 'https://u:p@app.example/cb',
    'https://app.example/cb?x=1', 'https://app.example/cb#f', 'net.example.hayate:/cb?', '', 42]) assert.equal(validNativeRedirect(bad), false, String(bad));
  assert.throws(() => new Identity({ oidc: { issuer: 'https://sso.example', clientId: 'hayate', operators, nativeRedirectUris: ['hayate:/cb'] } }), /nativeRedirectUris/);
  assert.throws(() => new Identity({ oidc: { issuer: 'https://sso.example', clientId: 'hayate', operators, nativeRedirectUris: 'net.example.hayate:/cb' } }), /nativeRedirectUris/);
});
