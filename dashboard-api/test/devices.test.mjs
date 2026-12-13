import test from 'node:test';
import assert from 'node:assert/strict';
import { tlsFixture } from './tls-fixture.mjs';

test('only signed-in operator pairs; grant is single-use and device independently revocable', async t => {
  const f = await tlsFixture(); t.after(() => f.stop());
  const cookie = r => { assert.equal(r.status, 200, r.text); return r.headers['set-cookie'][0].split(';')[0]; };
  const owner = cookie(await f.call('/api/auth/login', { method: 'POST', body: { username: 'admin', password: f.password } }));
  const post = (body, Cookie) => f.call('/api/auth/devices', { method: 'POST', headers: { Cookie }, body });
  assert.equal((await post({ action: 'pair' })).status, 401);
  const grant = await post({ action: 'pair' }, owner);
  assert.equal(grant.status, 200, grant.text);
  const { code } = JSON.parse(grant.text);
  const results = await Promise.all([post({ action: 'redeem', code }), post({ action: 'redeem', code })]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 401]);
  const phone = cookie(results.find(r => r.status === 200));
  const status = Cookie => f.call('/api/state', { headers: { Cookie } }).then(r => r.status);
  assert.equal(await status(phone), 200);
  assert.equal((await post({ action: 'pair' }, phone)).status, 401);
  const list = await f.call('/api/auth/devices', { headers: { Cookie: owner } });
  const [{ device }] = JSON.parse(list.text).devices;
  assert.equal((await post({ action: 'revoke', device }, owner)).status, 200);
  assert.equal(await status(phone), 401); assert.equal(await status(owner), 200);
});
