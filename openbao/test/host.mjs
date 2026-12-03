import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
const core = path.resolve(process.argv[2]); const load = file => import(pathToFileURL(path.join(core, file)).href);
const { Harness } = await load('src/harness.ts'); const { FakeRuntime } = await load('test/fakes.ts'); const { PluginHost } = await load('src/plugins.ts');

// Minimal OpenBao: AppRole login, revoke-self, one KV v2 secret.
const revoked = [];
const server = createServer(async (req, res) => {
  let body = ''; for await (const chunk of req) body += chunk;
  const json = (status, data) => { res.writeHead(status, { 'content-type': 'application/json', connection: 'close' }); res.end(data === undefined ? '' : JSON.stringify(data)); };
  if (req.url === '/v1/auth/approle/login') return JSON.parse(body).secret_id === 'secret-id' ? json(200, { auth: { client_token: 'agent-token', lease_duration: 900, renewable: true } }) : json(400, {});
  if (req.url === '/v1/auth/token/revoke-self') { revoked.push(req.headers['x-vault-token']); return json(204); }
  if (req.url === '/v1/kv/data/hayate/oidc/hayate-mcp-codex' && req.headers['x-vault-token'] === 'agent-token') return json(200, { data: { data: { 'client-secret': 'agent-secret' } } });
  json(403, {});
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const home = await mkdtemp(path.join(os.tmpdir(), 'openbao-host-'));
const harness = new Harness({ runtime: new FakeRuntime(), tickMs: 60000 }); const plugins = new PluginHost();
try {
  await writeFile(path.join(home, 'role-id'), 'role-id', { mode: 0o600 }); await writeFile(path.join(home, 'secret-id'), 'secret-id', { mode: 0o600 });
  await writeFile(path.join(home, 'openbao.json'), JSON.stringify({ address: `http://127.0.0.1:${server.address().port}`,
    auth: { method: 'approle', roleIdFile: path.join(home, 'role-id'), secretIdFile: path.join(home, 'secret-id') } }), { mode: 0o600 });
  await plugins.load([fileURLToPath(new URL('../index.mjs', import.meta.url))], { home, cwd: home, agent: 'Fixture', foregroundWork: work => harness.withForegroundWork(work) }, []);
  await harness.start();
  const entry = plugins.services.get('openbao'); assert.equal(entry?.version, 1);
  assert.equal(await entry.implementation.secret('openbao:kv/hayate/oidc/hayate-mcp-codex#client-secret'), 'agent-secret');
  assert.equal(harness.acquireUpdateAdmission(1000).status, 'admitted', 'foreground-owned plugin does not block agent updates');
  await plugins.stop();
  assert.deepEqual(revoked, ['agent-token'], 'agent stop revokes the OpenBao token');
  console.log('OpenBao native host: agent service registration, update admission and stop-time token revocation passed.');
} finally { await harness.stop(); await plugins.stop(); server.close(); await rm(home, { recursive: true, force: true }); }
