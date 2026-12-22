// Run: node --import <core>/node_modules/tsx/dist/loader.mjs workspace/test/host.mjs <core>
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
const core = path.resolve(process.argv[2]);
const load = file => import(pathToFileURL(path.join(core, file)).href);
const { Harness } = await load('src/harness.ts');
const { PluginHost } = await load('src/plugins.ts');
const { ExecutionContexts } = await load('src/execution-contexts.ts');
const { FakeRuntime } = await load('test/fakes.ts');
const home = await mkdtemp(path.join(os.tmpdir(), 'workspace-host-'));
const directory = path.join(home, 'repo'); await mkdir(directory);
const host = new PluginHost(); const runtime = new FakeRuntime();
const harness = new Harness({ runtime, attachmentRoot: path.join(home, 'attachments'), tickMs: 60000, updateBlockers: () => host.updateBlockers() });
const contexts = new ExecutionContexts(path.join(home, 'contexts.json'), home); await contexts.load();
const files = ['credentials/index.mjs', 'workspace/index.mjs'].map(file => pathToFileURL(path.resolve(new URL('../../', import.meta.url).pathname, file)).href);
try {
  await host.load(files.map(url => new URL(url).pathname), { home, cwd: home, agent: 'Test', executionContexts: {
    get: key => contexts.get(key), bind: (key, value) => harness.withForegroundWork(() => contexts.bind(key, value)),
  }, foregroundWork: work => harness.withForegroundWork(work) }, [], []);
  const workspace = host.services.get('workspaces').implementation;
  const command = host.commands.get('workspace');
  const project = JSON.parse(await command.run('project ' + JSON.stringify({ title: 'Headless project', cwd: directory }), { sessionKey: 'console:local' }));
  const stream = JSON.parse(await command.run('stream ' + JSON.stringify({ projectId: project.id }), { sessionKey: 'console:local' }));
  assert.equal(contexts.get(`plugin:workspaces:${stream.id}`).cwd, directory);
  for (const channel of host.channels.values()) harness.addChannel(channel);
  await harness.start();
  // Use the gateway's registered service with the real Workspace host channel.
  const review = host.services.get('workspace-teams-review').implementation;
  const configured = workspace.classifyTeams;
  workspace.classifyTeams = async ({ text }) => ['Danke!', 'Alles klar!'].includes(text) ? 'QUIET' : 'REVIEW';
  const hash = value => createHash('sha256').update(value).digest('hex');
  const thread = '19:fixture@thread.v2', key = hash(thread);
  const target = `https://teams.microsoft.com/l/chat/${encodeURIComponent(thread)}/conversations`;
  const input = (id, text) => ({ key, id: hash(id), teamsMessageId: id, text, target });
  assert.deepEqual(await review.receive(input('ignored', 'Danke!')), { ignored: true, reason: 'not_actionable' });
  assert.equal(runtime.sessions.size, 0);
  assert.equal(workspace.snapshot('operator').streams.some(value => value.origin === 'teams'), false);
  const accepted = await review.receive(input('request', 'Please explain why the test failed.'));
  await harness.drained();
  assert.equal(runtime.sessions.get(`plugin:workspaces:${accepted.streamId}`).prompts.length, 1);
  assert.deepEqual(await review.receive(input('noise', 'Alles klar!')), { ignored: true, reason: 'not_actionable' });
  assert.equal(runtime.sessions.get(`plugin:workspaces:${accepted.streamId}`).prompts.length, 1);
  workspace.classifyTeams = configured;
  // No model in this temporary home: a new message must reach private review.
  assert.equal((await review.receive(input('unconfigured', 'An indirect work blocker'))).accepted, true);
  await harness.drained();
  assert.equal(runtime.sessions.get(`plugin:workspaces:${accepted.streamId}`).prompts.length, 2);
  const message = { id: randomUUID(), streamId: stream.id, text: 'Headless delegated context' };
  await command.run('send ' + JSON.stringify(message), { sessionKey: 'console:local' }); await harness.drained();
  await command.run('send ' + JSON.stringify(message), { sessionKey: 'console:local' }); await harness.drained();
  assert.equal(runtime.sessions.get(`plugin:workspaces:${stream.id}`).prompts.length, 1);
  assert.equal(workspace.stream('operator', stream.id).messages.filter(m => m.role === 'assistant').length, 1);
  // drained() can precede the channel's persisted terminal status callback.
  // Duplicate acceptance no longer delivers again merely to wait for that callback.
  for (let i = 0; i < 100 && !workspace.stream('operator', stream.id).unread; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(workspace.stream('operator', stream.id).unread, true);
  const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'red' } }).png().toBuffer();
  const chunk = { uploadId: randomUUID(), index: 0, data: png.toString('base64'), mimeType: 'image/png', final: true };
  if (workspace.imageUploads) {
   const media = await workspace.uploadMedia('operator', stream.id, chunk);
   await workspace.submit('operator', stream.id, { id: randomUUID(), text: '', attachments: [{ id: media.id }] });
   await harness.drained();
   const images = runtime.sessions.get(`plugin:workspaces:${stream.id}`).options.at(-1).images;
   assert.deepEqual(images, [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }]);
   assert.deepEqual(workspace.snapshot('operator').streams.find(value => value.id === stream.id).features, ['image-prompt-v1']);
  } else {
   // Core without channel attachments: refuse explicitly, never drop images silently.
   await assert.rejects(workspace.uploadMedia('operator', stream.id, chunk), /Update the Hayate host/);
   await assert.rejects(workspace.submit('operator', stream.id, { id: randomUUID(), text: '', attachments: [{ id: 'x' }] }), /Update the Hayate host/);
   assert.deepEqual(workspace.snapshot('operator').streams.find(value => value.id === stream.id).features, []);
  }
  if (workspace.hostInputStatus) {
    assert.equal(workspace.stream('operator', stream.id).messages.find(m => m.id === message.id).deliveryStatus, 'completed');
    const session = runtime.sessions.get(`plugin:workspaces:${stream.id}`);
    let release, started;
    const active = new Promise(resolve => { started = resolve; });
    release = session.hold(started);
    const activeId = randomUUID(), steerId = randomUUID(), idleId = randomUUID();
    const submit = (id, text, mode) => workspace.submit('operator', stream.id, { id, text, mode });
    const status = id => workspace.stream('operator', stream.id).messages.find(m => m.id === id)?.deliveryStatus;
    try {
      await submit(activeId, 'Active work'); await active;
      assert.equal((await submit(steerId, 'Steered work', 'steer')).deliveryStatus, 'steer-queued');
      assert.equal((await submit(idleId, 'Fails when idle', 'idle')).deliveryStatus, 'idle-queued');
      assert.equal(status(message.id), 'completed');
      const answer = runtime.answer;
      runtime.answer = (text, key) => { if (text.startsWith('Fails when idle')) throw Error('Controlled runtime failure'); return answer(text, key); };
    } finally { release(); }
    await harness.drained();
    assert.equal(status(activeId), 'completed');
    assert.equal(status(steerId), 'completed');
    assert.equal(status(idleId), 'failed');
    const stopped = randomUUID();
    harness.paused = true;
    await submit(stopped, 'Drop me without running', 'idle');
    assert.equal(status(stopped), 'idle-queued');
    await harness.stopConversation(`plugin:workspaces:${stream.id}`);
    await harness.drained();
    assert.equal(status(stopped), 'cancelled');
    assert.equal(session.prompts.some(prompt => prompt.includes('Drop me without running')), false);
    harness.resume();
  }
  assert.equal(harness.acquireUpdateAdmission(1000).status, 'admitted');
  console.log('Headless workspace: real host service/channel registration, commands, context binding, durable reply, deduplication and admission passed without WebUI.');
} finally { await harness.stop(1000); await host.stop(); await rm(home, { recursive: true, force: true }); }
