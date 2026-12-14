import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryPlugin } from '../src/memory-plugin.ts';

function setup(provider = {}) {
  let tool, command;
  const writes = [];
  memoryPlugin({ provider: {
    async put(context, entry) { writes.push({ context, entry }); return { id: 'saved' }; },
    async search() { return []; },
    ...provider,
  } }).activate({ registerTool(value) { tool = value; }, registerCommand(value) { command = value; } });
  return { tool, command, writes };
}
const valid = { key: 'decision:memory-contract:v1', title: 'Decision', text: 'Preserve stable retry keys.' };

test('put advertises required fields, provider limits and stable retry semantics', () => {
  const { tool } = setup();
  assert.deepEqual(tool.parameters.properties.entry.required, ['key', 'title', 'text']);
  assert.equal(tool.parameters.properties.entry.properties.key.maxLength, 500);
  assert.equal(tool.parameters.properties.entry.properties.title.maxLength, 300);
  assert.equal(tool.parameters.properties.entry.properties.text.maxLength, 12000);
  assert.match(tool.description, /same key and unchanged content/);
  assert.deepEqual(tool.parameters.required, ['action']);
});

test('invalid writes never reach a provider and errors name the missing field', async () => {
  const { tool, writes } = setup();
  for (const entry of [undefined, null, [], 'wrong']) {
    await assert.rejects(tool.execute({ action: 'put', entry }, { sessionKey: 'conversation' }), /requires entry/);
  }
  for (const [field, limit] of [['key', 500], ['title', 300], ['text', 12000]]) {
    for (const value of [undefined, '', '   ', 42, 'x'.repeat(limit + 1)]) {
      await assert.rejects(tool.execute({ action: 'put', entry: { ...valid, [field]: value } }, { sessionKey: 'conversation' }), new RegExp('entry\\.' + field));
    }
  }
  assert.equal(writes.length, 0);
});

test('host context is required and cannot be supplied through the entry', async () => {
  const { tool, writes } = setup();
  for (const sessionKey of [undefined, '', 42, 'x'.repeat(1001)]) {
    await assert.rejects(tool.execute({ action: 'put', entry: { ...valid, sessionKey: 'forged' } }, { sessionKey }), /host conversation context/);
  }
  assert.equal(writes.length, 0);
});

test('valid writes preserve retry key and payload; read actions need no entry', async () => {
  const { tool, writes } = setup();
  const context = { sessionKey: 'conversation' };
  await tool.execute({ action: 'put', entry: valid }, context);
  await tool.execute({ action: 'put', entry: valid }, context);
  assert.deepEqual(writes, [{ context, entry: valid }, { context, entry: valid }]);
  assert.equal(await tool.execute({ action: 'search', query: 'memory' }, context), '[]');
});

const hit = (n, fields = {}, reviewDue = false) => ({
  entry: {
    id: n.toString(16).padStart(64, '0'), title: `Fixture title ${n}`, text: 'x'.repeat(12000),
    verification: 'reported', state: 'active', source: 'FIXTURE_SOURCE', revision: 'FIXTURE_REVISION', ...fields,
  },
  score: 1,
  reviewDue,
});
const chatBudget = 2000;

test('memory command fits IDs and titles in a compact search reply without changing full search', async t => {
  const hits = [hit(2, { verification: 'observed' }), hit(1, { state: 'archived' }, true), hit(3)];
  const calls = [];
  const context = { sessionKey: 'fixture-chat' };
  const { command, tool } = setup({
    async search(scope, query) { calls.push({ scope, query }); return scope.sessionKey === 'fixture-chat' ? hits : []; },
    async get(scope, id) { return scope.sessionKey === 'fixture-chat' ? hits.find(h => h.entry.id === id)?.entry : undefined; },
  });
  const full = await command.run('search fixture query', context);
  assert.deepEqual(JSON.parse(full), hits);
  const reply = await command.run('search --summary fixture query', context);
  const visiblePairs = value => {
    const visible = Buffer.from(value).subarray(0, chatBudget).toString();
    return hits.filter(({ entry }) => visible.includes(entry.id) && visible.includes(entry.title)).length;
  };
  const metric = { baselineBytes: Buffer.byteLength(full), candidateBytes: Buffer.byteLength(reply),
    baselinePairs: visiblePairs(full), candidatePairs: visiblePairs(reply) };
  t.diagnostic(JSON.stringify(metric));
  assert.equal(metric.baselinePairs, 1);
  assert.equal(metric.candidatePairs, 3);
  assert.ok(metric.candidateBytes <= chatBudget);
  assert.deepEqual(calls, [{ scope: context, query: 'fixture query' }, { scope: context, query: 'fixture query' }]);
  assert.match(reply.split('\n')[0], /Fixture title 2.*observed/);
  assert.match(reply.split('\n')[1], /Fixture title 1.*reported.*archived.*review due/);
  assert.match(reply.split('\n')[2], /Fixture title 3.*reported/);
  assert.doesNotMatch(reply, /xxxxxxxx|FIXTURE_SOURCE|FIXTURE_REVISION|fixture-chat/);
  assert.match(reply, /\/memory show <id>/);
  assert.deepEqual(JSON.parse(await command.run(`show ${hits[1].entry.id}`, context)), hits[1].entry);
  assert.equal(await command.run(`show ${hits[1].entry.id}`, { sessionKey: 'other-chat' }), 'Not found');
  assert.deepEqual(JSON.parse(await tool.execute({ action: 'search', query: 'fixture query' }, context)), hits);
  assert.equal(await command.run('search --summary fixture query', { sessionKey: 'other-chat' }), 'No matching memories.');
});

test('compact memory search rejects invalid queries before provider lookup and bounds output on whole rows', async () => {
  const context = { sessionKey: 'fixture-chat' };
  const hits = Array.from({ length: 10 }, (_, n) => hit(n + 11, { title: `Line\n${'😀'.repeat(300)}` }));
  let calls = 0;
  const { command } = setup({ async search() { calls++; return hits; } });
  assert.match(await command.run('search --summary', context), /usage:.*--summary <query>/);
  assert.match(await command.run(`search --summary ${'x'.repeat(2001)}`, context), /2,000 characters/);
  assert.equal(calls, 0);
  const reply = await command.run('search --summary match', context);
  assert.equal(calls, 1);
  assert.ok(Buffer.byteLength(reply) <= chatBudget);
  assert.ok(reply.isWellFormed());
  const rows = reply.split('\n').slice(0, -1);
  assert.ok(rows.length > 0 && rows.length < hits.length);
  rows.forEach((row, i) => {
    assert.match(row, /^- Line 😀/);
    assert.ok(row.includes(hits[i].entry.id));
  });
  assert.match(reply.split('\n').at(-1), /more.*\/memory show <id>/);
});
