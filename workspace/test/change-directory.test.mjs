import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Workspace } from '../service.mjs';
import { workspaceRequest } from '../../agent-link/workspace-protocol.mjs';

// Folder change of an EXISTING chat (`chat-directory-change-v1`): the host owns the rebind and refuses busy chats.
async function setup(t, { change = true } = {}) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'chat-cwd-')));
  const a = path.join(home, 'a'), b = path.join(home, 'b'); await mkdir(a); await mkdir(b);
  const bindings = new Map(), changes = [];
  let busy = false;
  const executionContexts = {
    get: key => bindings.get(key),
    async bind(key, value) { bindings.set(key, { cwd: value.cwd, directories: value.directories ?? [value.cwd] }); return bindings.get(key); },
    ...(change ? { async change(key, value) {
      if (busy) throw Error('Session has active or queued work; change the folder when the chat is idle');
      changes.push([key, value.cwd]); bindings.set(key, { cwd: value.cwd, directories: [value.cwd] }); return bindings.get(key);
    } } : {}),
  };
  const workspace = new Workspace({ home, cwd: home, executionContexts });
  await workspace.open();
  t.after(async () => { await workspace.stop(); await rm(home, { recursive: true, force: true }); });
  return { home, a, b, workspace, bindings, changes, setBusy: value => { busy = value; } };
}
const config = { projects: {}, shareStandalone: true };

test('an idle standalone chat moves to another folder through the host; presentation follows only after acceptance', async t => {
  const { a, b, workspace, bindings, changes, setBusy } = await setup(t);
  const stream = await workspace.createStream('operator', { title: 'Chat', cwd: a });
  const key = `plugin:workspaces:${stream.id}`;
  const ask = input => workspaceRequest(workspace, config, 'operator', 'streams', input);
  assert.ok((await ask({ action: 'list' })).features.includes('chat-directory-change-v1'));

  setBusy(true);
  await assert.rejects(ask({ action: 'change-directory', streamId: stream.id, cwd: b }), /active or queued work/);
  assert.equal(workspace.stream('operator', stream.id).cwd, a, 'a refused change keeps the folder');
  assert.equal(bindings.get(key).cwd, a);

  setBusy(false);
  assert.deepEqual(await ask({ action: 'change-directory', streamId: stream.id, cwd: b }), { cwd: b, directories: [b] });
  assert.equal(workspace.stream('operator', stream.id).cwd, b);
  assert.deepEqual(workspace.snapshot('operator').streams.find(item => item.id === stream.id).cwd, b, 'the snapshot carries the new folder');
  assert.deepEqual(changes, [[key, b]]);
  // Same folder again: no host call.
  await ask({ action: 'change-directory', streamId: stream.id, cwd: b });
  assert.equal(changes.length, 1);
});

test('refused: folders outside the roots, missing input, project chats, archived chats', async t => {
  const { home, a, workspace, changes } = await setup(t);
  const outside = await realpath(await mkdtemp(path.join(os.tmpdir(), 'chat-cwd-out-')));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const stream = await workspace.createStream('operator', { title: 'Chat', cwd: a });
  await assert.rejects(workspace.changeDirectory('operator', stream.id, { cwd: outside }));
  await assert.rejects(workspace.changeDirectory('operator', stream.id, { cwd: '' }), /folder is required/);
  await assert.rejects(workspaceRequest(workspace, config, 'operator', 'streams', { action: 'change-directory', streamId: stream.id }));
  const project = await workspace.createProject('operator', { title: 'P', cwd: home });
  const inProject = await workspace.createStream('operator', { projectId: project.id });
  await assert.rejects(workspace.changeDirectory('operator', inProject.id, { cwd: a }), /project/);
  assert.equal(changes.length, 0);
});

test('older hosts without change(): the feature is not announced and the action is refused', async t => {
  const { a, b, workspace } = await setup(t, { change: false });
  const stream = await workspace.createStream('operator', { title: 'Chat', cwd: a });
  const ask = input => workspaceRequest(workspace, config, 'operator', 'streams', input);
  assert.ok(!(await ask({ action: 'list' })).features.includes('chat-directory-change-v1'));
  await assert.rejects(workspace.changeDirectory('operator', stream.id, { cwd: b }), /Update the Hayate host/);
});
