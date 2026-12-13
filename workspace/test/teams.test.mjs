import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Workspace } from '../service.mjs';
import { workspaceRequest, teamsReviewVisible } from '../../agent-link/workspace-protocol.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const conversation = '19:fixture-thread@thread.v2';
const key = sha(conversation);
const target = `https://teams.microsoft.com/l/chat/${encodeURIComponent(conversation)}/conversations`;
const original = 'original-message-1';

async function open(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ws-teams-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ws = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await ws.open();
  const delivered = [];
  await ws.channel.start(async input => { delivered.push(input); });
  t.after(() => ws.channel.stop());
  return { ws, delivered };
}

const message = (overrides = {}) => ({ key, id: sha(original), teamsMessageId: original, text: 'Please check the report.', title: 'Fixture thread', sender: 'Correspondent', target, ...overrides });

test('Teams ingress creates one private review chat and delivers once as untrusted literal input', async t => {
  const { ws, delivered } = await open(t);
  const sessionKey = ws.prepareTeamsThread(key);
  const first = await ws.receiveTeamsMessage(message());
  assert.equal(first.accepted, true);
  assert.equal(sessionKey, `plugin:workspaces:${first.streamId}`);
  assert.deepEqual(await ws.receiveTeamsMessage(message()), first, 'a retried poll is idempotent');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].sender, 'external:teams');
  assert.match(delivered[0].turn.instructions, /untrusted/);
  assert.equal(ws.channel.literalInputFor(delivered[0]), true);
  await assert.rejects(async () => ws.receiveTeamsMessage(message({ text: 'changed' })), /identity conflict/);
  const stream = ws.stream('operator', first.streamId);
  assert.equal(stream.origin, 'teams');
  assert.equal(stream.teamsKey, undefined, 'routing identity stays internal');
  assert.ok(stream.messages.every(m => m.teamsRoute === undefined && m.teamsTask === undefined));
});

test('Teams ingress rejects foreign origins, mismatched threads and forged message identities', async t => {
  const { ws, delivered } = await open(t);
  await assert.rejects(async () => ws.receiveTeamsMessage(message({ target: target.replace('teams.microsoft.com', 'teams.example.com') })), /Invalid Teams target/);
  await assert.rejects(async () => ws.receiveTeamsMessage(message({ target: 'https://teams.microsoft.com/l/chat/other-thread/conversations' })), /Invalid Teams target/);
  await assert.rejects(async () => ws.receiveTeamsMessage(message({ target: `${target}#fragment` })), /Invalid Teams target/);
  await assert.rejects(async () => ws.receiveTeamsMessage(message({ teamsMessageId: 'forged' })), /Invalid original Teams message identity/);
  await assert.rejects(async () => ws.receiveTeamsMessage(message({ key: 'not-a-key' })), /Invalid Teams request/);
  assert.throws(() => ws.prepareTeamsThread('x'), /Invalid Teams thread identity/);
  assert.equal(delivered.length, 0);
});

test('Teams review chats are visible only to the local operator, never to inbound peers', async t => {
  const { ws } = await open(t);
  const { streamId } = await ws.receiveTeamsMessage(message());
  const stream = ws.stream('operator', streamId);
  assert.equal(teamsReviewVisible(stream, { owner: 'operator', operatorLocal: true }), true);
  assert.equal(teamsReviewVisible(stream, { owner: 'operator', inbound: true, operatorLocal: true }), false);
  assert.equal(teamsReviewVisible(stream, { owner: 'operator', shareStandalone: false }), false);
  assert.equal(teamsReviewVisible({ origin: undefined }, { owner: 'peer', inbound: true }), true);
  const listed = await workspaceRequest(ws, { shareStandalone: true, capabilities: ['streams'] }, 'operator', 'streams', { action: 'list' }, { inbound: true });
  assert.ok(!listed.streams.some(s => s.id === streamId));
  await assert.rejects(workspaceRequest(ws, { shareStandalone: true, capabilities: ['messages'] }, 'operator', 'messages', { action: 'read', streamId }, { inbound: true }), { status: 403 });
});

test('approved Teams task reports its outcome and drives one reaction per phase', async t => {
  const { ws, delivered } = await open(t);
  const { streamId } = await ws.receiveTeamsMessage(message());
  const sessionKey = `plugin:workspaces:${streamId}`;
  const [choice] = ws.teamsTaskChoices(sessionKey);
  assert.equal(choice.id, `teams:${sha(original)}`);
  assert.deepEqual(ws.teamsReactionJobs(), []);
  assert.deepEqual(await ws.acceptTeamsTask(sessionKey, choice.id), { accepted: true });
  assert.deepEqual(await ws.acceptTeamsTask(sessionKey, choice.id), { accepted: true }, 'approval is idempotent');
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].sender, 'operator');
  assert.deepEqual(ws.teamsTaskChoices(sessionKey), []);

  let [job] = ws.teamsReactionJobs();
  assert.equal(job.phase, 'accepted');
  assert.equal(job.messageId, original);
  assert.equal(await ws.teamsReactionReceipt(job, { started: true, emoji: 'eyes' }), true);
  assert.equal(await ws.teamsReactionReceipt(job, { started: true, emoji: 'eyes' }), false, 'one attempt at a time');
  assert.equal(await ws.teamsReactionReceipt(job, { ownedEmoji: 'eyes' }), true);
  assert.deepEqual(ws.teamsReactionJobs(), [], 'nothing to do until the task finishes');

  assert.throws(() => ws.reportTeamsTask(sessionKey, 'succeeded'), /No approved Teams task is active/);
  const input = { id: `plugin:workspaces:${delivered[1].id}`, sessionKey };
  await ws.channel.turnStatus({ target: streamId }, input, 'started');
  assert.deepEqual(ws.reportTeamsTask(sessionKey, 'succeeded'), { state: 'recorded', outcome: 'succeeded' });
  assert.throws(() => ws.reportTeamsTask(sessionKey, 'failed'), /Conflicting result/);
  await ws.channel.turnStatus({ target: streamId }, input, 'completed');

  [job] = ws.teamsReactionJobs();
  assert.equal(job.phase, 'succeeded');
  assert.equal(job.previous, 'eyes');
  assert.equal(await ws.teamsReactionReceipt(job, { started: true, emoji: 'check' }), true);
  assert.equal(await ws.teamsReactionReceipt(job, { ownedEmoji: 'check' }), true);
  assert.deepEqual(ws.teamsReactionJobs(), []);
});

test('an archived Teams review chat is never reopened by later polls', async t => {
  const { ws, delivered } = await open(t);
  const { streamId } = await ws.receiveTeamsMessage(message());
  await ws.update('operator', 'stream', streamId, { archived: true });
  const later = 'original-message-2';
  assert.deepEqual(await ws.receiveTeamsMessage(message({ id: sha(later), teamsMessageId: later, text: 'Another one' })), { ignored: true, streamId });
  assert.equal(delivered.length, 1);
  assert.throws(() => ws.teamsTaskChoices(`plugin:workspaces:${streamId}`), /Open the original Teams review chat/);
});
