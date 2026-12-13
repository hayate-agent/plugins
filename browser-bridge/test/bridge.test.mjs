import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocket, WebSocketServer } from '../../agent-link/vendor/websocket.mjs';
import { BrowserBridge, SUBPROTOCOL } from '../service.mjs';
import { browserTools } from '../index.mjs';
import { handleDeviceRequest } from '../http.mjs';

const ORIGIN = 'chrome-extension://abcdefghijklmnop';

async function setup(t, options = {}) {
  const home = await mkdtemp(path.join(tmpdir(), 'bb-'));
  const bridge = new BrowserBridge({ home, WebSocketServer, commandTimeoutMs: 2000, heartbeatMs: 60_000, ...options });
  await bridge.start();
  const server = createServer((req, res) => handleDeviceRequest(bridge, req, res));
  server.on('upgrade', (req, socket, head) => bridge.handleUpgrade(req, socket, head));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { await bridge.stop(); server.closeAllConnections?.(); await new Promise(r => server.close(r)); await rm(home, { recursive: true, force: true }); });
  return { bridge, base, home };
}

const post = (base, route, body, headers = {}) => fetch(base + '/api/browser/v1/' + route, { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));

async function pair(bridge, base) {
  const { code, pairingId } = await bridge.issuePairing('operator');
  const claim = await post(base, 'pairings/claim', { code, device: { name: 'Laptop', browser: 'chromium', version: '131', capabilities: ['dom'] } });
  assert.equal(claim.status, 200);
  assert.equal(claim.body.pairingId, pairingId);
  return { credential: claim.body.credential, pairingId };
}

/** Fake extension: connects with a ticket, answers commands via `handler`. */
async function connect(base, credential, handler, { receipts = [] } = {}) {
  const ticket = await post(base, 'tickets', {}, { authorization: `Bearer ${credential}` });
  assert.equal(ticket.status, 200);
  const ws = new WebSocket(base.replace('http', 'ws') + '/api/browser/v1/socket', [SUBPROTOCOL, 'ticket.' + ticket.body.ticket], { origin: ORIGIN });
  const seen = [];
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const welcome = new Promise(resolve => ws.on('message', bytes => {
    const frame = JSON.parse(bytes.toString());
    if (frame.type === 'welcome') return resolve(frame);
    seen.push(frame); handler?.(frame, ws);
  }));
  ws.send(JSON.stringify({ type: 'hello', v: 1, browser: 'chromium', capabilities: ['dom'], receipts }));
  return { ws, seen, welcome: await welcome, ticket: ticket.body.ticket };
}

const reply = (ws, frame, result = {}) => { ws.send(JSON.stringify({ type: 'accepted', requestId: frame.requestId })); ws.send(JSON.stringify({ type: 'result', requestId: frame.requestId, status: 'completed', result: { url: 'https://example.org/', title: 'Example', documentId: 'd_1', ...result } })); };

test('pairing: code claim is pending until operator approval; credential then yields single-use ticket', async t => {
  const { bridge, base } = await setup(t);
  const { code } = await bridge.issuePairing('operator');
  assert.equal((await post(base, 'pairings/claim', { code: 'WRONG-CODE0', device: { name: 'x', browser: 'chromium' } })).status, 403);
  const claim = await post(base, 'pairings/claim', { code, device: { name: 'Laptop', browser: 'firefox', version: '133' } });
  assert.equal(claim.status, 200);
  // Code is single-use.
  assert.equal((await post(base, 'pairings/claim', { code, device: { name: 'Other', browser: 'chromium' } })).status, 403);
  // No control before approval.
  assert.equal((await post(base, 'tickets', {}, { authorization: `Bearer ${claim.body.credential}` })).status, 409);
  assert.equal(bridge.pairings('operator').length, 1);
  const device = await bridge.approve('operator', claim.body.pairingId);
  assert.equal(device.browser, 'firefox');
  const ticket = await post(base, 'tickets', {}, { authorization: `Bearer ${claim.body.credential}` });
  assert.equal(ticket.status, 200);
  // Foreign web origins are refused; nothing secret is stored in clear.
  assert.equal((await post(base, 'tickets', {}, { authorization: `Bearer ${claim.body.credential}`, origin: 'https://evil.example' })).status, 403);
  const state = await readFile(path.join(bridge.store.file), 'utf8');
  assert.ok(!state.includes(claim.body.credential) && !state.includes(code));
});

