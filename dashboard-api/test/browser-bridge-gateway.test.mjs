import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { tlsFixture } from './tls-fixture.mjs';
import { WebSocket, WebSocketServer } from '../../agent-link/vendor/websocket.mjs';
import { BrowserBridge, SUBPROTOCOL } from '../../browser-bridge/service.mjs';
import { handleDeviceRequest } from '../../browser-bridge/http.mjs';

const EXT = 'moz-extension://0f1e2d3c-aaaa-bbbb-cccc-111122223333';

test('dashboard gateway delegates browser pairing, tickets and WSS to the browser-bridge service', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'bb-gw-'));
  let bridge;
  const implementation = { handleRequest: (req, res) => handleDeviceRequest(bridge, req, res), handleUpgrade: (req, socket, head) => bridge.handleUpgrade(req, socket, head) };
  const f = await tlsFixture({ extraServices: { 'browser-bridge': { version: 1, implementation } } });
  bridge = new BrowserBridge({ home, origin: f.origin, WebSocketServer, heartbeatMs: 60_000 }); await bridge.start();
  t.after(async () => { await bridge.stop(); await f.stop(); await rm(home, { recursive: true, force: true }); });
  const json = { 'Content-Type': 'application/json', Origin: EXT };
  // A web page origin cannot use the device routes; the WebUI origin rules stay intact for everything else.
  assert.equal((await f.call('/api/browser/v1/pairings/claim', { method: 'POST', headers: { ...json, Origin: 'https://evil.example' }, body: {} })).status, 403);
  const { code, pairingId } = await bridge.issuePairing('operator');
  const claim = await f.call('/api/browser/v1/pairings/claim', { method: 'POST', headers: json, body: { code, device: { name: 'Remote', browser: 'firefox', version: '133' } } });
  assert.equal(claim.status, 200);
  const { credential } = JSON.parse(claim.text);
  await bridge.approve('operator', pairingId);
  const ticket = await f.call('/api/browser/v1/tickets', { method: 'POST', headers: { ...json, Authorization: `Bearer ${credential}` }, body: {} });
  assert.equal(ticket.status, 200);
  const ws = new WebSocket(f.origin.replace('https', 'wss') + '/api/browser/v1/socket', [SUBPROTOCOL, 'ticket.' + JSON.parse(ticket.text).ticket], { origin: EXT, rejectUnauthorized: false, family: 4 });
  t.after(() => ws.terminate());
  const welcome = new Promise((resolve, reject) => { ws.on('message', bytes => {
    const frame = JSON.parse(bytes.toString());
    if (frame.type === 'welcome') return resolve(frame);
    if (frame.type === 'command') ws.send(JSON.stringify({ type: 'result', requestId: frame.requestId, status: 'completed', result: { url: frame.args.url, title: 'T', documentId: 'd_1' } }));
  }); ws.once('error', reject); });
  ws.once('open', () => ws.send(JSON.stringify({ type: 'hello', v: 1, browser: 'firefox', capabilities: ['dom'] })));
  assert.ok((await welcome).connectionEpoch);
  const opened = await bridge.open('task', 'operator', { url: 'https://example.org/' });
  assert.equal(opened.status, 'completed'); assert.equal(opened.result.url, 'https://example.org/');
});
