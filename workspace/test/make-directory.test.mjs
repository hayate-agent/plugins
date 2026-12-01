import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, stat, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Files } from '../files.mjs';
import { workspaceRequest } from '../../agent-link/workspace-protocol.mjs';

// New folder from the dashboard's folder picker: real folders on a real disk.
async function setup(t) {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mkdir-')));
  const root = path.join(base, 'work'), outside = path.join(base, 'outside');
  await mkdir(path.join(root, 'a'), { recursive: true }); await mkdir(outside);
  await symlink(outside, path.join(root, 'escape'));
  const files = new Files([root]); await files.start();
  t.after(() => rm(base, { recursive: true, force: true }));
  return { base, root, outside, files };
}

test('a plain name creates a folder inside the roots; it is listed afterwards and is a real directory', async t => {
  const { root, files } = await setup(t);
  const made = await files.makeDirectory(path.join(root, 'a'), 'neu');
  assert.equal(made.directory, path.join(root, 'a', 'neu')); assert.equal(made.parent, path.join(root, 'a'));
  assert.ok((await stat(made.directory)).isDirectory());
  assert.deepEqual((await files.browse(path.join(root, 'a'))).entries.map(entry => entry.name), ['neu']);
  const spaced = await files.makeDirectory(root, 'Mein Projekt 2'); assert.equal(spaced.directory, path.join(root, 'Mein Projekt 2'));
});

test('refused: existing name, paths instead of names, hidden names, outside the roots, through a link out of the roots', async t => {
  const { root, outside, files } = await setup(t);
  await assert.rejects(files.makeDirectory(root, 'a'), { status: 409, message: 'exists' });
  for (const bad of ['', ' ', 'x/y', '..', '.', '.hidden', 'a\\b', 'a\nb', 'x'.repeat(129), ' lead', 'trail ', 5, undefined]) await assert.rejects(files.makeDirectory(root, bad), { status: 400 }, JSON.stringify(bad));
  await assert.rejects(files.makeDirectory(outside, 'evil'), { status: 403 });
  await assert.rejects(files.makeDirectory(path.join(root, 'escape'), 'evil'), { status: 403 }, 'a link out of the root is no way out');
  await assert.rejects(files.makeDirectory(path.join(root, 'missing'), 'x'), { status: 404 });
  await assert.rejects(files.makeDirectory(path.join(root, '..'), 'x'), { status: 403 });
  await assert.rejects(stat(path.join(outside, 'evil')), { code: 'ENOENT' });
});

test('neutral protocol: directory-create-v1 is announced with working-directory-v1 and answers refusals as data', async t => {
  const { root, files } = await setup(t);
  const workspace = { snapshot: () => ({ projects: [], streams: [] }), stream: () => ({ projectId: null }), files };
  const config = { projects: {}, shareStandalone: true };
  const ask = input => workspaceRequest(workspace, config, 'operator', 'streams', input);
  const features = (await ask({ action: 'list' })).features;
  assert.ok(features.includes('working-directory-v1') && features.includes('directory-create-v1'));
  assert.equal((await ask({ action: 'make-directory', path: root, name: 'viaProtocol' })).directory, path.join(root, 'viaProtocol'));
  assert.deepEqual(await ask({ action: 'make-directory', path: root, name: 'viaProtocol' }), { error: 'exists' });
  assert.deepEqual(await ask({ action: 'make-directory', path: root, name: '../x' }), { error: 'invalid-name' });
  assert.deepEqual(await ask({ action: 'make-directory', path: '/', name: 'x' }), { error: 'not-allowed' });
  await assert.rejects(ask({ action: 'make-directory', path: 5, name: 'x' }), /refused/);
  // Without standalone sharing the agent offers neither folders nor creation.
  await assert.rejects(workspaceRequest(workspace, { projects: {} }, 'operator', 'streams', { action: 'make-directory', path: root, name: 'z' }));
  assert.ok(!(await workspaceRequest(workspace, { projects: {} }, 'operator', 'streams', { action: 'list' })).features.includes('directory-create-v1'));
});
