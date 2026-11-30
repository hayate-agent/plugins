import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { WebUIChannel } from '../index.mjs';

test('auto-derived chat title never ends in a lone high surrogate', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'webui-title-'));
  const channel = new WebUIChannel({ home, port: 0 });
  await channel.start(async () => {});
  t.after(async () => { await channel.stop(); await rm(home, { recursive: true, force: true }); });
  const chat = await (await fetch(channel.url + '/api/chats', { method: 'POST', headers: { Origin: channel.url, 'Content-Type': 'application/json', 'X-Hayate-WebUI': '1' }, body: '{}' })).json();
  const text = 'a'.repeat(71) + '😀 tail';
  const res = await fetch(channel.url + `/api/chats/${chat.id}/messages`, { method: 'POST', headers: { Origin: channel.url, 'Content-Type': 'application/json', 'X-Hayate-WebUI': '1' }, body: JSON.stringify({ id: randomUUID(), text }) });
  assert.ok(res.status < 300, `status ${res.status}`);
  const store = JSON.parse(await readFile(path.join(home, 'webui/conversations.json'), 'utf8'));
  const title = store.chats[0].title;
  assert.equal(title.isWellFormed(), true, 'title must be well-formed UTF-16');
  assert.ok(title.length <= 72);
});
