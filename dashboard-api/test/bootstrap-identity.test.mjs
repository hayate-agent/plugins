import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { syncBootstrapIdentity } from '../standalone.mjs';

test('bootstrap identity: password seeds once, the oidc block follows the deployment on every start', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'bootstrap-identity-')); t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, 'identity.json'); const read = async () => JSON.parse(await readFile(file, 'utf8'));
  assert.equal(await syncBootstrapIdentity(home, JSON.stringify({ username: 'admin', password: { v: 1 } })), 'created');
  await writeFile(file, JSON.stringify({ username: 'admin', password: { v: 'changed-by-operator' } }), { mode: 0o600 });
  const oidc = { issuer: 'https://idp.example/realms/r', clientId: 'hayate', clientSecret: 'openbao:kv/hayate/oidc/hayate-webui#client-secret', operators: { emails: ['a@example.org'] } };
  assert.equal(await syncBootstrapIdentity(home, JSON.stringify({ username: 'admin', password: { v: 1 }, oidc })), 'updated');
  assert.deepEqual(await read(), { username: 'admin', password: { v: 'changed-by-operator' }, oidc }, 'password kept, oidc applied');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(await syncBootstrapIdentity(home, JSON.stringify({ username: 'admin', password: { v: 1 }, oidc })), 'unchanged');
  assert.equal(await syncBootstrapIdentity(home, JSON.stringify({ username: 'admin', password: { v: 1 } })), 'updated');
  assert.equal((await read()).oidc, undefined, 'removing oidc from the deployment removes it');
});
