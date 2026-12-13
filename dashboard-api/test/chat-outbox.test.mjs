import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, copyFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createChatOutbox, classifyChatFailure } from '../chat-outbox.mjs';

const home = async t => { const dir = await mkdtemp(path.join(tmpdir(), 'chat-outbox-')); t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })); return dir; };
const until = async (check, ms = 3000) => { const end = Date.now() + ms; while (!(await check())) { if (Date.now() > end) throw Error('timed out'); await new Promise(resolve => setTimeout(resolve, 5)); } };
const message = (extra = {}) => ({ id: randomUUID(), agentId: 'agent-1', streamId: 'stream-1', text: 'hello', ...extra });
const receipt = input => ({ accepted: true, id: input.id, deliveryStatus: 'accepted' });
const fast = { minBackoffMs: 5, maxBackoffMs: 20, random: () => 1 };

test('journals before acknowledging and delivers once on the agent receipt', async t => {
  const file = path.join(await home(t), 'webui', 'chat-outbox.json');
  const sent = [], statuses = [];
  const outbox = createChatOutbox({ file, ...fast, deliver: async (principal, agentId, input) => { sent.push({ principal, agentId, input }); return receipt(input); }, onStatus: (principal, view) => statuses.push([principal, view.state]) });
  t.after(() => outbox.close());
  const item = message({ attachments: [{ id: 'img-1', extra: 'dropped' }], mode: 'followUp' });
  const accepted = await outbox.enqueue('operator', item);
  assert.equal(accepted.duplicate, false);
  // The acknowledgement implies the durable record exists, content included.
  const journal = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(journal.entries[0].id, item.id); assert.equal(journal.entries[0].text, 'hello');
  await until(() => statuses.length === 3);
  assert.equal((await outbox.status('operator', item.id)).state, 'delivered');
  assert.deepEqual(sent, [{ principal: 'operator', agentId: 'agent-1', input: { action: 'send', streamId: 'stream-1', id: item.id, text: 'hello', attachments: [{ id: 'img-1' }], mode: 'followUp' } }]);
  assert.deepEqual(statuses.map(([, state]) => state), ['queued', 'sending', 'delivered']);
  assert.ok(statuses.every(([principal]) => principal === 'operator'));
  // Delivered content is no longer retained.
  await outbox.close();
  const after = JSON.parse(await readFile(file, 'utf8')).entries[0];
  assert.equal(after.state, 'delivered'); assert.equal(after.text, undefined);
  // Duplicates of a delivered message stay a duplicate and are never sent again.
  const again = createChatOutbox({ file, ...fast, deliver: async () => { throw Error('must not send'); } });
  t.after(() => again.close()); await again.start();
  assert.equal((await again.enqueue('operator', item)).duplicate, true);
  assert.equal((await again.status('operator', item.id)).state, 'delivered');
});

test('same id with the same content is a duplicate, changed content a conflict, other principals are isolated', async t => {
  const file = path.join(await home(t), 'outbox.json');
  let release; const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const outbox = createChatOutbox({ file, ...fast, deliver: async (principal, agentId, input) => { calls++; await gate; return receipt(input); } });
  t.after(() => outbox.close());
  const item = message();
  await outbox.enqueue('operator', item);
  const [a, b] = await Promise.all([outbox.enqueue('operator', item), outbox.enqueue('operator', { ...item })]);
  assert.equal(a.duplicate && b.duplicate, true);
  await assert.rejects(outbox.enqueue('operator', { ...item, text: 'changed' }), error => error.status === 409);
  await assert.rejects(outbox.enqueue('operator', { ...item, attachments: [{ id: 'x' }] }), error => error.status === 409);
  assert.equal(await outbox.status('guest', item.id), undefined);
  assert.deepEqual(await outbox.list('guest'), []);
  release();
  await until(async () => (await outbox.status('operator', item.id))?.state === 'delivered');
  assert.equal(calls, 1);
});

