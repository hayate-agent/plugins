import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('native compatibility qualifies public Git workflow guidance before service tests', async t => {
  const workflow = await readFile(new URL('../.forgejo/workflows/compatibility.yml', import.meta.url), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (workflow === null) {
    const snapshot = JSON.parse(await readFile(new URL('../PUBLIC-SNAPSHOT.json', import.meta.url), 'utf8'));
    assert.equal(snapshot.schema, 1);
    assert.match(snapshot.sourceSHA, /^[a-f0-9]{40}$/);
    assert.ok(Array.isArray(snapshot.files));
    t.skip('public snapshot deliberately excludes native producer');
    return;
  }
  const guidance = '            node --test git-workflows/test.mjs git-workflows/*.test.mjs commit-and-push/*.test.mjs';
  assert.ok(workflow.includes(guidance), 'guidance and executable workflow tests are mandatory native qualification');
  assert.ok(workflow.indexOf(guidance) < workflow.indexOf('node --test workspace/test/'));
  assert.match(workflow, /^              plugins\) ;;$/m, 'public workflow qualification runs in the mandatory Plugins suite');
  assert.ok(workflow.indexOf('plugins) ;;') < workflow.indexOf(guidance));
});
