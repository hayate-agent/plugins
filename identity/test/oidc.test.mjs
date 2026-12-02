import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { Identity, passwordRecord } from '../service.mjs';
import { OidcProvider, matchesPrincipal } from '../../shared/oidc.mjs';
import { fakeProvider } from '../../shared/test/oidc-provider.mjs';

const audience = 'https://agent.example', redirectUri = audience + '/api/auth/oidc/callback';
const operators = { emails: ['karsten@example.org'], groups: ['hayate-operators'] };

test('OpenID Connect code flow with PKCE signs in an allowed operator; state, nonce and browser binding are single-use', async t => {
  const idp = await fakeProvider({ claims: { email: 'karsten@example.org', email_verified: true } }); t.after(() => idp.stop());
  const identity = new Identity({ oidc: { issuer: idp.issuer, clientId: 'hayate', clientSecret: 's3cret', operators } }); t.after(() => identity.stop());
  assert.deepEqual(identity.methods(), ['oidc']);
  await assert.rejects(identity.login('any', 'password-long-enough', { audience, client: 'x' }), { status: 401 }, 'no password account');
  const start = await identity.oidcStart({ audience, redirectUri });
  const url = new URL(start.url);
  assert.equal(url.origin + url.pathname, idp.issuer + '/auth');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256'); assert.equal(url.searchParams.get('client_id'), 'hayate');
  const back = idp.authorize(start.url);
  // Another browser (no or a wrong binding) cannot complete it, and the attempt consumes the state.
  await assert.rejects(identity.oidcComplete({ audience, redirectUri, state: back.state, code: back.code, binding: 'other' }), { status: 401 });
  await assert.rejects(identity.oidcComplete({ audience, redirectUri, state: back.state, code: back.code, binding: start.binding }), { status: 401 });
  const again = await identity.oidcStart({ audience, redirectUri }); const ok = idp.authorize(again.url);
  const session = await identity.oidcComplete({ audience, redirectUri, state: ok.state, code: ok.code, binding: again.binding });
  assert.equal(identity.authenticate(session.token, audience).principal, 'operator');
  assert.equal(identity.authenticate(session.token, 'https://other.example'), null);
  assert.match(idp.tokenRequests.at(-1).authorization, /^Basic /, 'confidential client authenticates at the token endpoint');
  await assert.rejects(identity.oidcComplete({ audience, redirectUri, state: ok.state, code: ok.code, binding: again.binding }), { status: 401 }, 'replay');
});

test('a signed-in user outside the operator rule is refused; unverified e-mail does not count', async t => {
  const idp = await fakeProvider({ claims: { email: 'karsten@example.org', email_verified: false, groups: ['staff'] } }); t.after(() => idp.stop());
  const identity = new Identity({ oidc: { issuer: idp.issuer, clientId: 'hayate', operators } }); t.after(() => identity.stop());
  const start = await identity.oidcStart({ audience, redirectUri }); const back = idp.authorize(start.url);
  await assert.rejects(identity.oidcComplete({ audience, redirectUri, state: back.state, code: back.code, binding: start.binding }), { status: 403 });
  assert.equal(idp.tokenRequests.at(-1).authorization, undefined, 'public client sends no secret');
  idp.claims = { groups: ['hayate-operators'] };
  const next = await identity.oidcStart({ audience, redirectUri }); const ok = idp.authorize(next.url);
  assert.ok((await identity.oidcComplete({ audience, redirectUri, state: ok.state, code: ok.code, binding: next.binding })).token, 'group rule admits');
});

test('Keycloak realm roles count as groups; an empty operator rule admits nobody', () => {
  assert.equal(matchesPrincipal({ realm_access: { roles: ['hayate-operators'] } }, operators), true);
  assert.equal(matchesPrincipal({ sub: 'x', email: 'karsten@example.org', email_verified: true }, {}), false);
  assert.equal(matchesPrincipal({ sub: 'user-9' }, { subjects: ['user-9'] }), true);
});

