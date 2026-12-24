import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Workspace } from '../service.mjs';
import { workspaceRequest } from '../../agent-link/workspace-protocol.mjs';
import { validateAgentRead, WorkspaceHTTP } from '../../dashboard-api/workspace-http.mjs';

test('command status projects through the authorized workspace stream without a model turn', async t => {
  const {workspace,stream} = await chat(t);
  const event = {runId:'job',seq:1,state:'running',command:'commit-and-push',phase:'Review'};
  workspace.channel.commandStatus({target:stream.id},event);
  const page = await workspaceRequest(workspace,{shareStandalone:true},'operator','messages',{action:'read',streamId:stream.id});
  assert.equal(page.commands[0].phase,'Review');
  assert.equal(page.busy,false);
  const list = await workspaceRequest(workspace,{shareStandalone:true},'operator','streams',{action:'list'});
  assert.equal(list.streams[0].command.runId,'job');
});

// The chat header of the WebUI picks model and reasoning for ONE chat (neutral feature `session-model-v1`), for Hayate agents like for PI hosts.
const MODELS = [{ ref: 'anthropic/claude-sonnet', reasoning: ['off', 'low', 'high'] }, { ref: 'openai/gpt-x', reasoning: ['off'] }, { ref: 'local/qwen', reasoning: ['off', 'medium', 'xhigh', 'max'] }];
async function chat(t, hostModels = { list: async () => MODELS }) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'session-model-'));
  const workspace = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  const delivered = [];
  await workspace.open(); await workspace.channel.start(async input => { delivered.push(input); });
  if (hostModels) workspace.hostModels = hostModels;
  t.after(async () => { await workspace.stop(); await rm(home, { recursive: true, force: true }); });
  const stream = await workspace.createStream('operator', { title: 'Models' });
  return { workspace, stream, delivered };
}
const ask = (workspace, streamId, input) => workspaceRequest(workspace, { shareStandalone: true }, 'operator', 'messages', { streamId, ...input });
// A chat that already ran a turn (the established `/model` + `/reasoning` path applies to it).
const used = (workspace, streamId) => workspace.store.change(data => { data.streams.find(item => item.id === streamId).messages.push({ id: 'earlier', role: 'user', text: 'earlier', at: Date.now() }); });

test('slash catalog is read-only, scoped, and excluded for literal peer chats', async t => {
  const { workspace, stream, delivered } = await chat(t);
  let entries = [{ name: 'first', kind: 'skill' }];
  const calls = [];
  workspace.hostSlashCommands = async (...args) => { calls.push(args); return entries; };
  const req = (input, config = { shareStandalone: true }, options) => workspaceRequest(workspace, config, 'operator', 'streams', { action: 'slash-commands', ...input }, options);
  assert.doesNotThrow(() => validateAgentRead('streams', { action: 'slash-commands' }));
  assert.deepEqual(await req({ streamId: stream.id }), { commands: entries });
  assert.deepEqual(calls, [['workspaces', 'operator', `plugin:workspaces:${stream.id}`]]);
  entries = [{ name: 'second' }];
  assert.deepEqual(await req({}), { commands: entries });
  await assert.rejects(req({ streamId: stream.id }, { shareStandalone: false }));
  await assert.rejects(req({ streamId: stream.id, projectId: 'other' }));
  assert.deepEqual(await req({ streamId: stream.id }, { shareStandalone: true }, { inbound: true }), { commands: [] });
  assert.equal(calls.length, 2);
  const http = new WorkspaceHTTP(new Map([['workspaces', { version: 1, implementation: workspace }]]));
  let response;
  assert.equal(await http.handle({ req: { method: 'GET' }, url: new URL(`http://localhost/api/workspace/slash-commands?streamId=${stream.id}`), json: (_res, status, body) => { response = { status, body }; } }), true);
  assert.deepEqual(response, { status: 200, body: { commands: entries } });
  assert.equal(delivered.length, 0);
});

