import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { WebUIChannel } from '../index.mjs';
import { Workspace } from '../../workspace/service.mjs';

test('GET /api/workspace/files answers invalid directory input with 4xx, not a retryable 500', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'files-status-'));
  const root = path.join(home, 'root'); await mkdir(path.join(root, 'sub'), { recursive: true }); await writeFile(path.join(root, 'file.txt'), 'x');
  const workspace = new Workspace({ home, cwd: root, roots: [root], executionContexts: { async bind() {} } }); await workspace.open();
  const channel = new WebUIChannel({ home, port: 0, services: { get: name => name === 'workspaces' ? { version: 1, implementation: workspace } : undefined } });
  await channel.start(async () => {});
  t.after(async () => { await channel.stop(); await rm(home, { recursive: true, force: true }); });
  const get = p => fetch(channel.url + '/api/workspace/files?path=' + encodeURIComponent(p));
  assert.equal((await get(path.join(root, 'sub'))).status, 200);
  const cases = { relative: 'sub', outside: os.tmpdir(), missing: path.join(root, 'nope'), file: path.join(root, 'file.txt') };
  for (const [name, p] of Object.entries(cases)) {
    const r = await get(p);
    assert.ok(r.status >= 400 && r.status < 500, `${name}: ${r.status}`);
  }
});
