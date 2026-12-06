import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, cpSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64').toString('base64');
test('the workspace plugin loads without sharp and still accepts a valid image; an invalid one is refused by the signature check', () => {
 const source = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
 const copy = mkdtempSync(path.join(os.tmpdir(), 'workspace-nosharp-'));
 try {
  // Same repository layout (workspace + sibling shared modules), without any node_modules.
  for (const dir of ['workspace', 'shared']) cpSync(path.join(path.dirname(source), dir), path.join(copy, dir), { recursive: true, filter: file => !file.includes('node_modules') });
  writeFileSync(path.join(copy, 'workspace', 'probe.mjs'), `import plugin from './index.mjs'; import { loadDecoder, verifyDecodedImage } from './media-decode.mjs'; const png = ${JSON.stringify(PNG)};
   console.log(JSON.stringify({ plugin: typeof plugin.activate, decoder: await loadDecoder(), valid: (await verifyDecodedImage({ data: png, mimeType: 'image/png' })).mimeType, error: await verifyDecodedImage({ data: Buffer.from('not an image').toString('base64'), mimeType: 'image/png' }).then(() => null, e => e.message) }));`);
  const run = spawnSync(process.execPath, ['probe.mjs'], { cwd: path.join(copy, 'workspace'), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { plugin: 'function', decoder: null, valid: 'image/png', error: 'Only PNG, JPEG or WebP images with a matching signature are supported' });
 } finally { rmSync(copy, { recursive: true, force: true }); }
});