test('new chat model defaults are live, bounded, and do not require a stream', async t => {
  let defaults = { model: 'anthropic/claude-sonnet', thinking: 'high' };
  const { workspace } = await chat(t, { list: async () => MODELS, defaults: () => defaults });
  const request = () => workspaceRequest(workspace, { shareStandalone: true }, 'operator', 'streams', { action: 'new-chat-models' });
  assert.deepEqual(await request(), { models: MODELS, current: defaults });
  defaults = { model: 'openai/gpt-x', thinking: 'off' };
  assert.deepEqual((await request()).current, defaults);
  defaults = {};
  assert.deepEqual((await request()).current, { model: null, thinking: null });
  const features = (await workspaceRequest(workspace, { shareStandalone: true }, 'operator', 'streams', { action: 'list' })).features;
  assert.ok(features.includes('new-chat-model-v1'));
  const old = await chat(t, { list: async () => MODELS });
  assert.equal((await workspaceRequest(old.workspace, { shareStandalone: true }, 'operator', 'streams', { action: 'list' })).features.includes('new-chat-model-v1'), false);
  assert.doesNotThrow(() => validateAgentRead('streams', { action: 'new-chat-models' }));
  await assert.rejects(() => workspaceRequest(workspace, { shareStandalone: false }, 'operator', 'streams', { action: 'new-chat-models' }));
  const project = await workspace.createProject('operator', { title: 'Project', cwd: workspace.cwd });
  const projectConfig = { projects: { shared: project.id }, shareStandalone: false };
  const projectFeatures = (await workspaceRequest(workspace, projectConfig, 'operator', 'streams', { action: 'list' })).features;
  assert.ok(projectFeatures.includes('new-chat-model-v1'));
  assert.deepEqual((await workspaceRequest(workspace, projectConfig, 'operator', 'streams', { action: 'new-chat-models', projectId: project.id })).current, { model: null, thinking: null });
  await assert.rejects(() => workspaceRequest(workspace, projectConfig, 'operator', 'streams', { action: 'new-chat-models', projectId: 'unshared' }));
  assert.equal((await workspaceRequest(workspace, projectConfig, 'operator', 'streams', { action: 'new-chat-models', projectId: project.id })).project, undefined, 'a project without own model settings reports none');
  // A project's own model settings run with every turn of its chats: reported so the dashboard explains which default they override.
  const pinned = await workspace.createProject('operator', { title: 'Pinned', cwd: workspace.cwd, settings: { model: 'local/qwen', thinking: 'medium', color: '#123456' } });
  const pinnedConfig = { projects: { shared: pinned.id }, shareStandalone: false };
  assert.deepEqual((await workspaceRequest(workspace, pinnedConfig, 'operator', 'streams', { action: 'new-chat-models', projectId: pinned.id })).project, { model: 'local/qwen', thinking: 'medium' });
});

test('new chat defaults use only the authorized effective creation directory', async t => {
  const seen = [];
  const { workspace } = await chat(t, { list: async () => MODELS, defaults: cwd => { seen.push(cwd); return {}; } });
  const child = path.join(workspace.cwd, 'child'); await mkdir(child);
  const project = await workspace.createProject('operator', { title: 'Project', cwd: child });
  const config = { shareStandalone: true, projects: { shared: project.id } };
  const request = input => workspaceRequest(workspace, config, 'operator', 'streams', { action: 'new-chat-models', ...input });
  await request({}); await request({ cwd: child }); await request({ projectId: project.id });
  assert.deepEqual(seen, [await realpath(workspace.cwd), await realpath(child), await realpath(child)]);
  await assert.rejects(() => request({ cwd: os.tmpdir() }));
  await assert.rejects(() => request({ projectId: project.id, cwd: child }));
  await assert.rejects(() => request({ projectId: 'unshared' }));
  assert.equal(seen.length, 3);
});

test('the agent lists its models with the reasoning levels of each, and what the chat uses now', async t => {
  const { workspace, stream } = await chat(t);
  assert.deepEqual(await ask(workspace, stream.id, { action: 'models' }), { models: MODELS, current: { model: null, thinking: null } });
  workspace.channel.turnEvent({ target: stream.id }, { type: 'usage', model: 'openai/gpt-x', thinking: 'off', input: 1, output: 1 });
  await workspace.store.change(() => {});
  assert.deepEqual((await ask(workspace, stream.id, { action: 'models' })).current, { model: 'openai/gpt-x', thinking: 'off' }, 'else the last answer says');
});

