// Optional agent host for deployments that don't install the Central WebUI add-on.
import { join } from 'node:path';
import { centralAdapter, discoverCentral } from '../central.mjs';
import { ops } from '../contract.mjs';
import { activate } from './addon.mjs';
import { readFile } from 'node:fs/promises';

export default {
  apiVersion: 1,
  updateAdmission: 'foreground-owned',
  async activate(api) {
    const config = join(api.home, 'project-automation.json');
    const { connection, agent } = JSON.parse(await readFile(config, 'utf8'));
    if (!connection || !agent || !api.foregroundWork || !api.mcpTools)
      throw Error('Central machine identity required');
    const target = (await discoverCentral(api.mcpTools, Object.keys(ops))).find((t) => t.id === connection);
    if (!target) throw Error('No matching Central connection');
    const adapter = centralAdapter(api.mcpTools, target);
    const board = (project, identity, action, args) =>
      api.foregroundWork(async () => {
        if (identity !== agent) throw Error('Wrong machine identity');
        const { result } = await adapter.invoke_provider_action({ project, action, arguments: args });
        return result;
      });
    const addon = await activate({ board, directory: api.home, config });
    api.onStop(addon.stop);
    api.registerService('project-automation', 1, { webhook: addon.webhook, settings: addon.settings });
  },
};
