import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Workspace } from '../service.mjs';

const turn = { id: 'foreground', source: 'channel', operatorSurface: true, language: 'de-DE' };
async function setup(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'workspace-progress-'));
  const w = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await w.open(); await w.channel.start(async () => {});
  const stream = await w.createStream('operator', { title: 'Controlled timing' });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.after(async () => { await w.stop(); t.mock.timers.reset(); await rm(home, { recursive: true, force: true }); });
  return { w, to: { target: stream.id }, messages: () => w.stream('operator', stream.id).messages,
    saved: () => w.store.change(() => {}) };
}

test('idle time and tool activity never turn into assistant chat messages', async t => {
  const { w, to, messages, saved } = await setup(t);
  await w.channel.turnStatus(to, turn, 'started');
  await w.channel.typing(to, true);
  t.mock.timers.tick(5_001); await saved();
  assert.deepEqual(messages(), []);
  w.channel.turnEvent(to, { type: 'tool', phase: 'start', name: 'read_file', callId: 'main' });
  for (let i = 0; i < 6; i++) { t.mock.timers.tick(120_000); await saved(); }
  assert.deepEqual(messages(), []);
  await w.channel.turnStatus(to, turn, 'completed');
  await w.channel.send(to, 'Fertig.');
  assert.deepEqual(messages().map(message => message.text), ['Fertig.']);
});

test('authored findings remain durable progress, without generated follow-ups', async t => {
  const { w, to, messages, saved } = await setup(t);
  await w.channel.turnStatus(to, turn, 'started');
  const finding = 'Der Export ist vollständig. Zwei Zeilen fehlen im Import; ich prüfe die Zuordnung.';
  w.channel.turnEvent(to, { type: 'text', delta: finding });
  await w.channel.turnEvent(to, { type: 'tool', phase: 'start', name: 'read_file', callId: 'commentary-boundary' });
  for (let i = 0; i < 3; i++) { t.mock.timers.tick(120_000); await saved(); }
  assert.deepEqual(messages().map(({ text, progress }) => ({ text, progress })), [{ text: finding, progress: true }]);
});