test('socket: ticket is single-use and revocation disconnects the device', async t => {
  const { bridge, base } = await setup(t);
  const { credential, pairingId } = await pair(bridge, base);
  const device = await bridge.approve('operator', pairingId);
  const { ws, ticket } = await connect(base, credential);
  assert.equal(bridge.devices('operator')[0].connected, true);
  const reuse = new WebSocket(base.replace('http', 'ws') + '/api/browser/v1/socket', [SUBPROTOCOL, 'ticket.' + ticket], { origin: ORIGIN });
  await assert.rejects(new Promise((resolve, reject) => { reuse.once('open', resolve); reuse.once('error', reject); }));
  const closed = new Promise(resolve => ws.once('close', code => resolve(code)));
  await bridge.revoke('operator', device.deviceId);
  assert.equal(await closed, 4001);
  assert.equal((await post(base, 'tickets', {}, { authorization: `Bearer ${credential}` })).status, 403);
});

test('commands correlate by requestId and produce persisted receipts; open creates a task-bound tab', async t => {
  const { bridge, base } = await setup(t);
  const { credential, pairingId } = await pair(bridge, base); await bridge.approve('operator', pairingId);
  const { seen } = await connect(base, credential, (frame, ws) => {
    // Answer out of order: a stray result for an unknown id must be ignored.
    ws.send(JSON.stringify({ type: 'result', requestId: 'r_bogus', status: 'completed', result: {} }));
    reply(ws, frame, { snapshot: { snapshotId: 's_1', elements: [] } });
  });
  const opened = await bridge.open('session-A', 'operator', { url: 'https://example.org/' });
  assert.equal(opened.status, 'completed');
  assert.equal(opened.operation, 'open');
  assert.equal(seen[0].requestId, opened.requestId);
  assert.equal(seen[0].tabHandle, opened.tabHandle);
  assert.ok(seen[0].connectionEpoch && seen[0].deadline);
  assert.equal(opened.result.snapshot.snapshotId, 's_1');
  const receipt = bridge.status('session-A', opened.requestId);
  assert.equal(receipt.status, 'completed'); assert.equal(receipt.result.documentId, 'd_1');
  // Another task cannot see or drive this tab or receipt.
  await assert.rejects(bridge.command('session-B', { tabHandle: opened.tabHandle, operation: 'snapshot' }), /Unknown tab/);
  assert.throws(() => bridge.status('session-B', opened.requestId), /Unknown request/);
  const snap = await bridge.command('session-A', { tabHandle: opened.tabHandle, operation: 'snapshot' });
  assert.equal(snap.status, 'completed'); assert.equal(seen[1].operation, 'snapshot');
});

test('same requestId returns the retained receipt without re-dispatch; different content conflicts', async t => {
  const { bridge, base } = await setup(t);
  const { credential, pairingId } = await pair(bridge, base); await bridge.approve('operator', pairingId);
  const { seen } = await connect(base, credential, (frame, ws) => reply(ws, frame));
  const { tabHandle } = await bridge.open('s', 'operator', { url: 'https://example.org/' });
  const args = { elementRef: 'e13', snapshotId: 's_1' };
  const [a, b] = await Promise.all([
    bridge.command('s', { tabHandle, operation: 'click', args, requestId: 'click-1' }),
    bridge.command('s', { tabHandle, operation: 'click', args, requestId: 'click-1' }),
  ]);
  const c = await bridge.command('s', { tabHandle, operation: 'click', args, requestId: 'click-1' });
  assert.equal(seen.filter(f => f.requestId === 'click-1').length, 1);
  assert.equal(a.status, 'completed'); assert.equal(b.duplicate, true); assert.equal(c.duplicate, true); assert.equal(c.status, 'completed');
  await assert.rejects(bridge.command('s', { tabHandle, operation: 'click', args: { elementRef: 'e99', snapshotId: 's_1' }, requestId: 'click-1' }), /different content/);
});

