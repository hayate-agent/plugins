import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readMachineGrant, updateMachineGrant } from './machine-grants.mjs';

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-policy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('grant updates rotate revisions, preserve unrelated grants and write a private file', async t => {
  const dir = await fixture(t);
  await updateMachineGrant(dir, 'set', 'a', ['hermes_list']);
  await updateMachineGrant(dir, 'set', 'b', ['hermes_get']);
  const [a, b] = await Promise.all(['a', 'b'].map(id => readMachineGrant(dir, id)));
  await updateMachineGrant(dir, 'set', 'a', ['hermes_list', 'hermes_get']);
  const changed = await readMachineGrant(dir, 'a');
  assert.notEqual(changed.revision, a.revision);
  assert.deepEqual(changed.tools, ['hermes_list', 'hermes_get']);
  assert.equal(await updateMachineGrant(dir, 'revoke', 'a'), true);
  assert.equal(await readMachineGrant(dir, 'a'), null);
  assert.equal(await updateMachineGrant(dir, 'revoke', 'a'), false);
  await updateMachineGrant(dir, 'set', 'a', a.tools);
  const reinstated = await readMachineGrant(dir, 'a');
  assert.ok(![a.revision, changed.revision].includes(reinstated.revision));
  assert.deepEqual(await readMachineGrant(dir, 'b'), b);
  assert.equal((await stat(path.join(dir, 'machine-grants.json'))).mode & 0o777, 0o600);
});

test('invalid changes, locked writers and malformed policies leave the file untouched', async t => {
  const dir = await fixture(t);
  const file = path.join(dir, 'machine-grants.json');
  await updateMachineGrant(dir, 'set', 'a', ['hermes_list']);
  const before = await readFile(file, 'utf8');
  await assert.rejects(updateMachineGrant(dir, 'set', 'a', ['unknown']), /Invalid action/);
  await mkdir(`${file}.lock`);
  await assert.rejects(updateMachineGrant(dir, 'revoke', 'a'), /locked/);
  assert.equal(await readFile(file, 'utf8'), before);
  await rmdir(`${file}.lock`);
  await writeFile(file, '{');
  await assert.rejects(updateMachineGrant(dir, 'revoke', 'a'), SyntaxError);
  assert.equal(await readFile(file, 'utf8'), '{');
  await assert.rejects(stat(`${file}.lock`), { code: 'ENOENT' });
});
