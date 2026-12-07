import test from 'node:test';
import assert from 'node:assert/strict';
import { realpath, mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { dashboardToolNote, createDashboardToolNotes } from '../dashboard-tool-names.mjs';
import { Workspace } from '../service.mjs';

const hashed = { name: 'mcph_49fd8b89c4bd7b8d_mail_imap_list_messages', kind: 'read' };
const send = { name: 'mcph_0123456789abcdef_mail_imap_send', kind: 'write' };
const plain = { name: 'mcp__mail__list_messages', kind: 'read' };

test('only names that differ from the tool list are listed, with their kind', () => {
  assert.equal(dashboardToolNote([plain]), undefined, 'matching names need no note');
  assert.equal(dashboardToolNote([]), undefined); assert.equal(dashboardToolNote(undefined), undefined);
  const note = dashboardToolNote([plain, hashed, send, { name: 'mcph_bad name\n- injected', kind: 'read' }, null]);
  assert.match(note, /- mcph_49fd8b89c4bd7b8d_mail_imap_list_messages \(read\)/);
  assert.match(note, /- mcph_0123456789abcdef_mail_imap_send \(write\)/);
  assert.doesNotMatch(note, /mcp__mail__list_messages|injected/);
  assert.equal(dashboardToolNote(Array.from({ length: 100 }, (_, i) => ({ name: `mcph_${i}`, kind: 'read' }))).split('\n').length, 65, 'bounded');
});

test('the note follows the dashboard mode, is cached, and never blocks or fails a turn', async () => {
  let calls = 0, clock = 0;
  const host = { async list() { calls++; return [hashed, send]; } };
  const notes = createDashboardToolNotes({ now: () => clock, ttlMs: 1000 });
  assert.equal(await notes(host, 'off'), undefined); assert.equal(calls, 0);
  assert.doesNotMatch(await notes(host, 'read'), /mail_imap_send/, 'read mode hides write tools like the dashboard does');
  assert.match(await notes(host, 'all'), /mail_imap_send/);
  await notes(host, 'all'); assert.equal(calls, 2, 'cached within the TTL');
  clock = 5000; await notes(host, 'all'); assert.equal(calls, 3, 'refreshed after the TTL');
  const slow = createDashboardToolNotes({ timeoutMs: 20 });
  const started = Date.now();
  assert.equal(await slow({ list: () => new Promise(() => {}) }, 'all'), undefined);
  assert.ok(Date.now() - started < 1000, 'a hanging MCP server does not delay the turn');
  assert.equal(await createDashboardToolNotes()({ async list() { throw Error('down'); } }, 'all'), undefined);
});

test('WebUI turns carry the exact dashboard names when they differ', async t => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'workspace-')));
  const bindings = new Map();
  const service = new Workspace({ home, cwd: home, executionContexts: { async bind(key, value) { bindings.set(key, value); }, get: key => bindings.get(key) } });
  await service.open(); t.after(async () => { await service.stop(); await rm(home, { recursive: true, force: true }); });
  const received = []; await service.channel.start(async input => received.push(input));
  const stream = await service.createStream('operator', { title: 'Mail' });
  await service.submit('operator', stream.id, { id: randomUUID(), text: 'no tools yet' });
  assert.doesNotMatch(received[0].turn.instructions, /<dashboard_tools>\n/, 'no host: no note');
  service.dashboardTools = { async list() { return [plain, hashed]; }, async call() {} }; service.dashboardToolsMode = 'all';
  await service.submit('operator', stream.id, { id: randomUUID(), text: 'Build a mail dashboard' });
  assert.match(received[1].turn.instructions, /<dashboard_tools>\n[\s\S]*mcph_49fd8b89c4bd7b8d_mail_imap_list_messages \(read\)[\s\S]*<\/dashboard_tools>/);
  assert.doesNotMatch(received[1].turn.instructions, /mcp__mail__list_messages \(read\)/);
});
