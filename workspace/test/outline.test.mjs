import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { Workspace, fitOutline, OUTLINE_BYTES } from '../service.mjs';
import { workspaceRequest } from '../../agent-link/workspace-protocol.mjs';
import { validateAgentRead } from '../../dashboard-api/workspace-http.mjs';

// The timeline rail of the WebUI needs every message the operator sent in the chat, not only the loaded page.
async function chat(t, count) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'outline-'));
  const workspace = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await workspace.open(); await workspace.channel.start(async () => {});
  t.after(async () => { await workspace.stop(); await rm(home, { recursive: true, force: true }); });
  const stream = await workspace.createStream('operator', { title: 'Long' });
  const sent = [];
  for (let i = 0; i < count; i++) {
    const id = randomUUID(); sent.push(id);
    await workspace.submit('operator', stream.id, { id, text: `question ${i}\n  with   spaces` });
    for (let k = 0; k < 4; k++) await workspace.channel.send({ target: stream.id }, `answer ${i}.${k} ` + 'z'.repeat(300));
  }
  return { workspace, stream, sent };
}

test('outline lists every sent message of the chat, with its place among all messages, and nothing else', async t => {
  const { workspace, stream, sent } = await chat(t, 60);
  const page = workspace.page('operator', stream.id);
  assert.ok(page.messages.length <= 40 && page.historyTruncated, 'the normal page holds only the newest messages');
  const outline = workspace.outline('operator', stream.id);
  assert.equal(outline.marks.length, 60, 'ALL sent messages, not only the loaded ones');
  assert.deepEqual(outline.marks.map(mark => mark.id), sent);
  assert.equal(outline.total, workspace.stream('operator', stream.id).messages.length);
  assert.equal(outline.marks[2].text, 'question 2 with spaces');
  assert.equal(outline.marks[0].index, 0); assert.ok(outline.marks[1].index > outline.marks[0].index);
  assert.ok(typeof outline.marks[0].at === 'number');
  assert.ok(!JSON.stringify(outline).includes('zzzz'), 'no reply text travels');
  assert.throws(() => workspace.outline('other', stream.id), /not found/i, 'another principal cannot read it');
});

test('around returns a window holding the message, says what is older and newer, and refuses unknown ids', async t => {
  const { workspace, stream, sent } = await chat(t, 60);
  const window = workspace.around('operator', stream.id, sent[10]);
  assert.ok(window.messages.some(message => message.id === sent[10]));
  assert.ok(window.messages.length > 20 && window.messages.length <= 64);
  assert.equal(window.newer, true); assert.equal(window.historyTruncated, true);
  assert.equal(window.before, window.messages[0].id);
  const all = workspace.stream('operator', stream.id).messages.map(message => message.id);
  const ids = window.messages.map(message => message.id); assert.deepEqual(ids, all.slice(all.indexOf(ids[0]), all.indexOf(ids[0]) + ids.length), 'a contiguous slice, oldest first');
  assert.equal(workspace.around('operator', stream.id, sent[50]).newer, true, 'many messages follow this question');
  assert.equal(workspace.around('operator', stream.id, sent.at(-1)).newer, false, 'only four answers follow the last question: all inside the window');
  const last = all.at(-1); assert.equal(workspace.around('operator', stream.id, last).newer, false);
  assert.throws(() => workspace.around('operator', stream.id, 'nope'), { status: 404 });
  assert.throws(() => workspace.around('other', stream.id, sent[0]), /not found/i);
});

test('the protocol serves outline and around as reads, scoped like read; the HTTP read route allows them', async t => {
  const { workspace, stream, sent } = await chat(t, 5);
  const config = { shareStandalone: true };
  const outline = await workspaceRequest(workspace, config, 'operator', 'messages', { action: 'outline', streamId: stream.id });
  assert.equal(outline.marks.length, 5);
  const around = await workspaceRequest(workspace, config, 'operator', 'messages', { action: 'around', streamId: stream.id, messageId: sent[2] });
  assert.ok(around.messages.some(message => message.id === sent[2]));
  await assert.rejects(workspaceRequest(workspace, config, 'operator', 'messages', { action: 'around', streamId: stream.id }), { status: 403 });
  await assert.rejects(workspaceRequest(workspace, config, 'other', 'messages', { action: 'outline', streamId: stream.id }), /not found|refused/i);
  for (const action of ['outline', 'around']) assert.doesNotThrow(() => validateAgentRead('messages', { action, streamId: 's', messageId: 'x' }));
});

