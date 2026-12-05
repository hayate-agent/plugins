import test from 'node:test';
import assert from 'node:assert/strict';
import { protectedPathPolicy } from './protected-paths.mjs';

test('provider protected paths cover exact paths and descendants but not prefixes', () => {
  const allowed = protectedPathPolicy(['private', 'config/secret']);
  assert.equal(allowed(['src/index.mjs', 'private-copy/file']), true);
  for (const path of ['private', 'private/key', 'config/secret', 'config/secret/key']) assert.equal(allowed([path]), false);
  assert.equal(protectedPathPolicy([])(['private/key']), true);
});

test('rejects invalid provider path configuration', () => {
  for (const paths of [null, ['/absolute'], ['../secret'], ['a//b'], ['a/'], ['.'], [5]]) {
    assert.throws(() => protectedPathPolicy(paths), /Invalid/);
  }
});
