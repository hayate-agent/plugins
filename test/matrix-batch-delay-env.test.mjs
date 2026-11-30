import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Exercises the materialized plugin bytes in Core. Run:
// HARNESS_CORE_ROOT=/path/to/materialized/core tsx --test test/matrix-batch-delay-env.test.mjs
const { matrixOptionsFromEnv } = await import(pathToFileURL(path.join(process.env.HARNESS_CORE_ROOT, 'src/builtin-plugins/matrix-channel.ts')).href);
const base = { MATRIX_HOMESERVER: 'https://example.org', MATRIX_ACCESS_TOKEN: 't' };
const batch = (v, legacy) => matrixOptionsFromEnv({
  ...base,
  ...(v === undefined ? {} : { MATRIX_TEXT_BATCH_DELAY_SECONDS: v }),
  ...(legacy === undefined ? {} : { HERMES_MATRIX_TEXT_BATCH_DELAY_SECONDS: legacy }),
}, '/unused').batchDelayMs;

test('valid batch delays are accepted', () => {
  assert.equal(batch(), 600);
  assert.equal(batch('0'), 0);
  assert.equal(batch('1.5'), 1500);
  assert.equal(batch(undefined, '2'), 2000);
});

test('invalid batch delays are rejected instead of silently disabling batching', () => {
  for (const v of ['abc', '-1', '1e9', 'Infinity', 'NaN', '1s']) {
    assert.throws(() => batch(v), /Invalid MATRIX_TEXT_BATCH_DELAY_SECONDS/, v);
  }
});