test('an outline and a window always fit the relay answer limit, even for huge or multibyte chats', async t => {
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  const marks = Array.from({ length: 3000 }, (_, i) => ({ id: randomUUID(), at: 1.7e12 + i, index: i * 5, text: '日本語のとても長い質問'.repeat(12) }));
  const fitted = fitOutline({ marks, total: 15000, truncated: false });
  assert.ok(bytes(fitted) <= OUTLINE_BYTES && OUTLINE_BYTES < 250000, `fits (${bytes(fitted)})`);
  assert.equal(fitted.marks.at(-1).id, marks.at(-1).id, 'the newest mark is kept');
  assert.deepEqual(fitOutline({ marks: marks.slice(0, 3), total: 9, truncated: false }), { marks: marks.slice(0, 3).map(m => ({ ...m, text: m.text.slice(0, 120) })), total: 9, truncated: false });
  // A window of huge messages (real replies of 60 000 characters) stays under the limit and still holds its target.
  const home = await mkdtemp(path.join(os.tmpdir(), 'outline-huge-'));
  const workspace = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await workspace.open(); await workspace.channel.start(async () => {});
  t.after(async () => { await workspace.stop(); await rm(home, { recursive: true, force: true }); });
  const stream = await workspace.createStream('operator', { title: 'Huge' }); const sent = [];
  for (let i = 0; i < 5; i++) { const id = randomUUID(); sent.push(id); await workspace.submit('operator', stream.id, { id, text: `q${i}` }); for (let k = 0; k < 6; k++) await workspace.channel.send({ target: stream.id }, 'y'.repeat(60000)); }
  assert.ok(bytes(workspace.stream('operator', stream.id).messages) > 1500000, 'the chat really holds huge replies');
  const huge = workspace.around('operator', stream.id, sent[2]);
  assert.ok(huge.messages.some(message => message.id === sent[2]), 'the target is always delivered');
  assert.ok(huge.messages.length >= 2 && huge.messages.length < 11, `the byte budget cut the window (${huge.messages.length} messages)`);
  assert.ok(bytes(huge) < 250000, `window fits (${bytes(huge)})`);
  // One message that alone is far above the budget: the jump still works, the text is cut.
  const giant = await workspace.createStream('operator', { title: 'Giant' }); const gid = randomUUID();
  await workspace.submit('operator', giant.id, { id: gid, text: 'z'.repeat(400000) });
  const cut = workspace.around('operator', giant.id, gid);
  assert.equal(cut.messages.find(message => message.id === gid)?.shortened, true);
  assert.ok(bytes(cut) < 250000, `a single huge target fits (${bytes(cut)})`);
  // Escape-heavy and multibyte text: serialized bytes, not characters, decide.
  const spiky = await workspace.createStream('operator', { title: 'Spiky' }); const sid = randomUUID();
  await workspace.submit('operator', spiky.id, { id: sid, text: '\u0001'.repeat(200000) });   // 6 serialized bytes per character: 60 000 characters alone are 360 000 bytes
  assert.ok(bytes(workspace.around('operator', spiky.id, sid)) < 250000, 'escape-heavy target fits');
  const wide2 = await workspace.createStream('operator', { title: 'Wide' }); const wid = randomUUID();
  await workspace.submit('operator', wide2.id, { id: wid, text: '𝒳'.repeat(200000) });
  assert.ok(bytes(workspace.around('operator', wide2.id, wid)) < 250000, 'multibyte target fits');
  for (const [chat, messageId] of [[giant, gid], [spiky, sid], [wide2, wid]]) {
    const page = workspace.page('operator', chat.id);
    assert.ok(bytes(page) < 250000, 'normal newest page fits relay, not only around()');
    assert.equal(page.messages[0].id, messageId); assert.equal(page.messages[0].shortened, true);
    assert.equal(workspace.stream('operator', chat.id).messages[0].shortened, undefined, 'stored message stays full');
    await workspace.channel.send({ target: chat.id }, 'newer');
    const newer = workspace.page('operator', chat.id, { limit: 1 });
    const older = workspace.page('operator', chat.id, { before: newer.messages[0].id });
    assert.ok(bytes(older) < 250000); assert.equal(older.messages[0].id, messageId); assert.equal(older.messages[0].shortened, true);
  }
  // outline() itself: 700 sent messages with long multibyte text must come back within the relay limit, newest mark included.
  const many = await workspace.createStream('operator', { title: 'Many' }); const last = [];
  for (let i = 0; i < 700; i++) { const id = randomUUID(); last.push(id); await workspace.submit('operator', many.id, { id, text: '日本語のとても長い質問'.repeat(30) + i }); }
  const outline = workspace.outline('operator', many.id);
  assert.ok(bytes(outline) <= OUTLINE_BYTES, `outline() answer fits the relay (${bytes(outline)})`);
  assert.equal(outline.marks.at(-1).id, last.at(-1), 'the newest sent message is the last mark');
  assert.equal(outline.marks.length, 700, 'every sent message keeps its circle');
});