test('choosing sends the same operator commands as the chat, validates against the list, and is remembered per chat', async t => {
  const { workspace, stream, delivered } = await chat(t); await used(workspace, stream.id);
  assert.deepEqual(await ask(workspace, stream.id, { action: 'model', model: 'anthropic/claude-sonnet', thinking: 'high' }), { accepted: true });
  assert.deepEqual(delivered.map(item => [item.text, item.sender, item.target]), [['/model anthropic/claude-sonnet', 'operator', stream.id], ['/reasoning high', 'operator', stream.id]]);
  assert.deepEqual((await ask(workspace, stream.id, { action: 'models' })).current, { model: 'anthropic/claude-sonnet', thinking: 'high' });
  delivered.length = 0;
  assert.deepEqual(await ask(workspace, stream.id, { action: 'model', thinking: 'low' }), { accepted: true }, 'reasoning alone is checked against the chosen model');
  assert.deepEqual(delivered.map(item => item.text), ['/reasoning low']);
  const other = await workspace.createStream('operator', { title: 'Other' }); await used(workspace, other.id);
  assert.deepEqual((await ask(workspace, other.id, { action: 'models' })).current, { model: null, thinking: null }, 'another chat keeps its own');
});

test('refusals deliver nothing: unknown model, level the model lacks, level that does not exist, nothing chosen, peers, odd fields', async t => {
  const { workspace, stream, delivered } = await chat(t);
  await ask(workspace, stream.id, { action: 'model', model: 'openai/gpt-x' }); delivered.length = 0;
  assert.deepEqual(await ask(workspace, stream.id, { action: 'model', model: 'nobody/none' }), { refused: 'unknown-model' });
  assert.deepEqual(await ask(workspace, stream.id, { action: 'model', thinking: 'high' }), { refused: 'unsupported-reasoning' }, 'gpt-x only has off');
  assert.deepEqual(await ask(workspace, stream.id, { action: 'model', model: 'anthropic/claude-sonnet', thinking: 'max' }), { refused: 'unsupported-reasoning' });
  assert.deepEqual(await ask(workspace, stream.id, { action: 'model', thinking: 'turbo' }), { refused: 'unsupported-reasoning' });
  assert.deepEqual(await ask(workspace, stream.id, { action: 'model' }), { refused: 'nothing-chosen' });
  for (const bad of [{ model: 5 }, { thinking: ['high'] }, { model: 'x'.repeat(201) }, { model: 'openai/gpt-x', extra: 1 }]) await assert.rejects(ask(workspace, stream.id, { action: 'model', ...bad }), /refused/i, JSON.stringify(bad));
  await assert.rejects(workspaceRequest(workspace, { shareStandalone: true }, 'operator', 'messages', { action: 'model', streamId: stream.id, model: 'openai/gpt-x' }, { inbound: true }), /operator-only/);
  assert.equal(delivered.length, 0, 'nothing was delivered');
  assert.deepEqual((await ask(workspace, stream.id, { action: 'models' })).current.model, 'openai/gpt-x', 'a refusal changes nothing');
});

test('the model list is bounded and cleaned; a failing or missing Core view means no picker', async t => {
  const dirty = [{ ref: 'a/ok', reasoning: ['off', 'bogus', 'low', 5] }, { ref: 'has space/x' }, { ref: 5 }, null, { ref: 'noslash' }, ...Array.from({ length: 450 }, (_, i) => ({ ref: `p/m${i}`, reasoning: ['off'] }))];
  const { workspace, stream } = await chat(t, { list: async () => dirty });
  const { models } = await ask(workspace, stream.id, { action: 'models' });
  assert.equal(models.length, 400); assert.deepEqual(models[0], { ref: 'a/ok', reasoning: ['off', 'low'] }); assert.equal(models.some(item => /\s/.test(item.ref)), false);
  const broken = await chat(t, { list: async () => { throw Error('no catalogue'); } });
  assert.deepEqual((await ask(broken.workspace, broken.stream.id, { action: 'models' })).models, []);
  const none = await chat(t, null);
  await assert.rejects(ask(none.workspace, none.stream.id, { action: 'models' }), /refused/i, 'without a Core view the list is refused');
  await assert.rejects(ask(none.workspace, none.stream.id, { action: 'model', model: 'a/b' }), /refused/i, 'and nothing can be chosen');
  assert.equal(none.delivered.length, 0);
});

