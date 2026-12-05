import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverValidationCommands } from './default-validation.mjs';

test('discovers a declared npm test without executing it', async () => {
  const paths = [];
  const result = await discoverValidationCommands('/repo', { read: async p => { paths.push(p); return '{"scripts":{"test":"node --test"}}'; } });
  assert.deepEqual(paths, ['/repo/package.json']);
  assert.deepEqual(result, [{ file: 'npm', args: ['test'], timeoutMs: 600_000 }]);
});
test('distinguishes no known checks from broken configuration', async () => {
  const missing = Object.assign(new Error('missing'), { code: 'ENOENT' });
  assert.deepEqual(await discoverValidationCommands('/repo', { read: async () => { throw missing; } }), []);
  assert.deepEqual(await discoverValidationCommands('/repo', { read: async () => '{}' }), []);
  await assert.rejects(discoverValidationCommands('/repo', { read: async () => '{' }), /Invalid/);
  await assert.rejects(discoverValidationCommands('/repo', { read: async () => '{"scripts":{"test":""}}' }), /Invalid/);
  await assert.rejects(discoverValidationCommands('/repo', { read: async () => { throw new Error('private'); } }), /Unable/);
  await assert.rejects(discoverValidationCommands('relative'), /Absolute/);
});