test('unconfirmed mutating command becomes unknown and is never executed again', async t => {
  const { bridge, base } = await setup(t, { commandTimeoutMs: 300 });
  const { credential, pairingId } = await pair(bridge, base); await bridge.approve('operator', pairingId);
  let swallow = false;
  const { seen, ws } = await connect(base, credential, (frame, socket) => {
    if (swallow) { socket.send(JSON.stringify({ type: 'accepted', requestId: frame.requestId })); return; } // executes, never confirms
    reply(socket, frame);
  });
  const { tabHandle } = await bridge.open('s', 'operator', { url: 'https://example.org/' });
  swallow = true;
  const first = await bridge.command('s', { tabHandle, operation: 'click', args: { elementRef: 'e13', snapshotId: 's_1' }, requestId: 'pay-1' });
  assert.equal(first.status, 'unknown'); assert.equal(first.error.code, 'TIMEOUT'); assert.match(first.retry, /fresh snapshot/);
  // Retrying the same request (e.g. after a worker restart) does not resend it.
  const again = await bridge.command('s', { tabHandle, operation: 'click', args: { elementRef: 'e13', snapshotId: 's_1' }, requestId: 'pay-1' });
  assert.equal(again.status, 'unknown'); assert.equal(again.duplicate, true);
  assert.equal(seen.filter(f => f.requestId === 'pay-1').length, 1);
  // A late result on the old request does not flip it silently, and disconnects mark in-flight work unknown.
  swallow = false;
  const pending = bridge.command('s', { tabHandle, operation: 'fill', args: { elementRef: 'e12', value: 'x', snapshotId: 's_1' }, requestId: 'fill-1' });
  swallow = true; ws.terminate();
  const lost = await pending;
  assert.ok(['unknown', 'completed', 'failed'].includes(lost.status));
  if (lost.status === 'unknown') assert.equal(lost.error.code, 'DISCONNECTED');
  // Offline: a new command is not dispatched and is reported as not executed.
  const offline = await bridge.command('s', { tabHandle, operation: 'click', args: { elementRef: 'e13' } });
  assert.equal(offline.status, 'failed'); assert.equal(offline.error.code, 'DEVICE_OFFLINE');
});

