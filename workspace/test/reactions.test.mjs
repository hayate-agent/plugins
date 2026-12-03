import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { Workspace } from '../service.mjs';
import { workspaceRequest } from '../../agent-link/workspace-protocol.mjs';

// Emoji reactions (`reactions-v1`): the emoji hangs on the message. An emoji that only acknowledges (thumbs up, check ...) does not wake the agent
// (the work is simply done); any other emoji reaches it like an ordinary reply to that message.
async function setup(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'react-'));
  const delivered = [];
  const workspace = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await workspace.open(); await workspace.channel.start(async input => { delivered.push(input); });
  t.after(async () => { await workspace.stop(); await rm(home, { recursive: true, force: true }); });
  const stream = await workspace.createStream('operator', { title: 'Chat' });
  const id = randomUUID();
  await workspace.submit('operator', stream.id, { id, text: 'Ist das im Briefing?' });
  await workspace.channel.send({ target: stream.id }, 'Ja, unter Cegos.');
  delivered.length = 0;
  const messages = () => workspace.stream('operator', stream.id).messages;
  return { workspace, stream, delivered, messages, answer: () => messages().find(m => m.role === 'assistant'), question: id };
}

test('an acknowledging emoji hangs on the message and does NOT wake the agent', async t => {
  const { workspace, stream, delivered, answer } = await setup(t);
  const result = await workspace.reactToMessage('operator', stream.id, { messageId: answer().id, emoji: '👍' });
  assert.equal(result.changed, true); assert.equal(result.woke, false);
  assert.deepEqual(answer().reactions.map(r => r.emoji), ['👍']);
  assert.equal(delivered.length, 0, 'no turn was started for a thumbs up');
});

test('any other emoji reaches the agent as a reply that names the message it hangs on, once', async t => {
  const { workspace, stream, delivered, answer } = await setup(t);
  const result = await workspace.reactToMessage('operator', stream.id, { messageId: answer().id, emoji: '🤔' });
  assert.equal(result.woke, true);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].text, /Reaction 🤔 on your message: "Ja, unter Cegos\."/);
  assert.match(delivered[0].text, /NO_REPLY/, 'the agent is told it may stay silent when there is nothing to add');
  assert.equal(delivered[0].sender, 'operator', 'it is the operator speaking, like a typed reply');
  assert.deepEqual(answer().reactions.map(r => r.emoji), ['🤔']);
});

test('clients get the message again with its reactions as a live event, not a reload', async t => {
  const { workspace, stream, answer } = await setup(t);
  const seen = [];
  const original = workspace.events.append.bind(workspace.events);
  workspace.events.append = (id, kind, data) => { seen.push([kind, data]); return original(id, kind, data); };
  await workspace.reactToMessage('operator', stream.id, { messageId: answer().id, emoji: '👍' });
  const appended = seen.filter(([kind]) => kind === 'entry.appended');
  assert.equal(appended.length, 1); assert.deepEqual(appended[0][1].message.reactions.map(r => r.emoji), ['👍']);
  assert.equal(appended[0][1].message.id, answer().id);
  assert.equal(seen.some(([kind]) => kind === 'history.reset'), false);
  await workspace.reactToMessage('operator', stream.id, { messageId: answer().id, emoji: '👍' });
  assert.equal(seen.filter(([kind]) => kind === 'entry.appended').length, 1, 'a retry that changes nothing announces nothing');
});

test('a reaction on MY message says so', async t => {
  const { workspace, stream, delivered, question } = await setup(t);
  await workspace.reactToMessage('operator', stream.id, { messageId: question, emoji: '🤔' });
  assert.match(delivered[0].text, /Reaction 🤔 on my message: "Ist das im Briefing\?"/);
});