test('ID token validation rejects wrong issuer, audience, expiry, unknown key, alg none and a forged signature', async t => {
  const idp = await fakeProvider(); t.after(() => idp.stop());
  let clock = Date.now(); const provider = new OidcProvider({ issuer: idp.issuer, now: () => clock });
  assert.equal((await provider.verify(idp.token(), { audience: 'hayate' })).sub, 'user-1');
  await assert.rejects(provider.verify(idp.token({ iss: 'https://evil.example' }), { audience: 'hayate' }), /issuer/);
  await assert.rejects(provider.verify(idp.token({ aud: 'other' }), { audience: 'hayate' }), /audience/);
  await assert.rejects(provider.verify(idp.token({ exp: Math.floor(Date.now() / 1000) - 3600 }), { audience: 'hayate' }), /expired/);
  const stranger = { kid: 'k2', ...generateKeyPairSync('rsa', { modulusLength: 2048 }) };
  await assert.rejects(provider.verify(idp.token({}, { key: stranger }), { audience: 'hayate' }), /signing key/);
  const forged = idp.token({}, { key: { ...stranger, kid: 'k1' } });
  await assert.rejects(provider.verify(forged, { audience: 'hayate' }), /Invalid token/);
  const [, body] = idp.token().split('.');
  await assert.rejects(provider.verify(Buffer.from('{"alg":"none","kid":"k1"}').toString('base64url') + '.' + body + '.', { audience: 'hayate' }), /algorithm/);
  // Key rotation: a new key id is fetched again, but at most once per 30 s (unknown ids cannot hammer the provider).
  const rotated = { kid: 'k3', ...generateKeyPairSync('rsa', { modulusLength: 2048 }) }; idp.keys.push(rotated);
  await assert.rejects(provider.verify(idp.token({}, { key: rotated }), { audience: 'hayate' }), /signing key/);
  clock += 31000;
  assert.equal((await provider.verify(idp.token({}, { key: rotated }), { audience: 'hayate' })).sub, 'user-1');
});

test('issuer must be https (loopback http only for development) and discovery must name it exactly', async t => {
  assert.throws(() => new Identity({ oidc: { issuer: 'http://idp.example/realms/r', clientId: 'hayate', operators } }), /OIDC/);
  assert.throws(() => new Identity({ oidc: { issuer: 'https://idp.example', operators } }), /OIDC/);
  for (const bad of [{ groups: 'admins' }, { group: ['admins'] }, { emails: [''] }, ['x']]) assert.throws(() => new Identity({ oidc: { issuer: 'https://idp.example', clientId: 'h', operators: bad } }), /OIDC/, JSON.stringify(bad));
  assert.throws(() => new Identity({ oidc: { issuer: 'https://idp.example', clientId: 'h', operators, scopes: 'openid email' } }), /OIDC/);
  const idp = await fakeProvider(); t.after(() => idp.stop());
  idp.discovery = { issuer: 'https://evil.example', jwks_uri: idp.issuer + '/certs' };
  await assert.rejects(new OidcProvider({ issuer: idp.issuer }).discovery(), /issuer/);
});

test('password and OpenID Connect sign-in coexist', async t => {
  const idp = await fakeProvider(); t.after(() => idp.stop());
  const identity = new Identity({ username: 'admin', password: await passwordRecord('fixture-password-long'), oidc: { issuer: idp.issuer, clientId: 'hayate', operators } });
  t.after(() => identity.stop());
  assert.deepEqual(identity.methods(), ['password', 'oidc']);
  assert.ok((await identity.login('admin', 'fixture-password-long', { audience, client: 'c' })).token);
});

test('behind a separate WebUI frontend the configured public redirect URI is used for both steps', async t => {
  const idp = await fakeProvider({ claims: { sub: 'op' } }); t.after(() => idp.stop());
  assert.throws(() => new Identity({ oidc: { issuer: idp.issuer, clientId: 'hayate', operators, redirectUri: 'https://ui.example/elsewhere' } }), /redirectUri/);
  const identity = new Identity({ oidc: { issuer: idp.issuer, clientId: 'hayate', operators: { subjects: ['op'] }, redirectUri: 'https://ui.example/api/auth/oidc/callback' } });
  t.after(() => identity.stop());
  const start = await identity.oidcStart({ audience, redirectUri: 'https://backend.internal/api/auth/oidc/callback' });
  const back = idp.authorize(start.url);
  assert.equal(back.redirect, 'https://ui.example/api/auth/oidc/callback');
  const session = await identity.oidcComplete({ audience, redirectUri: 'https://backend.internal/api/auth/oidc/callback', state: back.state, code: back.code, binding: start.binding });
  assert.equal(identity.authenticate(session.token, audience).principal, 'operator');
});