test('invalid input and steering are refused without being queued', async t => {
  const outbox = createChatOutbox({ file: path.join(await home(t), 'o.json'), deliver: async () => { throw Error('never'); } });
  t.after(() => outbox.close());
  for (const bad of [{ ...message(), id: 'not-a-uuid' }, { ...message(), mode: 'steer' }, { ...message(), text: '  ' }, { ...message(), agentId: '../x' }, { ...message(), attachments: [{}] }]) {
    await assert.rejects(outbox.enqueue('operator', bad), error => error.status === 400);
  }
  assert.equal(outbox.size, 0);
});

test('offline agent: queued, woken by the reconnect hint, delivered once with the same id', async t => {
  let online = false, wake;
  const sent = [];
  const outbox = createChatOutbox({ file: path.join(await home(t), 'o.json'), minBackoffMs: 60_000, maxBackoffMs: 60_000, random: () => 1,
    watch: (principal, callback) => { wake = callback; return () => {}; },
    deliver: async (principal, agentId, input) => { sent.push(input.id); if (!online) throw Error('Outbound agent disconnected; no work sent'); return receipt(input); } });
  t.after(() => outbox.close());
  const item = message();
  await outbox.enqueue('operator', item);
  await until(async () => (await outbox.status('operator', item.id))?.attempts === 1 && (await outbox.status('operator', item.id)).state === 'queued');
  const queued = await outbox.status('operator', item.id);
  assert.ok(queued.nextAttemptAt > Date.now() + 30_000, 'long backoff without a hint');
  online = true; wake();
  await until(async () => (await outbox.status('operator', item.id))?.state === 'delivered');
  assert.deepEqual(sent, [item.id, item.id]);
});

test('lost acknowledgement retries with the same id until the receipt, and stays FIFO per chat', async t => {
  const admitted = new Set(), order = [];
  let lose = 2;
  const outbox = createChatOutbox({ file: path.join(await home(t), 'o.json'), ...fast,
    deliver: async (principal, agentId, input) => {
      order.push(input.text);
      admitted.add(input.id); // the agent persisted/admitted it
      if (lose-- > 0) throw Error('Agent response timed out; outcome unknown. No automatic retry');
      return receipt(input);
    } });
  t.after(() => outbox.close());
  const first = message({ text: 'first' }), second = message({ text: 'second' });
  await outbox.enqueue('operator', first); await outbox.enqueue('operator', second);
  await until(async () => (await outbox.status('operator', second.id))?.state === 'delivered');
  assert.deepEqual(order, ['first', 'first', 'first', 'second']);
  assert.equal(admitted.size, 2);
  assert.equal((await outbox.status('operator', first.id)).attempts, 3);
});

test('a backend crash during an attempt resumes after restart with the same id', async t => {
  const dir = await home(t), file = path.join(dir, 'o.json'), crash = path.join(dir, 'crash.json');
  let entered; const started = new Promise(resolve => { entered = resolve; });
  const first = createChatOutbox({ file, ...fast, deliver: (principal, agentId, input, signal) => new Promise((resolve, reject) => { entered(); signal.addEventListener('abort', () => reject(Error('Wait cancelled; accepted work may continue. Reconcile before retry'))); }) });
  const item = message();
  await first.enqueue('operator', item);
  await started;
  // Journal as it is on disk while the agent request is in flight (simulated kill -9).
  await copyFile(file, crash);
  assert.equal(JSON.parse(await readFile(crash, 'utf8')).entries[0].state, 'sending');
  await first.close();
  const sent = [];
  const second = createChatOutbox({ file: crash, ...fast, deliver: async (principal, agentId, input) => { sent.push(input); return receipt(input); } });
  t.after(() => second.close());
  await second.start();
  await until(async () => (await second.status('operator', item.id))?.state === 'delivered');
  assert.deepEqual(sent.map(input => [input.id, input.text]), [[item.id, 'hello']]);
});

