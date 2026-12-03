import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import plugin from './index.mjs';

test('registers the guidance tool and returns scoped guidance', async () => {
  let tool;
  assert.equal(plugin.apiVersion, 1);
  plugin.activate({ registerTool(value) { assert.equal(tool, undefined); tool = value; } });
  assert.equal(tool.name, 'plugin_git_workflow_guidance');
  for (const workflow of tool.parameters.properties.workflow.enum) {
    assert.ok((await tool.execute({ workflow })).length > 40);
  }
  await assert.rejects(() => tool.execute({ workflow: 'invalid' }), /Unknown workflow/);
});
