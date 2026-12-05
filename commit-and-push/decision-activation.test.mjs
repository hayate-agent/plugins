import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlugin } from './index.mjs';

test('activation exposes an admin decision command and session-bound request service', async () => {
  const services = new Map(), tools = [], commands = [];
  const state = { root: '/repo', fingerprint: 'a'.repeat(64), paths: ['a'], commitPaths: ['old'] };
  const api = { services: { get: name => services.get(name) }, executionContexts: {},
    registerService: (name, version, implementation) => services.set(name, { version, implementation }),
    registerCommand: command => commands.push(command), registerTool: tool => tools.push(tool) };
  createPlugin(undefined, async () => state).activate(api);
  assert.equal(commands[0].admin, true);
  const request = JSON.parse(await tools.find(t => t.name === 'plugin_commit_and_push_request_decision').execute(
    { paths: ['a'], remote: 'origin', ref: 'refs/heads/main' }, { sessionKey: 's' }));
  assert.match(await commands[0].run(`show ${request.requestId}`, { sessionKey: 's' }), /commitPaths/);
  assert.match(await commands[0].run(`approve ${request.requestId}`, { sessionKey: 's' }), /recorded/);
  assert.equal(services.get('commit-and-push-decisions').implementation !== undefined, true);
});