test('owner binding: removed or revoked agents end queued messages without sending', async t => {
  let access = 'ok', calls = 0;
  const outbox = createChatOutbox({ file: path.join(await home(t), 'o.json'), minBackoffMs: 30, maxBackoffMs: 30, random: () => 1, authorize: () => access,
    deliver: async () => { calls++; throw Error('Outbound agent disconnected; no work sent'); } });
  t.after(() => outbox.close());
  const item = message();
  await outbox.enqueue('operator', item);
  await until(() => calls === 1);
  access = 'revoked';
  await until(async () => (await outbox.status('operator', item.id))?.state === 'failed');
  const failed = await outbox.status('operator', item.id);
  assert.deepEqual([failed.error.reason, failed.outcome], ['revoked', 'not-delivered']);
  assert.equal(calls, 1);
  access = 'missing';
  await assert.rejects(outbox.enqueue('operator', message()), error => error.status === 404);
  access = 'forbidden';
  await assert.rejects(outbox.enqueue('operator', message()), error => error.status === 403);
});

test('definite refusals are terminal; a pre-delivery refusal followed by agent unknowns ends as not delivered', async t => {
  const seen = new Set();
  const outbox = createChatOutbox({ file: path.join(await home(t), 'o.json'), ...fast, maxRefusals: 3,
    deliver: async (principal, agentId, input) => {
      if (input.text === 'conflict') throw Object.assign(Error('Target refused the scoped request'), { reason: 'conflict' });
      if (input.text === 'image') throw Object.assign(Error('Target refused the scoped request'), { reason: 'not-found' });
      if (input.text === 'refused') { const first = !seen.has(input.id); seen.add(input.id); throw Object.assign(Error('Target refused the scoped request'), { reason: first ? 'not-delivered' : 'send-unknown' }); }
      return receipt(input);
    } });
  t.after(() => outbox.close());
  const conflict = message({ text: 'conflict' }), image = message({ text: 'image', streamId: 's2' }), refused = message({ text: 'refused', streamId: 's3' });
  for (const item of [conflict, image, refused]) await outbox.enqueue('operator', item);
  await until(async () => (await Promise.all([conflict, image, refused].map(item => outbox.status('operator', item.id)))).every(item => item.state === 'failed'));
  const [c, i, r] = await Promise.all([conflict, image, refused].map(item => outbox.status('operator', item.id)));
  assert.deepEqual([c.error.reason, c.outcome], ['conflict', 'unknown']);
  assert.deepEqual([i.error.reason, i.outcome, i.attempts], ['not-found', 'not-delivered', 1]);
  assert.deepEqual([r.error.reason, r.outcome, r.attempts], ['not-delivered', 'not-delivered', 3]);
  // A failed message can be retried with the same id; a conflict cannot.
  await assert.rejects(outbox.retry('operator', conflict.id), error => error.status === 409);
  assert.equal((await outbox.retry('operator', image.id)).state, 'queued');
});

test('unwritable or damaged journal fails closed', async t => {
  const dir = await home(t);
  await writeFile(path.join(dir, 'blocker'), 'x');
  const blocked = createChatOutbox({ file: path.join(dir, 'blocker', 'o.json'), deliver: async () => ({}) });
  await assert.rejects(blocked.enqueue('operator', message()), error => error.status === 503);
  assert.equal(blocked.state, 'failed');
  const damaged = path.join(dir, 'damaged.json');
  await writeFile(damaged, JSON.stringify({ version: 1, entries: [{ principal: 'operator', id: randomUUID(), state: 'queued' }] }));
  const outbox = createChatOutbox({ file: damaged, deliver: async () => ({}) });
  await assert.rejects(outbox.enqueue('operator', message()), error => error.status === 503);
  await outbox.close(); await blocked.close();
});

