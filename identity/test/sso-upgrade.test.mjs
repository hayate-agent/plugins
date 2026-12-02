import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import plugin from '../index.mjs';
import { passwordRecord } from '../service.mjs';
import { fakeProvider } from '../../shared/test/oidc-provider.mjs';

const audience = 'https://agent.example';
async function activate(home) {
  const services = new Map(), stops = [];
  await plugin.activate({ home, foregroundWork: work => Promise.resolve().then(work), onStop: action => stops.push(action),
    registerService: (name, version, implementation) => services.set(name, implementation) });
  return { identity: services.get('identity'), stop: async () => { for (const action of stops.reverse()) await action(); } };
}

test('switching an existing password installation to SSO only disables the persisted password account and revokes its sessions', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'identity-sso-')); t.after(() => rm(home, { recursive: true, force: true }));
  const idp = await fakeProvider({ claims: { sub: 'op' } }); t.after(() => idp.stop());
  const password = 'fixture-password-long';
  await writeFile(path.join(home, 'identity.json'), JSON.stringify({ username: 'admin', password: await passwordRecord(password) }), { mode: 0o600 });
  let run = await activate(home);
  const old = await run.identity.login('admin', password, { audience, client: 'c' });
  // The operator changes the password in the WebUI: it is now persisted in identity/account.json.
  await run.identity.changeCredentials(old.token, { audience, client: 'c' }, { username: 'admin', currentPassword: password, newPassword: 'changed-password-long' });
  const session = await run.identity.login('admin', 'changed-password-long', { audience, client: 'c' });
  await run.stop();

  await writeFile(path.join(home, 'identity.json'), JSON.stringify({ oidc: { issuer: idp.issuer, clientId: 'hayate', operators: { subjects: ['op'] } } }), { mode: 0o600 });
  run = await activate(home);
  assert.deepEqual(run.identity.methods(), ['oidc']);
  await assert.rejects(run.identity.login('admin', 'changed-password-long', { audience, client: 'c' }), { status: 401 });
  assert.equal(run.identity.authenticate(session.token, audience), null, 'password sessions are revoked');
  assert.equal(JSON.parse(await readFile(path.join(home, 'identity/account.json'), 'utf8')).account.password, undefined);
  // SSO sessions survive a restart.
  const start = await run.identity.oidcStart({ audience, redirectUri: audience + '/api/auth/oidc/callback' }); const back = idp.authorize(start.url);
  const sso = await run.identity.oidcComplete({ audience, redirectUri: audience + '/api/auth/oidc/callback', state: back.state, code: back.code, binding: start.binding });
  await run.stop();
  run = await activate(home);
  assert.equal(run.identity.authenticate(sso.token, audience)?.principal, 'operator');
  await run.stop();

  // Back to a password: the bootstrap account of identity.json applies again.
  await writeFile(path.join(home, 'identity.json'), JSON.stringify({ username: 'admin', password: await passwordRecord('bootstrap-password-long') }), { mode: 0o600 });
  run = await activate(home);
  assert.ok((await run.identity.login('admin', 'bootstrap-password-long', { audience, client: 'c' })).token);
  await run.stop();
});
