import test from 'node:test';
import assert from 'node:assert/strict';
import { assertFeatureTarget } from './branch-policy.mjs';

test('protected destinations cannot be pushed from a feature branch', () => {
  for (const ref of ['refs/heads/main', 'refs/heads/master', 'refs/heads/release/v1']) {
    assert.throws(() => assertFeatureTarget({ branch: 'feature/a' }, ref, false), /reviewed feature-branch target/);
  }
  assert.doesNotThrow(() => assertFeatureTarget({ branch: 'feature/a' }, 'refs/heads/feature/b', false));
  assert.doesNotThrow(() => assertFeatureTarget({ branch: 'main' }, 'refs/heads/feature/b', false));
  assert.doesNotThrow(() => assertFeatureTarget({ branch: 'main' }, 'refs/heads/main', true));
});
