import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import plugin from './index.mjs';

test('commit skill documents the native tool invocation without assuming availability', async () => {
  const skill = await readFile(new URL('./skills/hayate-commit-and-push/SKILL.md', import.meta.url), 'utf8');
  for (const token of ['plugin_commit_and_push', 'plugin_commit_and_push_inspect', 'paths', 'remote', 'ref', 'message', 'noPush: true', 'current session', 'unavailable']) {
    assert.ok(skill.includes(token), `missing ${token}`);
  }
  assert.match(skill, /not a `--repo` argument/);
});

test('registered PR operations route Forgejo inputs through host validation', async () => {
  const tools = [];
  plugin.activate({ registerTool(value) { tools.push(value); }, registerCommand() {}, foregroundWork(fn) { return fn(); }, onStop() {} });
  const tool = tools.find(t => t.name === 'plugin_pr_operations');
  const input = { provider: 'forgejo', operation: 'inspect', repo: 'owner/project', number: 7 };
  await assert.rejects(tool.execute(input), /explicit tea login/);
  await assert.rejects(tool.execute({ ...input, login: 'forge' }), /valid expectedHost URL/);
});

test('registers PR command and rejects malformed input before any work', async () => {
  const commands = [];
  plugin.activate({ registerTool() {}, registerCommand(command) { commands.push(command); }, foregroundWork(fn) { return fn(); }, onStop() {} });
  const command = commands.find(c => c.name === 'pr-and-merge');
  assert.ok(command);
  await assert.rejects(command.run('not-json', { sessionKey: 's' }), /JSON object/);
  await assert.rejects(command.run('{}', {}), /session key/);
});

test('registers the guidance tool and returns scoped guidance', async () => {
  const tools = [];
  assert.equal(plugin.apiVersion, 1);
  plugin.activate({ registerTool(value) { tools.push(value); }, registerCommand() {}, foregroundWork(fn) { return fn(); }, onStop() {} });
  assert.deepEqual(tools.map(t => t.name), ['plugin_pr_review_workflow', 'plugin_pr_operations', 'plugin_git_workflow_guidance']);
  const tool = tools[2];
  for (const workflow of tool.parameters.properties.workflow.enum) {
    assert.ok((await tool.execute({ workflow })).length > 40);
  }
  await assert.rejects(() => tool.execute({ workflow: 'invalid' }), /Unknown workflow/);
});
