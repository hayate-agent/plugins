import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardChildTool } from './pi-child-guard.mjs';

test('review child is confined to repository reads and one receipt write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-guard-'));
  try {
    const root = join(dir, 'repo'); mkdirSync(root); mkdirSync(join(root, '.git'));
    writeFileSync(join(root, 'file'), 'ok'); writeFileSync(join(dir, 'outside'), 'no');
    symlinkSync(join(dir, 'outside'), join(root, 'link'));
    symlinkSync(join(root, '.git'), join(root, 'control'));
    const options = { root, receipt: join(dir, 'receipt') };
    const allow = (toolName, path) => guardChildTool({ toolName, input: { path } }, options);
    assert.equal(allow('read', 'file'), undefined);
    assert.equal(allow('ls', root), undefined);
    assert.equal(allow('write', options.receipt), undefined);
    for (const [tool, path] of [['read', '../outside'], ['read', 'link'], ['read', '.git'], ['read', 'control'], ['read', 'missing'], ['write', 'file'], ['bash', 'file'], ['edit', 'file'], ['find', root]]) {
      assert.equal(allow(tool, path).block, true, `${tool} ${path}`);
    }
    const event = { toolName: 'read', input: { path: 'file' } };
    guardChildTool(event, options);
    assert.equal(event.input.path, realpathSync(join(root, 'file')));
    assert.equal(guardChildTool({toolName:'read', input:{}}, options).block, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
