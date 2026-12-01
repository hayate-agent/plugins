import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import { request } from 'node:http';
import { Identity, passwordRecord } from '../../identity/service.mjs';
import { WebUIChannel } from '../index.mjs';
import { Workspace } from '../../workspace/service.mjs';

const EXT = 'moz-extension://0f1e2d3c-aaaa-bbbb-cccc-111122223333';
const ROUTE = '/api/browser/v1/pairings/claim';

async function freePort() {
  const s = createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r));
  const p = s.address().port; await new Promise(r => s.close(r)); return p;
}

// No webui-network.json: listener is 127.0.0.1 without TLS. Browser-bridge routes must reach the
// bridge handler over this loopback HTTP path (the stub records the call and answers 401).
test('loopback plain-HTTP WebUI reaches browser-bridge routes', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'bb-loop-'));
  const workspace = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } }); await workspace.open();
  const identity = new Identity({ username: 'admin', password: await passwordRecord('fixture-password-long'), persist: async () => {} });
  const seen = [];
  const implementation = {
    handleRequest: async (req, res) => { seen.push(req.url); res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"error":"stub"}'); },
    handleUpgrade: () => {},
  };
  const services = { get: n => n === 'identity' ? { version: 1, implementation: identity } : n === 'workspaces' ? { version: 1, implementation: workspace } : n === 'browser-bridge' ? { version: 1, implementation } : undefined };
  const port = await freePort();
  const channel = new WebUIChannel({ home, port, network: undefined, services });
  await channel.start(async () => {});
  t.after(async () => { await channel.stop(); await workspace.stop(); identity.stop(); await rm(home, { recursive: true, force: true }); });
  const status = await new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port, path: ROUTE, method: 'POST', headers: { 'Content-Type': 'application/json', Origin: EXT, Host: `127.0.0.1:${port}` } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    r.on('error', reject); r.end('{}');
  });
  assert.equal(status, 401, 'loopback HTTP reaches the bridge handler instead of 404 "not enabled"');
  assert.deepEqual(seen, [ROUTE]);
});