test('a retried request changes nothing and wakes nobody twice; remove takes it back; other emojis stack', async t => {
  const { workspace, stream, delivered, answer } = await setup(t);
  const react = (emoji, extra = {}) => workspace.reactToMessage('operator', stream.id, { messageId: answer().id, emoji, ...extra });
  await react('🤔');
  const again = await react('🤔');
  assert.equal(again.changed, false); assert.equal(again.woke, false); assert.equal(delivered.length, 1, 'the retry did not wake the agent again');
  assert.deepEqual(answer().reactions.map(r => r.emoji), ['🤔'], 'and did not take it back');
  await react('😂'); assert.deepEqual(answer().reactions.map(r => r.emoji), ['🤔', '😂']);
  const back = await react('🤔', { remove: true });
  assert.equal(back.changed, true); assert.equal(back.woke, false); assert.deepEqual(answer().reactions.map(r => r.emoji), ['😂']);
  const twice = await react('🤔', { remove: true }); assert.equal(twice.changed, false, 'removing what is not there is a no-op');
  assert.equal(delivered.length, 2, 'only the two additions woke the agent');
});

test('only a real emoji, at most 8 per message, on a real message, only by the operator', async t => {
  const { workspace, stream, answer, question } = await setup(t);
  for (const bad of ['', ' ', 'x', 'ab', '<b>', '1', '!', '+', '*', '👍a', '👍<', '👍1', '👍👍👍👍👍👍👍👍👍']) await assert.rejects(workspace.reactToMessage('operator', stream.id, { messageId: answer().id, emoji: bad }), /Invalid emoji/, JSON.stringify(bad));
  await assert.rejects(workspace.reactToMessage('operator', stream.id, { messageId: 'nope', emoji: '👍' }), /not part/);
  await assert.rejects(workspace.reactToMessage('operator', stream.id, { messageId: answer().id, emoji: '👍' }, { peer: true }), /operator-only/);
  const mine = await workspace.reactToMessage('operator', stream.id, { messageId: question, emoji: '🙏' });
  assert.equal(mine.reactions.length, 1, 'a reaction on my own message works as well');
  for (const emoji of ['😀', '😁', '😂', '😅', '😇', '😉', '😊', '😋']) await workspace.reactToMessage('operator', stream.id, { messageId: answer().id, emoji });
  await assert.rejects(workspace.reactToMessage('operator', stream.id, { messageId: answer().id, emoji: '😎' }), /Too many/);
  assert.equal(answer().reactions.length, 8);
});

test('the agent announces reactions-v1 and Agent-Link and the local route carry it', async t => {
  const { workspace, stream, delivered, answer } = await setup(t);
  const config = { projects: {}, shareStandalone: true };
  const listed = await workspaceRequest(workspace, config, 'operator', 'streams', { action: 'list' });
  assert.ok(listed.features.includes('reactions-v1'));
  const result = await workspaceRequest(workspace, config, 'operator', 'messages', { action: 'react', streamId: stream.id, messageId: answer().id, emoji: '🔥' });
  assert.equal(result.reacted, true); assert.equal(delivered.length, 1);
  const page = await workspaceRequest(workspace, config, 'operator', 'messages', { action: 'read', streamId: stream.id });
  const back = await workspaceRequest(workspace, config, 'operator', 'messages', { action: 'react', streamId: stream.id, messageId: answer().id, emoji: '🔥', remove: true });
  assert.equal(back.changed, true); assert.equal(answer().reactions.length, 0, 'remove travels through Agent-Link');
  await workspaceRequest(workspace, config, 'operator', 'messages', { action: 'react', streamId: stream.id, messageId: answer().id, emoji: '🔥' });
  assert.deepEqual(page.messages.find(m => m.id === answer().id).reactions.map(r => r.emoji), ['🔥'], 'the emoji comes back with the page, on its message');
});

test('a chat outside the shared projects cannot be reacted to through Agent-Link', async t => {
  const { workspace, stream, delivered, answer } = await setup(t);
  const project = await workspace.createProject('operator', { title: 'Private', cwd: workspace.cwd });
  const inside = await workspace.createStream('operator', { title: 'In project', projectId: project.id });
  await workspace.submit('operator', inside.id, { id: randomUUID(), text: 'q' }); await workspace.channel.send({ target: inside.id }, 'a'); delivered.length = 0;
  const target = workspace.stream('operator', inside.id).messages.find(m => m.role === 'assistant');
  await assert.rejects(workspaceRequest(workspace, { projects: {}, shareStandalone: true }, 'operator', 'messages', { action: 'react', streamId: inside.id, messageId: target.id, emoji: '🔥' }), /refused/);
  assert.equal(delivered.length, 0); assert.equal(workspace.stream('operator', inside.id).messages.find(m => m.id === target.id).reactions, undefined);
});
