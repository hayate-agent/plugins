/**
 * Shared functional test suite for every WorkspaceStorage adapter. Each
 * adapter test file calls `defineWorkspaceStorageContract` with its own
 * factory; the assertions are identical for all databases.
 *
 * Harness:
 *   open({ hooks })  -> uninitialized storage over a FRESH, isolated database
 *   reopen({ hooks }) -> (optional) a new instance over the SAME database as the
 *                        last `open`, simulating a backend restart
 * Adapters must call `hooks.beforeCommit({ agentId, changeSet, cursor })`
 * inside the transaction, after all writes and immediately before commit; a
 * throwing hook must roll back data, cursor and idempotency record together.
 */
import assert from 'node:assert/strict';
import { LIMITS } from './contract.mjs';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const at = offset => new Date(T0 + offset * 1000).toISOString();
const cursor = (seq, epoch = 'e1', positions = {}) => ({ epoch, seq, positions });
const message = (chatId, n, extra = {}) => ({ id: `m${String(n).padStart(3, '0')}`, chatId, role: n % 2 ? 'user' : 'assistant', content: { text: `message ${n}` }, createdAt: at(n), ...extra });
const msgOps = (chatId, from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({ type: 'message.upsert', message: message(chatId, from + i) }));

export function defineWorkspaceStorageContract(test, { name, open, reopen }) {
  const withStorage = fn => async () => {
    const storage = await open({});
    await storage.initialize();
    try { await fn(storage); } finally { await storage.close(); }
  };
  const ids = page => page.messages.map(m => m.id);

  test(`${name}: starts empty with no sync cursor`, withStorage(async s => {
    assert.deepEqual(await s.listAgents(), []);
    assert.deepEqual(await s.listProjects('a1'), []);
    assert.deepEqual(await s.listChats('a1'), []);
    assert.deepEqual(await s.getSyncState('a1'), { agentId: 'a1', cursor: null, lastChangeSetId: null, syncedAt: null });
    const page = await s.getMessages('a1', 'c1');
    assert.deepEqual(page, { messages: [], hasOlder: false, hasNewer: false, olderCursor: null, newerCursor: null });
  }));

  test(`${name}: stores agents, projects, chats and messages per agent`, withStorage(async s => {
    const result = await s.applyChanges('a1', { id: 'cs1', operations: [
      { type: 'agent.upsert', agent: { displayName: 'Akira', metadata: { adapter: 'hayate-wss' }, updatedAt: at(1) } },
      { type: 'project.upsert', project: { id: 'p1', name: 'Hayate', metadata: { path: '/w' }, createdAt: at(0) } },
      { type: 'chat.upsert', chat: { id: 'c1', projectId: 'p1', title: 'Old', createdAt: at(1), updatedAt: at(2) } },
      { type: 'chat.upsert', chat: { id: 'c2', title: 'New', createdAt: at(1), updatedAt: at(9) } },
      ...msgOps('c1', 1, 3),
    ] }, cursor(1, 'e1', { stream: 'x' }));
    assert.deepEqual(result, { status: 'applied', cursor: cursor(1, 'e1', { stream: 'x' }) });
    await s.applyChanges('a2', { id: 'cs1', operations: [{ type: 'chat.upsert', chat: { id: 'c1', title: 'Other agent' } }] }, cursor(5, 'z'));

    assert.deepEqual((await s.listAgents()).map(a => [a.id, a.displayName]), [['a1', 'Akira'], ['a2', null]]);
    const agent = await s.getAgent('a1');
    assert.deepEqual(agent, { id: 'a1', displayName: 'Akira', metadata: { adapter: 'hayate-wss' }, createdAt: null, updatedAt: at(1) });
    assert.equal(await s.getAgent('nope'), null);
    assert.deepEqual(await s.listProjects('a1'), [{ id: 'p1', agentId: 'a1', name: 'Hayate', metadata: { path: '/w' }, createdAt: at(0), updatedAt: null }]);
    assert.deepEqual((await s.listChats('a1')).map(c => [c.id, c.projectId, c.title]), [['c2', null, 'New'], ['c1', 'p1', 'Old']], 'newest activity first');
    assert.deepEqual((await s.listChats('a2')).map(c => c.title), ['Other agent'], 'agents are isolated');
    const page = await s.getMessages('a1', 'c1');
    assert.deepEqual(page.messages[0], { id: 'm001', agentId: 'a1', chatId: 'c1', role: 'user', content: { text: 'message 1' }, metadata: {}, createdAt: at(1), updatedAt: null });
    assert.deepEqual((await s.getMessages('a2', 'c1')).messages, [], 'messages are isolated per agent');
    const sync = await s.getSyncState('a1');
    assert.deepEqual(sync.cursor, cursor(1, 'e1', { stream: 'x' }));
    assert.equal(sync.lastChangeSetId, 'cs1'); assert.equal(typeof sync.syncedAt, 'string');
  }));

  test(`${name}: message pages are bounded, ordered and stable in both directions`, withStorage(async s => {
    await s.applyChanges('a1', { id: 'fill', operations: [{ type: 'chat.upsert', chat: { id: 'c1' } }, ...msgOps('c1', 1, 25)] }, cursor(1));
    const latest = await s.getMessages('a1', 'c1', { limit: 10 });
    assert.deepEqual(ids(latest), msgOps('c1', 16, 25).map(o => o.message.id), 'latest page, chronological');
    assert.equal(latest.hasOlder, true); assert.equal(latest.hasNewer, false);
    const older = await s.getMessages('a1', 'c1', { limit: 10, before: latest.olderCursor });
    assert.deepEqual(ids(older), msgOps('c1', 6, 15).map(o => o.message.id));
    assert.equal(older.hasOlder, true); assert.equal(older.hasNewer, true);
    const oldest = await s.getMessages('a1', 'c1', { limit: 10, before: older.olderCursor });
    assert.deepEqual(ids(oldest), msgOps('c1', 1, 5).map(o => o.message.id));
    assert.equal(oldest.hasOlder, false); assert.equal(oldest.hasNewer, true);
    const newer = await s.getMessages('a1', 'c1', { limit: 10, after: oldest.newerCursor });
    assert.deepEqual(ids(newer), ids(older), 'after() walks forward without gaps or overlap');
    assert.equal(newer.hasOlder, true); assert.equal(newer.hasNewer, true);
    // A tail cursor stays valid: new messages appear after it, nothing is repeated.
    await s.applyChanges('a1', { id: 'more', operations: msgOps('c1', 26, 27) }, cursor(2));
    const tail = await s.getMessages('a1', 'c1', { limit: 10, after: latest.newerCursor });
    assert.deepEqual(ids(tail), ['m026', 'm027']); assert.equal(tail.hasNewer, false); assert.equal(tail.hasOlder, true);
    const none = await s.getMessages('a1', 'c1', { limit: 10, after: tail.newerCursor });
    assert.deepEqual(ids(none), []); assert.equal(none.hasNewer, false); assert.equal(none.newerCursor, tail.newerCursor);
    const max = await s.getMessages('a1', 'c1', { limit: LIMITS.pageMax });
    assert.equal(max.messages.length, 27); assert.equal(max.hasOlder, false);
  }));

  test(`${name}: equal timestamps are ordered by id and never skipped`, withStorage(async s => {
    const same = ['b', 'a', 'd', 'c', 'e'].map(id => ({ type: 'message.upsert', message: { id, chatId: 'c1', role: 'user', content: id, createdAt: at(5) } }));
    await s.applyChanges('a1', { id: 'same', operations: same }, cursor(1));
    const first = await s.getMessages('a1', 'c1', { limit: 2 });
    assert.deepEqual(ids(first), ['d', 'e']);
    const second = await s.getMessages('a1', 'c1', { limit: 2, before: first.olderCursor });
    assert.deepEqual(ids(second), ['b', 'c']);
    const third = await s.getMessages('a1', 'c1', { limit: 2, before: second.olderCursor });
    assert.deepEqual(ids(third), ['a']); assert.equal(third.hasOlder, false);
  }));

  test(`${name}: rejects invalid pagination`, withStorage(async s => {
    for (const options of [{ limit: 0 }, { limit: LIMITS.pageMax + 1 }, { limit: 1.5 }, { before: 'garbage' }, { after: '%%%' }, { before: null, after: 'x', limit: 1 }])
      await assert.rejects(s.getMessages('a1', 'c1', options), { code: 'INVALID_ARGUMENT' }, JSON.stringify(options));
    const page = await s.getMessages('a1', 'c1', { limit: 1 });
    assert.equal(page.messages.length, 0);
  }));

  test(`${name}: replaying a change set is idempotent`, withStorage(async s => {
    const changes = { id: 'cs-1', operations: [{ type: 'chat.upsert', chat: { id: 'c1', title: 'T' } }, ...msgOps('c1', 1, 3)] };
    assert.equal((await s.applyChanges('a1', changes, cursor(1))).status, 'applied');
    // Same id again (e.g. retry after a lost acknowledgement): no effect, even with a different cursor.
    const replay = await s.applyChanges('a1', changes, cursor(2));
    assert.deepEqual(replay, { status: 'duplicate', cursor: cursor(1) });
    assert.equal((await s.getMessages('a1', 'c1')).messages.length, 3);
    assert.deepEqual((await s.getSyncState('a1')).cursor, cursor(1));
    // Upserting the same entities under a new id converges instead of duplicating.
    assert.equal((await s.applyChanges('a1', { id: 'cs-2', operations: msgOps('c1', 1, 3) }, cursor(2))).status, 'applied');
    assert.equal((await s.getMessages('a1', 'c1')).messages.length, 3);
    // An older cursor without reset is stale and changes nothing.
    const stale = await s.applyChanges('a1', { id: 'cs-old', operations: [{ type: 'message.delete', chatId: 'c1', id: 'm001' }] }, cursor(1));
    assert.deepEqual(stale, { status: 'stale', cursor: cursor(2) });
    assert.equal((await s.getMessages('a1', 'c1')).messages.length, 3);
    // Change-set ids are scoped per agent.
    assert.equal((await s.applyChanges('a2', changes, cursor(1))).status, 'applied');
  }));

  test(`${name}: remembers at least ${LIMITS.appliedChangeSets} recent change-set ids`, withStorage(async s => {
    for (let seq = 1; seq <= LIMITS.appliedChangeSets; seq++) await s.applyChanges('a1', { id: `id-${seq}`, operations: [] }, cursor(seq));
    assert.equal((await s.applyChanges('a1', { id: 'id-1', operations: [] }, cursor(LIMITS.appliedChangeSets + 1))).status, 'duplicate');
  }));

  test(`${name}: data, cursor and idempotency record commit atomically`, async () => {
    let fail = true;
    const hooks = { beforeCommit: async () => { if (fail) throw Object.assign(new Error('crash before commit'), { code: 'TEST_CRASH' }); } };
    const s = await open({ hooks });
    await s.initialize();
    try {
      fail = false;
      await s.applyChanges('a1', { id: 'base', operations: [{ type: 'chat.upsert', chat: { id: 'c1', title: 'Before' } }, ...msgOps('c1', 1, 2)] }, cursor(1));
      fail = true;
      await assert.rejects(s.applyChanges('a1', { id: 'crash', operations: [
        { type: 'chat.upsert', chat: { id: 'c1', title: 'After' } }, ...msgOps('c1', 3, 6), { type: 'message.delete', chatId: 'c1', id: 'm001' },
        { type: 'agent.upsert', agent: { displayName: 'changed' } },
      ] }, cursor(2)), { code: 'TEST_CRASH' });
      assert.deepEqual((await s.getSyncState('a1')).cursor, cursor(1), 'cursor did not advance');
      assert.equal((await s.getSyncState('a1')).lastChangeSetId, 'base');
      assert.deepEqual(ids(await s.getMessages('a1', 'c1')), ['m001', 'm002'], 'no partial data');
      assert.equal((await s.listChats('a1'))[0].title, 'Before');
      assert.equal((await s.getAgent('a1')).displayName, null);
      // A first change set for a new agent rolls back completely, too.
      await assert.rejects(s.applyChanges('a3', { id: 'first', operations: msgOps('c1', 1, 1) }, cursor(1)), { code: 'TEST_CRASH' });
      assert.equal(await s.getAgent('a3'), null);
      assert.equal((await s.getSyncState('a3')).cursor, null);
      fail = false;
      // The rolled-back id is not remembered: the retry applies.
      assert.equal((await s.applyChanges('a1', { id: 'crash', operations: msgOps('c1', 3, 6) }, cursor(2))).status, 'applied');
      assert.deepEqual(ids(await s.getMessages('a1', 'c1')), ['m001', 'm002', 'm003', 'm004', 'm005', 'm006']);
    } finally { await s.close(); }
  });

  test(`${name}: invalid change sets are rejected without effect`, withStorage(async s => {
    await s.applyChanges('a1', { id: 'base', operations: msgOps('c1', 1, 1) }, cursor(1));
    const bad = [
      [{ id: 'x', operations: [{ type: 'sql.exec', sql: 'DROP TABLE' }] }, cursor(2)],
      [{ id: 'x', operations: [...msgOps('c1', 2, 2), { type: 'message.upsert', message: { id: 'm9', chatId: 'c1', role: 'user', content: 1 } }] }, cursor(2)],
      [{ id: '', operations: [] }, cursor(2)],
      [{ id: 'x', operations: [] }, { epoch: 'e1', seq: -1 }],
      [{ id: 'x', operations: [{ type: 'agent.upsert', agent: { id: 'someone-else' } }] }, cursor(2)],
      [{ id: 'x', operations: Array.from({ length: LIMITS.operations + 1 }, () => ({ type: 'project.delete', id: 'p' })) }, cursor(2)],
    ];
    for (const [changes, next] of bad) await assert.rejects(s.applyChanges('a1', changes, next), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(s.applyChanges('', { id: 'x', operations: [] }, cursor(2)), { code: 'INVALID_ARGUMENT' });
    assert.deepEqual(ids(await s.getMessages('a1', 'c1')), ['m001']);
    assert.deepEqual((await s.getSyncState('a1')).cursor, cursor(1));
  }));

  test(`${name}: cursor epochs, reset and compare-and-set`, withStorage(async s => {
    await s.applyChanges('a1', { id: 'e1-1', operations: [{ type: 'project.upsert', project: { id: 'p1' } }, { type: 'chat.upsert', chat: { id: 'c1', projectId: 'p1' } }, ...msgOps('c1', 1, 3)] }, cursor(3));
    // Another epoch requires an explicit reset.
    await assert.rejects(s.applyChanges('a1', { id: 'e2-1', operations: [] }, cursor(1, 'e2')), { code: 'CURSOR_CONFLICT' });
    // expectedCursor protects against a concurrent writer that already advanced.
    await assert.rejects(s.applyChanges('a1', { id: 'cas', operations: [] }, cursor(4), { expectedCursor: cursor(2) }), { code: 'CURSOR_CONFLICT' });
    assert.equal((await s.applyChanges('a1', { id: 'cas', operations: [] }, cursor(4), { expectedCursor: cursor(3) })).status, 'applied');
    // Reset replaces projects, chats and messages of this agent only, in the same transaction.
    await s.applyChanges('a2', { id: 'keep', operations: msgOps('c1', 1, 1) }, cursor(1));
    const reset = await s.applyChanges('a1', { id: 'e2-reset', reset: true, operations: [{ type: 'chat.upsert', chat: { id: 'c9' } }, ...msgOps('c9', 10, 10)] }, cursor(1, 'e2'));
    assert.equal(reset.status, 'applied');
    assert.deepEqual(await s.listProjects('a1'), []);
    assert.deepEqual((await s.listChats('a1')).map(c => c.id), ['c9']);
    assert.deepEqual(ids(await s.getMessages('a1', 'c1')), []);
    assert.deepEqual(ids(await s.getMessages('a2', 'c1')), ['m001'], 'other agent untouched');
    assert.deepEqual((await s.getSyncState('a1')).cursor, cursor(1, 'e2'));
    // expectedCursor null = "only if nothing was synced yet".
    await assert.rejects(s.applyChanges('a1', { id: 'init', operations: [] }, cursor(2, 'e2'), { expectedCursor: null }), { code: 'CURSOR_CONFLICT' });
    assert.equal((await s.applyChanges('a4', { id: 'init', operations: [] }, cursor(1), { expectedCursor: null })).status, 'applied');
  }));

  test(`${name}: new messages move their chat to the top`, withStorage(async s => {
    await s.applyChanges('a1', { id: '1', operations: [
      { type: 'chat.upsert', chat: { id: 'old', updatedAt: at(1) } }, { type: 'chat.upsert', chat: { id: 'new', updatedAt: at(50) } },
    ] }, cursor(1));
    assert.deepEqual((await s.listChats('a1')).map(c => c.id), ['new', 'old']);
    await s.applyChanges('a1', { id: '2', operations: msgOps('old', 60, 60) }, cursor(2));
    assert.deepEqual((await s.listChats('a1')).map(c => c.id), ['old', 'new']);
    await s.applyChanges('a1', { id: '3', operations: [{ type: 'chat.upsert', chat: { id: 'old', title: 'renamed', updatedAt: at(2) } }] }, cursor(3));
    assert.deepEqual((await s.listChats('a1')).map(c => [c.id, c.title]), [['old', 'renamed'], ['new', null]], 'metadata update keeps activity');
  }));

  test(`${name}: a reset starts a new idempotency generation`, withStorage(async s => {
    await s.applyChanges('a1', { id: 'snap', reset: true, operations: msgOps('c1', 1, 2) }, cursor(2));
    await s.applyChanges('a1', { id: 'page-2-4', operations: msgOps('c1', 3, 4) }, cursor(4));
    await s.applyChanges('a1', { id: 'resnap', reset: true, operations: msgOps('c1', 1, 2) }, cursor(2));
    assert.deepEqual(ids(await s.getMessages('a1', 'c1')), ['m001', 'm002']);
    // The same follow-up page after the re-sync must be stored again, not skipped as duplicate.
    assert.equal((await s.applyChanges('a1', { id: 'page-2-4', operations: msgOps('c1', 3, 4) }, cursor(4))).status, 'applied');
    assert.deepEqual(ids(await s.getMessages('a1', 'c1')), ['m001', 'm002', 'm003', 'm004']);
    assert.equal((await s.applyChanges('a1', { id: 'resnap', reset: true, operations: [] }, cursor(9))).status, 'duplicate', 'the reset itself stays idempotent');
  }));

  test(`${name}: deletes cascade within the agent`, withStorage(async s => {
    await s.applyChanges('a1', { id: '1', operations: [
      { type: 'project.upsert', project: { id: 'p1' } }, { type: 'chat.upsert', chat: { id: 'c1', projectId: 'p1' } }, { type: 'chat.upsert', chat: { id: 'c2' } },
      ...msgOps('c1', 1, 2), ...msgOps('c2', 3, 3),
    ] }, cursor(1));
    await s.applyChanges('a1', { id: '2', operations: [{ type: 'project.delete', id: 'p1' }, { type: 'message.delete', chatId: 'c2', id: 'm003' }] }, cursor(2));
    assert.equal((await s.listChats('a1')).find(c => c.id === 'c1').projectId, null, 'chat survives its project');
    assert.deepEqual(ids(await s.getMessages('a1', 'c2')), []);
    await s.applyChanges('a1', { id: '3', operations: [{ type: 'chat.delete', id: 'c1' }, { type: 'chat.delete', id: 'missing' }] }, cursor(3));
    assert.deepEqual((await s.listChats('a1')).map(c => c.id), ['c2']);
    assert.deepEqual(ids(await s.getMessages('a1', 'c1')), [], 'messages of a deleted chat are gone');
    // A message for an unknown chat creates a minimal chat entry so it is reachable.
    await s.applyChanges('a1', { id: '4', operations: msgOps('c7', 1, 1) }, cursor(4));
    assert.ok((await s.listChats('a1')).some(c => c.id === 'c7'));
  }));

  test(`${name}: serialises concurrent writers on the same agent`, withStorage(async s => {
    const results = await Promise.allSettled([1, 2, 3, 4].map(seq => s.applyChanges('a1', { id: `w${seq}`, operations: msgOps('c1', seq, seq) }, cursor(seq), { expectedCursor: null })));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1, 'exactly one initial writer wins');
    assert.ok(results.filter(r => r.status === 'rejected').every(r => r.reason.code === 'CURSOR_CONFLICT'));
    assert.equal((await s.getMessages('a1', 'c1')).messages.length, 1);
  }));

  test(`${name}: values round-trip unchanged`, withStorage(async s => {
    const content = { text: 'äöü ✓ 日本 "quotes" \\ back', parts: [1, 2.5, null, true, { nested: ['x'] }] };
    await s.applyChanges('a1', { id: 'rt', operations: [{ type: 'message.upsert', message: { id: 'm', chatId: 'c', role: 'tool', content, metadata: { k: [1] }, createdAt: '2026-03-04T05:06:07.089+02:00', updatedAt: 0 } }] },
      cursor(Number.MAX_SAFE_INTEGER, 'ep', { nested: { a: [1, 'b'] } }));
    const [m] = (await s.getMessages('a1', 'c')).messages;
    assert.deepEqual(m.content, content); assert.deepEqual(m.metadata, { k: [1] });
    assert.equal(m.createdAt, '2026-03-04T03:06:07.089Z'); assert.equal(m.updatedAt, '1970-01-01T00:00:00.000Z');
    assert.deepEqual((await s.getSyncState('a1')).cursor, cursor(Number.MAX_SAFE_INTEGER, 'ep', { nested: { a: [1, 'b'] } }));
  }));

  test(`${name}: operations fail after close`, async () => {
    const s = await open({}); await s.initialize(); await s.close();
    await assert.rejects(s.listAgents(), { code: 'CLOSED' });
    await assert.rejects(s.applyChanges('a1', { id: 'x', operations: [] }, cursor(1)), { code: 'CLOSED' });
  });

  if (reopen) test(`${name}: committed state, cursor and idempotency survive a restart`, async () => {
    const first = await open({}); await first.initialize();
    await first.applyChanges('a1', { id: 'persist', operations: [{ type: 'agent.upsert', agent: { displayName: 'Akira' } }, ...msgOps('c1', 1, 4)] }, cursor(7, 'e1', { s: 1 }));
    await first.close();
    const second = await reopen({}); await second.initialize();
    try {
      assert.equal((await second.getAgent('a1')).displayName, 'Akira');
      assert.deepEqual(ids(await second.getMessages('a1', 'c1', { limit: 2 })), ['m003', 'm004']);
      assert.deepEqual((await second.getSyncState('a1')).cursor, cursor(7, 'e1', { s: 1 }));
      assert.equal((await second.applyChanges('a1', { id: 'persist', operations: [] }, cursor(8))).status, 'duplicate');
    } finally { await second.close(); }
  });
}
