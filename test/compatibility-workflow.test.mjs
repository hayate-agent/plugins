import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// The native producer is trusted by publication only at an enrolled workflow
// digest. Lock equality is not successful exact-source Core CI evidence.
test('native compatibility requires every Core shard and the Plugins suite for one pinned pair', async t => {
  // Public snapshots deliberately omit the private native producer workflow.
  const file = new URL('../.forgejo/workflows/compatibility.yml', import.meta.url);
  const workflow = await readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (workflow === null) {
    const snapshot = JSON.parse(await readFile(new URL('../PUBLIC-SNAPSHOT.json', import.meta.url), 'utf8'));
    assert.equal(snapshot.schema, 1);
    t.skip('public snapshot has no native Forgejo producer workflow');
    return;
  }
  assert.match(workflow, /^        suite: \['1\/4', '2\/4', '3\/4', '4\/4', plugins\]$/m);
  assert.match(workflow, /--test-concurrency=4 --test-shard="\$CHECK_SUITE" test\/\*\.test\.ts/);
  assert.match(workflow, /^      fail-fast: false$/m);
  assert.ok(workflow.includes('CORE_SHA: ${{ needs.revisions.outputs.core }}'));
  assert.ok(workflow.includes('test "$(git -C "$work/core" rev-parse HEAD)" = "$CORE_SHA"'));
  assert.ok(workflow.includes('test "$(git -C "$work/plugins" rev-parse HEAD)" = "$GITHUB_SHA"'));
  assert.match(workflow, /^  compatibility:\n    needs: \[revisions, suites\]\n    if: \$\{\{ always\(\) \}\}$/m);
  assert.ok(workflow.includes('SUITES_RESULT: ${{ needs.suites.result }}'));
  assert.ok(workflow.includes('test "$PIN_RESULT" = success\n          test "$SUITES_RESULT" = success'));
  assert.doesNotMatch(workflow, /Core suite not repeated|if node -e.*plugins\.lock/);
  assert.match(workflow, /timeout 3600 sh -ec/);
  assert.match(workflow, /--cap-drop ALL --security-opt no-new-privileges/);
});
