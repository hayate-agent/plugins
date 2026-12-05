import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, symlinkSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseChildReviewReceipt, readChildReviewReceipt } from './child-receipt.mjs';

test('requires exact nonce-bound PASS or BLOCKED receipt', () => {
  assert.equal(parseChildReviewReceipt('{"token":"n","state":"PASS"}', 'n'), 'PASS');
  assert.equal(parseChildReviewReceipt('{"token":"n","state":"BLOCKED"}', 'n'), 'BLOCKED');
  for (const raw of ['null', '[]', '{}', '{', '{"token":"x","state":"PASS"}',
    '{"token":"n","state":"PASS","extra":true}', '{"token":"n","state":"OTHER"}', 'a'.repeat(1001)]) {
    assert.equal(parseChildReviewReceipt(raw, 'n'), undefined);
  }
});

test('only reads small regular files without following symlinks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'child-receipt-'));
  try {
    const file = join(dir, 'receipt');
    writeFileSync(file, '{"token":"n","state":"PASS"}');
    assert.equal(readChildReviewReceipt(file, 'n'), 'PASS');
    symlinkSync(file, join(dir, 'link'));
    assert.equal(readChildReviewReceipt(join(dir, 'link'), 'n'), undefined);
    mkdirSync(join(dir, 'directory'));
    assert.equal(readChildReviewReceipt(join(dir, 'directory'), 'n'), undefined);
    writeFileSync(file, 'a'.repeat(1001));
    assert.equal(readChildReviewReceipt(file, 'n'), undefined);
    assert.equal(readChildReviewReceipt(join(dir, 'missing'), 'n'), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
