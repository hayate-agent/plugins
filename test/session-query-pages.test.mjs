import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sessionQueryPlugin } from '../src/session-query-plugin.ts';

test('filtered session pagination counts all scoped matches before slicing', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sq-pages-'));
  const inline = ['a', 'b', 'c', 'd', 'e', 'hidden', 'other'].map(id => ({
    id, key: id, dir: id === 'hidden' ? 'topic-hidden' : id === 'other' ? 'elsewhere' : 'topic-visible',
    revision: '1', entries: [],
  }));
  let tool, stop;
  sessionQueryPlugin({ catalog: async () => ({ version: 1, scope: {}, root,
    indexDir: path.join(root, 'session-index'), allowed: ['topic-visible', 'elsewhere'], files: [], inline, reasons: [] })
  }).activate({ registerTool: t => { tool = t; }, onStop: f => { stop = f; } });
  const page = async (sessionId, offset = 0) => JSON.parse(await tool.execute(
    { op: 'sessions', sessionId, offset, limit: 2 }, { sessionKey: 'synthetic' }));
  try {
    const ids = [], pages = [];
    let offset = 0;
    do {
      const p = await page('topic', offset);
      assert.equal(p.ok, true);
      pages.push([offset, p.total, p.nextOffset]);
      ids.push(...p.rows.map(r => r.native_id));
      offset = p.nextOffset;
    } while (offset != null && pages.length < 4);
    assert.deepEqual(pages, [[0, 5, 2], [2, 5, 4], [4, 5, null]]);
    assert.deepEqual(ids.sort(), ['a', 'b', 'c', 'd', 'e']);
    assert.equal((await page('topic', 8)).total, 5);
    assert.equal((await page('a')).total, 1);
    assert.equal((await page('missing')).total, 0);
    assert.equal((await page()).total, 6);
  } finally {
    await stop();
    await rm(root, { recursive: true, force: true });
  }
});
