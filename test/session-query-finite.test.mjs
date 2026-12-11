import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sessionQueryPlugin } from '../src/session-query-plugin.ts';
async function catalogSource() {
 const root = await mkdtemp(path.join(os.tmpdir(), 'sq-fin-'));
 return { catalog: async () => ({ version: 1, scope: {}, root, indexDir: path.join(root, 'session-index'), allowed: ['d'], files: [], inline: [], reasons: [] }) };
}
async function invoke(sql) {
 let tool, stop;
 sessionQueryPlugin(await catalogSource()).activate({ registerTool: t => { tool = t; }, onStop: f => { stop = f; } });
 try { return JSON.parse(await tool.execute({ op: 'sql', sql }, { sessionKey: 'synthetic' })); } finally { await stop(); }
}
for (const sql of ['SELECT 1e999 AS n', 'SELECT -1e999 AS n', 'SELECT 1e308 * 2 AS n', 'SELECT 7 AS good UNION ALL SELECT 1e999 AS good']) {
 test(`non-finite SQL returns query rejection: ${sql}`, async () => {
  const r = await invoke(sql);
  assert.equal(r.ok, false); assert.equal(r.error, 'query_rejected_or_budget_exceeded');
 });
}
test('finite numbers, NULL, strings and denied queries preserve the public contract', async () => {
 const r = await invoke("SELECT 1e308 AS large, -1e308 AS negative, 0 AS zero, 1e-300 AS tiny, NULL AS absent, 'Infinity' AS text");
 assert.equal(r.ok, true); assert.deepEqual(r.rows, [{ large: 1e308, negative: -1e308, zero: 0, tiny: 1e-300, absent: null, text: 'Infinity' }]);
 const denied = await invoke('DROP TABLE events'); assert.equal(denied.error, 'query_rejected_or_budget_exceeded');
});
