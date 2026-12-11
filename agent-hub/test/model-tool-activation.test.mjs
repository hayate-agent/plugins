import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import plugin from '../index.mjs';
import { LocalVault } from '../../credentials/vault.mjs';

async function activate(t, config) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'hub-tool-'));
  const vault = new LocalVault(home);
  const stops = [], tools = [], services = new Map();
  t.after(async () => {
    for (const stop of stops.reverse()) await stop();
    await vault.stop();
    await rm(home, { recursive: true, force: true });
  });
  await vault.open();
  if (config !== undefined) await writeFile(path.join(home, 'agent-hub.json'), JSON.stringify(config));
  services.set('credentials', { version: 1, implementation: vault });
  await plugin.activate({
    home, agent: 'Test', foregroundWork: work => work(),
    services: { get: name => services.get(name) }, onStop: fn => stops.push(fn),
    registerService: (name, version, implementation) => services.set(name, { version, implementation }),
    registerCommand() {}, registerTool: tool => tools.push(tool),
  });
  return { tools, services };
}

test('activation without modelToolPrincipals keeps the tool disabled', async t => {
  const { tools, services } = await activate(t);
  assert.equal(tools.length, 0);
  assert.equal(services.get('agent-hub').version, 1);
});

test('configured activation registers a tool bound to the exact host session', async t => {
  const { tools } = await activate(t, { modelToolPrincipals: { 'workspace:test': 'alice' } });
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'plugin_agent_hub');
  assert.deepEqual(JSON.parse(await tools[0].execute({ action: 'list' }, { sessionKey: 'workspace:test' })), { agents: [] });
  await assert.rejects(tools[0].execute({ action: 'list' }, { sessionKey: 'workspace:test:child' }), /not enabled/);
});

test('invalid bindings fail activation rather than granting fallback access', async t => {
  await assert.rejects(activate(t, { modelToolPrincipals: { 'workspace:test': '' } }), /must map exact session keys/);
});