test('the feature is announced only with a Core view, models is a read and model is a command', async t => {
  const { workspace, stream } = await chat(t);
  const features = async w => (await workspaceRequest(w, { shareStandalone: true }, 'operator', 'streams', { action: 'list' })).features ?? [];
  assert.ok((await features(workspace)).includes('session-model-v1'));
  const none = await chat(t, null); assert.equal((await features(none.workspace)).includes('session-model-v1'), false);
  assert.doesNotThrow(() => validateAgentRead('messages', { action: 'models', streamId: stream.id }));
  assert.throws(() => validateAgentRead('messages', { action: 'model', streamId: stream.id, model: 'a/b' }), /Read-only/);
});

test('a choice the host reports as the operator selection is confirmed in the answer; otherwise it stays accepted-only', async t => {
  let selection = {};
  const { workspace, stream } = await chat(t, { list: async () => MODELS, selection: () => selection }); await used(workspace, stream.id);
  const choice = { action: 'model', model: 'anthropic/claude-sonnet', thinking: 'high' };
  assert.deepEqual(await ask(workspace, stream.id, choice), { accepted: true }, 'nothing applied by the host: nothing is claimed');
  selection = { model: 'anthropic/claude-sonnet', thinking: 'low' };
  assert.deepEqual(await ask(workspace, stream.id, choice), { accepted: true }, 'a partly different selection is not a confirmation');
  selection = { model: 'anthropic/claude-sonnet', thinking: 'high' };
  assert.deepEqual(await ask(workspace, stream.id, choice), { accepted: true, current: { model: 'anthropic/claude-sonnet', thinking: 'high' } });
  assert.deepEqual(await ask(workspace, stream.id, { action: 'model', thinking: 'high' }), { accepted: true, current: { model: 'anthropic/claude-sonnet', thinking: 'high' } });
});

test('a new chat keeps its first choice as its OWN settings: per turn, no operator command, the agent-wide selection untouched', async t => {
  const selection = { model: 'local/qwen', thinking: 'max' };
  const { workspace, stream, delivered } = await chat(t, { list: async () => MODELS, selection: () => selection });
  const other = await workspace.createStream('operator', { title: 'Other' });
  assert.deepEqual(await ask(workspace, stream.id, { action: 'model', model: 'anthropic/claude-sonnet', thinking: 'high' }),
    { accepted: true, current: { model: 'anthropic/claude-sonnet', thinking: 'high' } });
  assert.equal(delivered.length, 0, 'no /model or /reasoning: those change the agent-wide selection');
  assert.deepEqual(selection, { model: 'local/qwen', thinking: 'max' });
  assert.deepEqual((await ask(workspace, stream.id, { action: 'models' })).current, { model: 'anthropic/claude-sonnet', thinking: 'high' }, 'read back from the chat');
  assert.deepEqual((await ask(workspace, other.id, { action: 'models' })).current, { model: 'local/qwen', thinking: 'max' }, 'another chat is unchanged');
  assert.deepEqual(await ask(workspace, stream.id, { action: 'model', thinking: 'max' }), { refused: 'unsupported-reasoning' }, 'checked against the chat model');
  assert.deepEqual(await ask(workspace, stream.id, { action: 'model', thinking: 'low' }), { accepted: true, current: { model: 'anthropic/claude-sonnet', thinking: 'low' } });
  await workspaceRequest(workspace, { shareStandalone: true }, 'operator', 'messages', { action: 'send', streamId: stream.id, id: crypto.randomUUID(), text: 'hello' }).catch(() => {});
  const turn = delivered.find(item => item.text === 'hello');
  assert.ok(turn, 'the turn was delivered'); assert.deepEqual([turn.turn.model, turn.turn.thinking], ['anthropic/claude-sonnet', 'low'], 'the turn runs the chat settings');
  assert.deepEqual(await ask(workspace, stream.id, { action: 'model', model: 'openai/gpt-x', thinking: 'off' }), { accepted: true, current: { model: 'openai/gpt-x', thinking: 'off' } }, 'a chat with own settings keeps using them');
  assert.equal(delivered.filter(item => item.text.startsWith('/')).length, 0);
});
