import test from 'node:test';
import assert from 'node:assert/strict';
import { selectOwnedChanges } from './selection.mjs';

const rename = [{ status: 'R ', paths: ['new', 'old'] }];
test('requires both sides of renames in an exact explicit manifest', () => {
  assert.deepEqual(selectOwnedChanges(rename, ['old', 'new']), ['new', 'old']);
  assert.throws(() => selectOwnedChanges(rename, ['new']), /outside/);
  assert.throws(() => selectOwnedChanges(rename, ['old', 'new', 'extra']), /unchanged/);
});
test('rejects unsafe paths, duplicates and unresolved entries', () => {
  for (const paths of [[], ['../x'], ['/x'], ['a', 'a'], ['a\0b']]) {
    assert.throws(() => selectOwnedChanges([{ status: '??', paths: ['a'] }], paths));
  }
  assert.throws(() => selectOwnedChanges([{ status: 'UU', paths: ['a'] }], ['a']), /Unmerged/);
  assert.throws(() => selectOwnedChanges([{ status: ' M', paths: ['foreign'] }], ['a']), /outside/);
});
