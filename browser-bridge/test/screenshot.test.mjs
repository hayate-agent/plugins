import test from 'node:test';
import assert from 'node:assert/strict';
import plugin, { browserTools, BridgeError } from '../index.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=';
function tool(command) { return browserTools({ command }).find(t => t.name === 'plugin_browser_screenshot'); }
const context = { sessionKey: 'task-a' };
test('plugin activation registers the screenshot tool with the host', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'bb-registration-'));
  const cleanup = [];
  t.after(async () => { for (const stop of cleanup) await stop(); await rm(home, { recursive: true, force: true }); });
  const tools = [];
  await plugin.activate({
    home, foregroundWork: f => f(), services: {}, registerService() {}, registerCommand() {},
    onStop(fn) { cleanup.push(fn); }, registerTool(tool) { tools.push(tool); },
  });
  const registered = tools.filter(tool => tool.name === 'plugin_browser_screenshot');
  assert.equal(registered.length, 1);
  assert.deepEqual(registered[0].parameters.required, ['tabHandle']);
  assert.equal(typeof registered[0].execute, 'function');
});
test('screenshot returns native PNG plus receipt metadata, not base64 text', async () => {
  const t = tool(async (session, input) => {
    assert.equal(session, 'task-a');
    assert.equal(input.operation, 'screenshot');
    assert.equal(input.tabHandle, 'tab-a');
    assert.equal(input.requestId, 'capture-a');
    return { status: 'completed', requestId: 'capture-a', result: { mime: 'image/png', base64: png } };
  });
  const r = await t.execute({ tabHandle: 'tab-a', requestId: 'capture-a' }, context);
  assert.deepEqual(r.content[1], { type: 'image', data: png, mimeType: 'image/png' });
  assert.doesNotMatch(r.content[0].text, /base64|iVBOR/);
});
test('invalid MIME, payload and oversized screenshots never become image parts', async () => {
  for (const result of [{ mime: 'text/html', base64: png }, { mime: 'image/png', base64: 'abcd' }, { mime: 'image/png', base64: 'A'.repeat(3 * 1024 * 1024 + 4) }]) {
    const r = await tool(async () => ({ status: 'completed', result })).execute({}, context);
    assert.equal(JSON.parse(r).error.code, 'INVALID_SCREENSHOT');
  }
});
test('failed, unknown and duplicate receipts are returned without recapture', async () => {
  for (const receipt of [{ status: 'failed', error: { code: 'CDP_NOT_GRANTED' } }, { status: 'unknown' }, { status: 'completed', duplicate: true, result: {} }]) {
    let calls = 0;
    const r = JSON.parse(await tool(async () => { calls++; return receipt; }).execute({}, context));
    assert.equal(calls, 1);
    assert.equal(r.status, receipt.status);
    if (receipt.duplicate) assert.equal(r.imageAvailable, false);
  }
});
test('ownership errors remain structured failures; pre-aborted requests never dispatch', async () => {
  const t = tool(async () => { throw new BridgeError('NOT_FOUND', 'Unknown tab'); });
  assert.equal(JSON.parse(await t.execute({}, context)).error.code, 'NOT_FOUND');
  let calls = 0;
  await assert.rejects(tool(async () => { calls++; }).execute({}, { ...context, signal: AbortSignal.abort() }), /cancelled/);
  assert.equal(calls, 0);
});
