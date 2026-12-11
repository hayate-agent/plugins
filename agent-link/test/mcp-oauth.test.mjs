import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workspaceRequest } from '../workspace-protocol.mjs';

const serverList = { servers: [{ name: 'miles' }] };
const setup = { url: 'https://issuer.example.test/account' };

function fixture({ supported = true } = {}) {
  const calls = [];
  const workspace = { mcpOAuth: { list: async () => serverList } };
  if (supported) {
    workspace.mcpOAuth.accountSetup = async server => {
      calls.push(server);
      return setup;
    };
  }
  const request = (operation, {
    config = {}, context = { operatorLocal: true }, server = 'miles',
  } = {}) => workspaceRequest(workspace, config, 'operator', 'messages', {
    action: 'mcp-oauth', operation, server,
  }, context);
  return { calls, request };
}

test('advertises MCP account setup and forwards the selected server locally or through an enabled relay', async () => {
  const { calls, request } = fixture();
  assert.deepEqual(await request('list'), { ...serverList, accountSetup: true });
  assert.deepEqual(await request('account-setup'), setup);
  const relay = { config: { shareStandalone: true }, context: {}, server: 'samuel' };
  assert.deepEqual(await request('list', relay), { ...serverList, accountSetup: true });
  assert.deepEqual(await request('account-setup', relay), setup);
  assert.deepEqual(calls, ['miles', 'samuel']);
});

test('legacy MCP OAuth hosts list servers without advertising account setup', async () => {
  const { request } = fixture({ supported: false });
  assert.deepEqual(await request('list'), { servers: [{ name: 'miles' }] });
  await assert.rejects(request('account-setup'), { status: 403 });
});

test('MCP account setup does not reach the OAuth host for peers, disabled relays, or malformed names', async () => {
  const { calls, request } = fixture();
  for (const options of [
    { config: { shareStandalone: true }, context: { inbound: true } },
    { context: {} },
  ]) {
    await assert.rejects(request('list', options), { status: 403 });
    await assert.rejects(request('account-setup', options), { status: 403 });
  }
  await assert.rejects(request('account-setup', { server: 3 }), { status: 403 });
  assert.deepEqual(calls, []);
});