test('concurrent same-id enqueues answer only after the durable write; a failed write accepts none', async t => {
  const dir = await home(t), file = path.join(dir, 'journal', 'o.json');
  const outbox = createChatOutbox({ file, ...fast, deliver: async (principal, agentId, input) => receipt(input) });
  t.after(() => outbox.close());
  await outbox.ready();
  const item = message();
  const answers = await Promise.all([1, 2, 3].map(() => outbox.enqueue('operator', item).then(async result => ({ result, onDisk: JSON.parse(await readFile(file, 'utf8')).entries.some(entry => entry.id === item.id) }))));
  assert.deepEqual(answers.map(answer => answer.result.duplicate).sort(), [false, true, true]);
  assert.ok(answers.every(answer => answer.onDisk), 'no answer before the journal record is on disk');
  await until(async () => (await outbox.status('operator', item.id))?.state === 'delivered');
  // The journal directory becomes unwritable: neither the original nor its concurrent duplicates are accepted.
  await chmod(path.dirname(file), 0o500);
  const lost = message();
  let results; try { results = await Promise.allSettled([outbox.enqueue('operator', lost), outbox.enqueue('operator', lost)]); }
  finally { await chmod(path.dirname(file), 0o700); }
  assert.deepEqual(results.map(result => [result.status, result.reason?.status]), [['rejected', 503], ['rejected', 503]]);
  assert.equal(await outbox.status('operator', lost.id), undefined);
  assert.equal(outbox.state, 'failed');
  await assert.rejects(outbox.enqueue('operator', message()), error => error.status === 503);
});

test('without a journal file nothing is accepted (fail closed)', async t => {
  const outbox = createChatOutbox({ deliver: async () => { throw Error('never'); } });
  t.after(() => outbox.close());
  assert.equal(outbox.durable, false);
  await assert.rejects(outbox.enqueue('operator', message()), error => error.status === 503);
  assert.equal(outbox.size, 0);
});

test('agents without durable dedup are refused before queueing and queued work ends unsent after a downgrade', async t => {
  let access = 'unsupported', calls = 0;
  const outbox = createChatOutbox({ file: path.join(await home(t), 'o.json'), ...fast, authorize: () => access, deliver: async () => { calls++; throw Error('Outbound agent disconnected; no work sent'); } });
  t.after(() => outbox.close());
  await assert.rejects(outbox.enqueue('operator', message()), error => error.status === 409);
  assert.equal(outbox.size, 0);
  access = 'ok';
  const item = message();
  await outbox.enqueue('operator', item);
  await until(async () => (await outbox.status('operator', item.id))?.attempts >= 1);
  access = 'unsupported';
  await until(async () => (await outbox.status('operator', item.id))?.state === 'failed');
  const failed = await outbox.status('operator', item.id);
  assert.deepEqual([failed.error.reason, failed.outcome], ['unsupported', 'not-delivered']);
});

