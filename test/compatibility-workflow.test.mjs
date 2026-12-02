import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// The native producer is trusted by publication only at an enrolled workflow
// digest. Lock equality is not successful exact-source Core CI evidence.
test('native compatibility always executes the full Core suite before Plugins tests', async t => {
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
  const suite = '            node --import tsx --test --test-concurrency=4 test/*.test.ts';
  assert.ok(workflow.includes(suite));
  assert.ok(workflow.indexOf(suite) < workflow.indexOf('HARNESS_CORE_ROOT=/tmp/source/core'));
  assert.doesNotMatch(workflow, /Core suite not repeated|if node -e.*plugins\.lock/);
  assert.match(workflow, /timeout 3600 sh -ec/);
  assert.match(workflow, /--cap-drop ALL --security-opt no-new-privileges/);
});
