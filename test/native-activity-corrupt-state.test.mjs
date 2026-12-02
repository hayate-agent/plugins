import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Run: HARNESS_CORE_ROOT=/path/to/materialized/core tsx --test test/native-activity-corrupt-state.test.mjs
const core = process.env.HARNESS_CORE_ROOT;
const load = async () => ({
  ...(await import(pathToFileURL(path.join(core, 'src/builtin-plugins/native-activity.ts')).href)),
});
const ROOM = { channel: 'matrix', room: '!r:matrix.test' };

for (const [label, content] of [['truncated JSON', '{"sent":{"a":'], ['empty file', ''], ['null', 'null'], ['call without text', '{"sent":{},"calls":{"x":{"to":{"channel":"matrix","room":"!r:m"}}}}']]) {
  test(`corrupt activity state (${label}) does not disable delivery`, { skip: !core }, async () => {
    const { NativeActivityDelivery } = await load();
    const home = await mkdtemp(path.join(os.tmpdir(), 'native-corrupt-'));
    const file = path.join(home, 'activity.json');
    await writeFile(file, content);
    const rows = [];
    const delivery = new NativeActivityDelivery(file, async (_to, _id, text) => { rows.push(text); }, 60000);
    delivery.metadata(ROOM, 'task-1', 'running');
    await delivery.flush();
    delivery.stop();
    assert.deepEqual(rows, ['Dispatcher: running']);
    assert.doesNotThrow(() => JSON.parse(readFileSyncSafe(file)));
  });
}
import { readFileSync } from 'node:fs';
const readFileSyncSafe = (f) => readFileSync(f, 'utf8');