test('only a proven-not-queued unsupported refusal is distinguishable; duplicates and conflicts win over a downgrade', async t => {
  let access = 'ok', release; const gate = new Promise(resolve => { release = resolve; });
  const outbox = createChatOutbox({ file: path.join(await home(t), 'o.json'), ...fast, authorize: () => access, deliver: async (principal, agentId, input) => { await gate; return receipt(input); } });
  t.after(() => { release(); return outbox.close(); });
  const isUnsupported = error => error.status === 409 && error.code === 'DURABLE_CHAT_UNSUPPORTED' && error.queued === false;
  const fresh = message();
  access = 'unsupported';
  await assert.rejects(outbox.enqueue('operator', fresh), isUnsupported);
  assert.equal(await outbox.status('operator', fresh.id), undefined, 'nothing queued under the refused id');
  // Queued while eligible, then the agent is downgraded: the same-id resend stays a duplicate.
  access = 'ok'; const queued = message();
  await outbox.enqueue('operator', queued);
  access = 'unsupported';
  const again = await outbox.enqueue('operator', queued);
  assert.equal(again.duplicate, true);
  // Changed content under a known id is a conflict: a 409 WITHOUT the unsupported marker.
  await assert.rejects(outbox.enqueue('operator', { ...queued, text: 'changed' }), error => error.status === 409 && error.code === undefined && error.queued === undefined);
  // Race: an eligible enqueue still authorizing when the downgrade lands. The
  // concurrent same-id resend must not be told "unsupported" while it may yet queue.
  let admitted; const slow = new Promise(resolve => { admitted = resolve; });
  const racing = message(); let calls = 0;
  const raceOutbox = createChatOutbox({ file: path.join(await home(t), 'r.json'), ...fast, authorize: async () => (++calls === 1 ? (await slow, 'ok') : 'unsupported'), deliver: async (principal, agentId, input) => { await gate; return receipt(input); } });
  t.after(() => raceOutbox.close());
  await raceOutbox.ready();
  const first = raceOutbox.enqueue('operator', racing), second = raceOutbox.enqueue('operator', racing);
  await new Promise(resolve => setTimeout(resolve, 20)); admitted();
  const [a, b] = await Promise.all([first, second]);
  // Without serialization the second call would be authorized as `unsupported` (calls 2) and rejected.
  assert.deepEqual([a.duplicate, b.duplicate, b.entry.id], [false, true, racing.id]);
});

test('expired messages fail without another attempt', async t => {
  let clock = 1_000_000, calls = 0;
  const outbox = createChatOutbox({ file: path.join(await home(t), 'o.json'), now: () => clock, minBackoffMs: 5, maxBackoffMs: 5, random: () => 1, expiryMs: 1000,
    deliver: async () => { calls++; clock += 2000; throw Error('Outbound agent disconnected; no work sent'); } });
  t.after(() => outbox.close());
  const item = message();
  await outbox.enqueue('operator', item);
  await until(async () => (await outbox.status('operator', item.id))?.state === 'failed');
  assert.deepEqual([(await outbox.status('operator', item.id)).error.reason, calls], ['expired', 1]);
});

test('failure classification', () => {
  const cases = [
    [Error('Outbound agent disconnected; no work sent'), 'offline'],
    [Error('Agent hub stopping'), 'offline'],
    [Error('Agent response timed out; outcome unknown. No automatic retry'), 'retry'],
    [Error('Agent connection lost; outcome unknown'), 'retry'],
    [Object.assign(Error('x'), { reason: 'send-unknown' }), 'retry'],
    [Object.assign(Error('x'), { reason: 'limit' }), 'retry'],
    [Object.assign(Error('x'), { reason: 'not-delivered' }), 'refused'],
    [Object.assign(Error('x'), { code: 'PRE_DELIVERY_REJECTED' }), 'refused'],
    [Object.assign(Error('x'), { reason: 'conflict' }), 'terminal'],
    [Object.assign(Error('x'), { reason: 'mcp-active-order' }), 'terminal'],
    [Object.assign(Error('x'), { reason: 'forbidden' }), 'terminal'],
    [Error('Agent removal is in progress or target authorization was revoked'), 'terminal'],
    [Error('AgentLink relay authorization refused'), 'terminal'],
    [Error('Agent/capability unavailable'), 'terminal'],
    [Object.assign(Error('Message identity conflict'), { status: 409, code: 'MESSAGE_IDENTITY_CONFLICT' }), 'terminal'],
  ];
  for (const [error, kind] of cases) assert.equal(classifyChatFailure(error).kind, kind, error.message + ' ' + (error.reason ?? ''));
  assert.equal(classifyChatFailure(Error('Outbound agent disconnected; no work sent')).sent, false);
  // The send-boundary gate (live session or adapter without same-id dedup): never sent, terminal.
  assert.deepEqual(classifyChatFailure(Object.assign(Error('Agent session does not support durable chat; no work sent'), { code: 'DURABLE_CHAT_UNSUPPORTED' })), { kind: 'terminal', reason: 'unsupported', sent: false });
});
