import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { Workspace } from '../service.mjs';

test('a WebUI message carries its first durable send time, unchanged on retry', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'sent-at-'));
  const workspace = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await workspace.open();
  const delivered = [];
  let fail = true;
  await workspace.channel.start(async input => { if (fail) { fail = false; throw Error('host busy'); } delivered.push(input); });
  t.after(async () => { await workspace.stop(); await rm(home, { recursive: true, force: true }); });
  const stream = await workspace.createStream('operator', { title: 'STA' });
  const message = { id: randomUUID(), text: 'heute Abend nach 18 Uhr' };
  const before = Date.now();
  await assert.rejects(workspace.submit('operator', stream.id, message));
  const recorded = workspace.stream('operator', stream.id).messages.find(m => m.id === message.id).at;
  await new Promise(resolve => setTimeout(resolve, 20));
  await workspace.submit('operator', stream.id, message);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].sentAt, recorded, 'retry keeps the original send time');
  assert.ok(recorded >= before && recorded <= Date.now());
});