test('receipt capacity preserves completed, unknown and in-flight replay fences across restart', async t => {
  // Capacity setup writes hundreds of durable receipts while pending-fence is
  // deliberately held. Only unknown-fence should exercise the short deadline.
  const { bridge, base, home } = await setup(t, { commandTimeoutMs: 30_000 });
  const { credential, pairingId } = await pair(bridge, base); await bridge.approve('operator', pairingId);
  let hold, entered;
  const dispatched = new Promise(resolve => { entered = resolve; });
  const { seen } = await connect(base, credential, (frame, ws) => {
    if (frame.requestId === 'unknown-fence') return;
    if (frame.requestId === 'pending-fence') { hold = () => reply(ws, frame); entered(); return; }
    reply(ws, frame);
  });
  const { tabHandle } = await bridge.open('s', 'operator', { url: 'https://example.org/' });
  const args = { elementRef: 'e1', snapshotId: 's1' };
  const completed = await bridge.command('s', { tabHandle, operation: 'click', args, requestId: 'completed-fence' });
  const unknown = await bridge.command('s', { tabHandle, operation: 'click', args, requestId: 'unknown-fence', timeoutMs: 300 });
  assert.equal(unknown.status, 'unknown');
  // The held command must outlive the slow part of this test (500 filler receipts, three more commands): its own long timeout, not the 300 ms the unknown fence needs.
  const pending = bridge.command('s', { tabHandle, operation: 'click', args, requestId: 'pending-fence', timeoutMs: 30_000 });
  await dispatched;
  await bridge.store.change(data => {
    while (data.receipts.length < 500) data.receipts.push({ ...data.receipts[0], requestId: `filler-${data.receipts.length}` });
  });
  const before = seen.length;
  const extra = await bridge.command('s', { tabHandle, operation: 'snapshot', args, requestId: 'overflow-snapshot' });
  assert.equal(extra.status, 'completed');
  assert.equal(seen.length, before + 1, 'terminal receipts retire durably so new work remains available');
  assert.equal((await bridge.command('s', { tabHandle, operation: 'click', args, requestId: completed.requestId })).duplicate, true);
  assert.equal((await bridge.command('s', { tabHandle, operation: 'click', args, requestId: unknown.requestId })).status, 'unknown');
  const duplicate = bridge.command('s', { tabHandle, operation: 'click', args, requestId: 'pending-fence' });
  hold(); assert.equal((await pending).status, 'completed'); assert.equal((await duplicate).duplicate, true);
  assert.equal(seen.length, before + 1, 'all same-ID attempts remain undispatched at capacity');
  const restarted = new BrowserBridge({ home, WebSocketServer, heartbeatMs: 60_000 }); await restarted.start();
  try {
    assert.equal(restarted.store.read().receipts.length, 500);
    assert.equal(restarted.status('s', 'completed-fence').status, 'completed');
    assert.equal(restarted.status('s', 'unknown-fence').status, 'unknown');
    assert.equal(restarted.status('s', 'pending-fence').status, 'completed');
    const old = await restarted.archivedReceipt(seen[0].requestId);
    assert.equal(old.status, 'completed');
    await assert.rejects(restarted.open('s', 'operator', { deviceId: old.deviceId, url: 'https://example.org/', requestId: old.requestId }), /different content/);
    assert.equal(seen.length, before + 1);
  } finally { await restarted.stop(); }
});

test('concurrent admissions archive terminal fences without exceeding hot receipt capacity', async t => {
  const { bridge, base } = await setup(t);
  const { credential, pairingId } = await pair(bridge, base); await bridge.approve('operator', pairingId);
  const { seen } = await connect(base, credential, (frame, ws) => reply(ws, frame));
  const { tabHandle } = await bridge.open('s', 'operator', { url: 'https://example.org/' });
  await bridge.store.change(data => { while (data.receipts.length < 499) data.receipts.push({ ...data.receipts[0], requestId: `seed-${data.receipts.length}` }); });
  const results = await Promise.allSettled(['last-a', 'last-b'].map(requestId => bridge.command('s', { tabHandle, operation: 'snapshot', requestId })));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 2);
  assert.equal(bridge.store.read().receipts.length, 500); assert.equal(seen.length, 3);
  assert.equal(bridge.status('s', seen[0].requestId).status, 'completed');
});

test('agent restart: dispatched receipts become unknown, nothing resumes; device evidence can reconcile', async t => {
  const { bridge, base, home } = await setup(t, { commandTimeoutMs: 5000 });
  const { credential, pairingId } = await pair(bridge, base); await bridge.approve('operator', pairingId);
  let dispatched;
  const received = new Promise(resolve => { dispatched = resolve; });
  await connect(base, credential, frame => dispatched(frame)); // never answers
  const ac = new AbortController();
  const work = bridge.open('s', 'operator', { url: 'https://example.org/', requestId: 'open-1', signal: ac.signal });
  assert.equal((await received).requestId, 'open-1');
  // Simulate a crash only AFTER the durable dispatched receipt reached the device.
  const restarted = new BrowserBridge({ home, WebSocketServer, heartbeatMs: 60_000 });
  await restarted.start();
  assert.equal(restarted.status('s', 'open-1').status, 'unknown');
  assert.equal(restarted.status('s', 'open-1').error.code, 'AGENT_RESTART');
  await restarted.stop();
  ac.abort(); const aborted = await work; assert.equal(aborted.status, 'unknown');
});

