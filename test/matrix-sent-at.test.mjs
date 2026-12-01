import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Exercises the materialized plugin bytes in Core. Run:
// HARNESS_CORE_ROOT=/path/to/materialized/core tsx --test test/matrix-sent-at.test.mjs
const { MatrixChannel } = await import(pathToFileURL(path.join(process.env.HARNESS_CORE_ROOT, 'src/builtin-plugins/matrix-channel.ts')).href);
const room = '!room:example.org', bot = '@bot:example.org', owner = '@owner:example.org';

test('Matrix inputs carry the homeserver send time (survives backfill), never a host time', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'matrix-sent-at-'));
  const got = [];
  const ch = new MatrixChannel({ homeserver: 'https://hs.example', accessToken: 'secret', userId: bot, e2ee: false,
    allowedUsers: [owner], allowAllUsers: false, allowedRooms: [], freeRooms: [], optionalReplyRooms: [],
    requireMention: false, autoThread: false, dmAutoThread: false, processNotices: false, approvers: [],
    batchDelayMs: 0, syncStateFile: path.join(dir, 'sync.json'), mediaMaxBytes: 1024,
    fetch: async url => {
      const p = new URL(url).pathname;
      if (p.endsWith('/state/m.room.encryption')) return new Response('{}', { status: 404 });
      if (p.endsWith('/joined_members')) return Response.json({ joined: { [bot]: {}, [owner]: {} } });
      return Response.json({});
    } });
  ch.userId = bot;
  ch.deliver = async input => { got.push(input); };
  const sent = Date.UTC(2026, 10, 30, 22, 50);
  for (const [id, ts] of [['$a', sent], ['$b', undefined], ['$c', 'x']]) {
    await ch.onEvent(room, { type: 'm.room.message', event_id: id, sender: owner, ...(ts !== undefined ? { origin_server_ts: ts } : {}), content: { msgtype: 'm.text', body: 'heute Abend' } });
    assert.equal(await ch.recovery.settle(), true);
  }
  assert.deepEqual(got.map(input => input.sentAt), [sent, undefined, undefined]);
});
