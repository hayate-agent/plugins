import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { Workspace } from '../service.mjs';

async function chat(t) {
 const home = await mkdtemp(path.join(os.tmpdir(), 'workspace-commentary-'));
 const workspace = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
 await workspace.open(); await workspace.channel.start(async () => {});
 t.after(async () => { await workspace.stop(); await rm(home, { recursive: true, force: true }); });
 const stream = await workspace.createStream('operator', { title: 'Commentary' });
 const to = { target: stream.id }, events = [];
 workspace.events.subscribe(event => events.push(event));
 return { workspace, stream, to, home, events };
}
const text = delta => ({ type: 'text', delta });
const tool = phase => ({ type: 'tool', phase, name: 'bash', callId: 'call-1' });

test('final answer keeps the first-token order across newer durable user messages', async t => {
 const { workspace, stream, to, events } = await chat(t);
 await workspace.channel.typing(to, true);
 workspace.channel.turnEvent(to, text('Earlier answer'));
 const started = workspace.page('operator', stream.id).activity.textAt;
 assert.ok(started > 0);
 await workspace.submit('operator', stream.id, { id: randomUUID(), text: 'Newer input' });
 await workspace.channel.typing(to, false);
 await workspace.channel.send(to, 'Earlier answer');
 const entry = workspace.page('operator', stream.id).messages.find(message => message.role === 'assistant');
 assert.equal(entry.order, started);
 assert.ok(entry.at >= started);
 assert.equal(events.find(event => event.kind === 'text.delta').data.at, started);
 assert.equal(events.find(event => event.data.message?.id === entry.id).data.message.order, started);
});

test('pre-tool assistant text becomes durable history before a later user input; final answer is not duplicated', async t => {
 const { workspace, stream, to, home, events } = await chat(t);
 await workspace.channel.typing(to, true);
 workspace.channel.turnEvent(to, text('Ich prüfe zuerst den '));
 workspace.channel.turnEvent(to, text('unterbrochenen Lauf.'));
 await workspace.channel.turnEvent(to, tool('start'));
 await workspace.submit('operator', stream.id, { id: randomUUID(), text: 'JA?! DU SOLLST DAS AUSROLLEN?!' });
 const page = workspace.page('operator', stream.id);
 assert.deepEqual(page.messages.map(message => [message.role, message.text]), [
  ['assistant', 'Ich prüfe zuerst den unterbrochenen Lauf.'], ['user', 'JA?! DU SOLLST DAS AUSROLLEN?!'],
 ]);
 assert.ok(page.messages[0].id, 'a persisted assistant message has the identity needed for hover actions');
 assert.equal(page.activity.text, '', 'the older text is not resurrected in the live tail on re-read');
 const stored = JSON.parse(await readFile(path.join(home, 'workspace/state.json'), 'utf8'));
 assert.equal(stored.streams[0].messages[0].text, page.messages[0].text);
 const end = events.findIndex(event => event.kind === 'message.end');
 const append = events.findIndex(event => event.kind === 'entry.appended' && event.data.message.role === 'assistant');
 assert.ok(end >= 0 && append > end, 'clear the consumed preview before its durable append');
 assert.equal(events[append].data.preserveLive, true, 'a delayed durable append cannot clear newer live output');
 workspace.channel.turnEvent(to, tool('end'));
 workspace.channel.turnEvent(to, text('Deployment abgeschlossen.'));
 await workspace.channel.typing(to, false);
 await workspace.channel.send(to, 'Deployment abgeschlossen.');
 assert.deepEqual(workspace.page('operator', stream.id).messages.map(message => message.text), [
  'Ich prüfe zuerst den unterbrochenen Lauf.', 'JA?! DU SOLLST DAS AUSROLLEN?!', 'Deployment abgeschlossen.',
 ]);
 assert.equal(workspace.stream('operator', stream.id).activity, null);
});

test('parallel tool starts do not duplicate commentary; unrelated progress does not consume new text', async t => {
 const { workspace, stream, to, events } = await chat(t);
 await workspace.channel.typing(to, true);
 workspace.channel.turnEvent(to, text('Checking ports.'));
 const first = workspace.channel.turnEvent(to, tool('start'));
 const second = workspace.channel.turnEvent(to, { ...tool('start'), callId: 'call-2' });
 workspace.channel.turnEvent(to, text('Newer model output.'));
 await Promise.all([first, second]);
 await workspace.channel.send(to, 'Worker progress', { presentation: 'progress' });
 assert.deepEqual(workspace.page('operator', stream.id).messages.map(message => message.text), ['Checking ports.', 'Worker progress']);
 assert.equal(workspace.stream('operator', stream.id).activity.text, 'Newer model output.');
 const progress = events.find(event => event.kind === 'entry.appended' && event.data.message.text === 'Worker progress');
 assert.equal(progress.data.preserveLive, true);
});

test('a transient persistence error retries the same commentary without clobbering newer output', async t => {
 const { workspace, stream, to, events } = await chat(t);
 await workspace.channel.typing(to, true);
 workspace.channel.turnEvent(to, text('Recover this commentary.'));
 const change = workspace.store.change.bind(workspace.store);
 let failed = false;
 workspace.store.change = mutator => {
  if (!failed) { failed = true; return Promise.reject(Error('temporary disk error')); }
  return change(mutator);
 };
 const saved = workspace.channel.turnEvent(to, tool('start'));
 workspace.channel.turnEvent(to, text('Newer output must survive.'));
 await saved;
 assert.equal(failed, true);
 assert.equal(workspace.stream('operator', stream.id).activity.text, 'Newer output must survive.');
 assert.deepEqual(workspace.page('operator', stream.id).messages.map(message => message.text), ['Recover this commentary.']);
 assert.equal(events.filter(event => event.kind === 'entry.appended' && event.data.message.text === 'Recover this commentary.').length, 1);
});

test('persistent write failure retains commentary for a later send, without replaying agent work', async t => {
 const { workspace, stream, to } = await chat(t);
 await workspace.channel.typing(to, true);
 workspace.channel.turnEvent(to, text('Retained until storage recovers.'));
 const change = workspace.store.change.bind(workspace.store);
 workspace.store.change = () => Promise.reject(Error('disk unavailable'));
 await assert.rejects(workspace.channel.turnEvent(to, tool('start')), /disk unavailable/);
 workspace.channel.turnEvent(to, text('New live segment.'));
 workspace.store.change = change;
 await workspace.channel.send(to, 'Separate progress', { presentation: 'progress' });
 assert.deepEqual(workspace.page('operator', stream.id).messages.map(message => message.text), ['Retained until storage recovers.', 'Separate progress']);
 assert.equal(workspace.stream('operator', stream.id).activity.text, 'New live segment.');
});

test('silent commentary does not become an actionable message', async t => {
 const { workspace, stream, to } = await chat(t);
 await workspace.channel.typing(to, true);
 workspace.channel.turnEvent(to, text('NO_REPLY'));
 await workspace.channel.turnEvent(to, tool('start'));
 assert.deepEqual(workspace.page('operator', stream.id).messages, []);
 assert.equal(workspace.stream('operator', stream.id).activity.text, '');
});