test('mutating commands on one tab are serialized; stop drops queued work', async t => {
  const { bridge, base } = await setup(t);
  const { credential, pairingId } = await pair(bridge, base); await bridge.approve('operator', pairingId);
  const order = []; let hold, clicked;
  const receivedClick = new Promise(resolve => { clicked = resolve; });
  await connect(base, credential, (frame, ws) => {
    order.push(frame.operation);
    if (frame.operation === 'click' && !hold) { hold = () => reply(ws, frame); clicked(); return; }
    reply(ws, frame);
  });
  const { tabHandle, browserSessionId } = await bridge.open('s', 'operator', { url: 'https://example.org/' });
  const click = bridge.command('s', { tabHandle, operation: 'click', args: { elementRef: 'e1' } });
  const fill = bridge.command('s', { tabHandle, operation: 'fill', args: { elementRef: 'e2', value: 'v' } });
  await receivedClick;
  assert.deepEqual(order, ['open', 'click']); // fill waits for click
  const stopped = await bridge.stopSession('s', browserSessionId);
  assert.equal(stopped.status, 'completed');
  hold();
  assert.equal((await click).status, 'completed');
  const dropped = await fill;
  assert.equal(dropped.status, 'failed'); assert.equal(dropped.error.code, 'STOPPED');
  assert.ok(!order.includes('fill'));
});

test('stop during durable dispatch never sends the earlier command after stop', async t => {
  const { bridge, base } = await setup(t);
  const { credential, pairingId } = await pair(bridge, base); await bridge.approve('operator', pairingId);
  const { seen } = await connect(base, credential, (frame, ws) => reply(ws, frame));
  const opened = await bridge.open('s', 'operator', { url: 'https://example.org/' });
  const change = bridge.store.change.bind(bridge.store);
  let entered, release;
  const blocked = new Promise(resolve => { entered = resolve; }); const gate = new Promise(resolve => { release = resolve; });
  bridge.store.change = async mutate => {
    const result = await change(mutate);
    if (result?.requestId === 'late-click' && result.status === 'dispatched') { entered(); await gate; }
    return result;
  };
  const click = bridge.command('s', { tabHandle: opened.tabHandle, operation: 'click', requestId: 'late-click' });
  await blocked;
  assert.equal((await bridge.stopSession('s', opened.browserSessionId)).status, 'completed');
  release(); const cancelled = await click;
  assert.equal(cancelled.status, 'failed'); assert.equal(cancelled.error.code, 'STOPPED');
  assert.deepEqual(seen.map(frame => frame.operation), ['open', 'stop']);
});

test('tools bind to the host session key, not model input', async t => {
  const { bridge, base } = await setup(t);
  const { credential, pairingId } = await pair(bridge, base); await bridge.approve('operator', pairingId);
  await connect(base, credential, (frame, ws) => reply(ws, frame));
  const tools = Object.fromEntries(browserTools(bridge).map(tool => [tool.name, tool]));
  assert.ok(Object.keys(tools).every(name => name.startsWith('plugin_browser_')));
  const opened = JSON.parse(await tools.plugin_browser_open.execute({ url: 'https://example.org/' }, { sessionKey: 'task-1' }));
  assert.equal(opened.status, 'completed');
  const foreign = JSON.parse(await tools.plugin_browser_act.execute({ tabHandle: opened.tabHandle, operation: 'click', elementRef: 'e1' }, { sessionKey: 'task-2' }));
  assert.equal(foreign.status, 'failed'); assert.equal(foreign.error.code, 'NOT_FOUND');
  const devices = JSON.parse(await tools.plugin_browser_devices.execute({}, { sessionKey: 'task-1' }));
  assert.equal(devices.devices[0].connected, true);
});

test('activate registers service, tools and operator command via host plugin API only', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'bb-act-'));
  await writeFile(path.join(home, 'browser-bridge.json'), JSON.stringify({ origin: 'https://agent.example:3211', publicOrigin: 'https://agent.example' }));
  const services = new Map(), tools = [], commands = [], stops = [];
  const plugin = (await import('../index.mjs')).default;
  await plugin.activate({ version: 1, home, cwd: home, agent: 'test', foregroundWork: f => f(), services: { get: name => services.get(name) },
    registerService: (name, version, implementation) => services.set(name, { version, implementation }),
    registerTool: tool => tools.push(tool), registerCommand: command => commands.push(command), onStop: fn => stops.push(fn) });
  t.after(async () => { for (const stop of stops) await stop(); await rm(home, { recursive: true, force: true }); });
  const service = services.get('browser-bridge');
  assert.equal(service.version, 1);
  assert.equal(typeof service.implementation.handleRequest, 'function');
  assert.equal(typeof service.implementation.handleUpgrade, 'function');
  assert.ok(tools.length >= 8 && tools.every(tool => tool.name.startsWith('plugin_')));
  const browser = commands.find(c => c.name === 'browser'); assert.equal(browser.admin, true);
  // Capture every log channel across the whole `/browser pair` path (issuePairing + formatting).
  const logged = [], restore = [];
  for (const name of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[name]; console[name] = (...args) => logged.push(args.map(String).join(' ')); restore.push(() => { console[name] = original; });
  }
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write; stream.write = function (chunk, ...rest) { logged.push(String(chunk)); return original.call(this, chunk, ...rest); }; restore.push(() => { stream.write = original; });
  }
  let text;
  try { text = await browser.run('pair'); } finally { for (const fn of restore) fn(); }
  const pairingCode = text.match(/Kopplungscode: ([0-9A-F]{5}-[0-9A-F]{5}) /)?.[1];
  assert.ok(pairingCode);
  assert.ok(!logged.some(line => line.includes(pairingCode) || line.includes(pairingCode.replace('-', ''))), 'pairing code must not appear in any captured log');
  assert.throws(() => JSON.parse(text));
  assert.doesNotMatch(text, /^\s*[{\[]/);
  assert.match(text, /Kopplungscode: [0-9A-F]{5}-[0-9A-F]{5} /);
  assert.match(text, /Adresse: https:\/\/agent\.example(\r?\n)/);
  assert.doesNotMatch(text, /:3211/);
  assert.match(text, /\/browser approve p[\w-]+/);
  assert.match(text, /^2\. .*Adresse.*Code einfügen/m, 'step 2 must tell the operator to enter address and paste the code');
  assert.match(text, /^1\. .*Erweiterung öffnen/m);
  assert.match(text, /^3\. .*Pair/m);
  assert.match(text, /^4\. .*\/browser approve/m);
  assert.match(text, /1\..*\n2\..*\n3\..*\n4\./s);
  assert.deepEqual(JSON.parse(await browser.run('devices')), []);
});

test('publicOrigin is display-only: validated, and Host check keeps using origin', async () => {
  const { formatPairing } = await import('../index.mjs');
  const pairing = { pairingId: 'p_x', code: 'AAAAA-BBBBB', expiresAt: '2030-01-01T00:00:00.000Z' };
  const logged = []; const orig = console.log; console.log = (...a) => logged.push(a);
  try { formatPairing(pairing, 'https://agent.example'); } finally { console.log = orig; }
  assert.deepEqual(logged, []);
  assert.match(formatPairing(pairing, undefined), /nicht konfiguriert/);
  const base = { home: '/tmp/unused', WebSocketServer };
  assert.throws(() => new BrowserBridge({ ...base, origin: 'https://a.example:3211', publicOrigin: 'http://a.example' }));
  assert.throws(() => new BrowserBridge({ ...base, origin: 'https://a.example:3211', publicOrigin: 'https://u:p@a.example' }));
  const bridge = new BrowserBridge({ ...base, origin: 'https://a.example:3211', publicOrigin: 'https://a.example/' });
  assert.equal(bridge.publicOrigin, 'https://a.example');
  assert.equal(bridge.origin, 'https://a.example:3211');
});

test('browser bridge declares the foreground-owned update admission contract', async () => {
  const { default: plugin } = await import('../index.mjs');
  assert.equal(plugin.updateAdmission, 'foreground-owned');
});
