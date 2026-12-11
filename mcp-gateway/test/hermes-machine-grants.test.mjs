import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { start } from '../../hermes-mcp-gateway/main.mjs';
import { updateMachineGrant } from '../../hermes-mcp-gateway/machine-grants.mjs';
import { loadBrowserAccounts } from '../browser-account-store.mjs';

const secret = () => randomBytes(32).toString('base64url');
const revision = () => randomBytes(16).toString('hex');

test('Hermes keeps existing machine access by default but requires a migrated grant after opt-in', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-grant-migration-'));
  const clients = ['unmigrated', 'migrated'].map(id => ({ id, secret: secret() }));
  const config = {
    nativeUrl: 'http://127.0.0.1:8642/p/test', listen: { port: 0 }, resource: 'https://hermes.example.test/mcp',
    oauth: { bundled: { clients: clients.map(({ id, secret }) => ({ id, secretSha256: createHash('sha256').update(secret).digest('hex') })) } },
    clients: clients.map(({ id }) => ({ id, match: { clientIds: [id] } })),
  };
  let gateway, nativeCalls = 0;
  const launch = settings => start({ dir, config: settings, key: secret(), nativeFetcher: async () => {
    nativeCalls++;
    throw Error('Unexpected native call');
  } });
  const issue = ({ id, secret }) => fetch(`http://127.0.0.1:${gateway.port}/hayate-oauth/token`, { method: 'POST',
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: id, client_secret: secret }) });
  const toolsFor = async response => {
    assert.equal(response.status, 200);
    const { access_token } = await response.json();
    const listed = await fetch(`http://127.0.0.1:${gateway.port}/mcp`, { method: 'POST',
      headers: { authorization: `Bearer ${access_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal(listed.status, 200);
    return (await listed.json()).result.tools.map(tool => tool.name).sort();
  };
  try {
    // Stage only one client before opting in; the staged policy must not affect legacy access.
    await writeFile(path.join(dir, 'machine-grants.json'), JSON.stringify({ version: 1,
      grants: [{ clientId: clients[1].id, revision: revision(), tools: ['hermes_list'] }] }), { mode: 0o600 });
    gateway = await launch(config);
    const legacyTools = ['hermes_get', 'hermes_list', 'hermes_stop', 'hermes_submit'];
    for (const client of clients) assert.deepEqual(await toolsFor(await issue(client)), legacyTools);
    await gateway.close();
    gateway = undefined;

    gateway = await launch({ ...config, managedMachineGrants: true });
    const denied = await issue(clients[0]);
    assert.equal(denied.status, 401);
    assert.equal((await denied.json()).error, 'invalid_client');
    assert.deepEqual(await toolsFor(await issue(clients[1])), ['hermes_list']);
    assert.equal(nativeCalls, 0);
  } finally {
    await gateway?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Hermes revokes one machine grant without interrupting browser OAuth or other machines', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-grants-'));
  const [limited, other] = ['limited', 'other'].map(clientId => ({ clientId, secret: secret() }));
  let gateway, nativeCalls = 0;
  const resource = 'https://hermes.example.test/mcp', origin = new URL(resource).origin;
  const redirect = 'http://127.0.0.1:8080/callback', browserClient = 'hayate-browser';
  const username = 'operator', password = secret();
  const digest = value => createHash('sha256').update(value).digest('hex');
  const config = {
    nativeUrl: 'http://127.0.0.1:8642/p/test', listen: { port: 0 }, resource, managedMachineGrants: true,
    oauth: { bundled: {
      clients: [limited, other].map(client => ({ id: client.clientId, secretSha256: digest(client.secret) })),
      interactive: { clients: [{ id: browserClient, redirectUris: [redirect] }], accountId: 'ops', ownerSetupKeySha256: digest(secret()) },
    } },
    clients: [...[limited, other].map(({ clientId }) => ({ id: clientId, match: { clientIds: [clientId] } })),
      { id: 'ops', match: { subjects: ['user:ops'] } }],
  };
  try {
    await updateMachineGrant(dir, 'set', limited.clientId, ['hermes_list']);
    await updateMachineGrant(dir, 'set', other.clientId, ['hermes_get', 'hermes_list']);
    const accounts = await loadBrowserAccounts(path.join(dir, 'browser-account.json'), config);
    await accounts.set(username, password);
    gateway = await start({ dir, config, key: secret(), nativeFetcher: async () => { nativeCalls++; throw Error('Unexpected native call'); } });
    const base = `http://127.0.0.1:${gateway.port}`;
    const tokenRequest = fields => fetch(base + '/hayate-oauth/token', { method: 'POST', body: new URLSearchParams(fields) });
    const issue = client => tokenRequest({ grant_type: 'client_credentials', client_id: client.clientId, client_secret: client.secret });
    const browserLogin = async () => {
      const verifier = secret();
      const authorize = base + '/hayate-oauth/authorize';
      const query = new URLSearchParams({ client_id: browserClient, redirect_uri: redirect, response_type: 'code', resource,
        code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), state: 'fixture' });
      const page = await fetch(`${authorize}?${query}`);
      assert.equal(page.status, 200);
      const cookie = page.headers.get('set-cookie').split(';')[0];
      const transaction = (await page.text()).match(/name="transaction" value="([\w-]+)"/)[1];
      const approved = await fetch(authorize, { method: 'POST', redirect: 'manual', headers: { origin, cookie },
        body: new URLSearchParams({ transaction, username, password, approve: 'yes' }) });
      assert.equal(approved.status, 303);
      const code = new URL(approved.headers.get('location')).searchParams.get('code');
      const result = await tokenRequest({ grant_type: 'authorization_code', client_id: browserClient, redirect_uri: redirect,
        code, code_verifier: verifier, resource });
      assert.equal(result.status, 200);
      return (await result.json()).access_token;
    };
    const rpc = (token, method = 'tools/list', params) => fetch(base + '/mcp', { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const listTools = async token => (await (await rpc(token)).json()).result.tools.map(tool => tool.name).sort();
    const issued = await Promise.all([issue(limited), issue(other)]);
    assert.deepEqual(issued.map(res => res.status), [200, 200]);
    const [tokenA, tokenB] = await Promise.all(issued.map(async res => (await res.json()).access_token));
    const browserToken = await browserLogin();
    const browserTools = ['hermes_get', 'hermes_list', 'hermes_stop', 'hermes_submit'];
    assert.deepEqual(await listTools(browserToken), browserTools);
    assert.deepEqual(await listTools(tokenA), ['hermes_list']);
    assert.deepEqual(await listTools(tokenB), ['hermes_get', 'hermes_list']);
    const denied = await (await rpc(tokenA, 'tools/call', { name: 'hermes_submit', arguments: { text: 'not admitted' } })).json();
    assert.equal(denied.error.code, -32602);
    const allowed = await (await rpc(tokenA, 'tools/call', { name: 'hermes_list' })).json();
    assert.ok(allowed.result);
    await updateMachineGrant(dir, 'revoke', limited.clientId);
    assert.equal((await rpc(tokenA)).status, 401);
    assert.equal((await rpc(tokenA, 'tools/call', { name: 'hermes_list' })).status, 401);
    assert.equal((await issue(limited)).status, 401);
    assert.deepEqual(await listTools(tokenB), ['hermes_get', 'hermes_list']);
    assert.deepEqual(await listTools(browserToken), browserTools);
    for (const token of [tokenB, browserToken]) {
      const response = await rpc(token, 'tools/call', { name: 'hermes_list' });
      assert.equal(response.status, 200);
      assert.ok((await response.json()).result);
    }
    await updateMachineGrant(dir, 'set', limited.clientId, ['hermes_list']);
    assert.equal((await rpc(tokenA)).status, 401, 're-grant must not reactivate old credentials');
    const replacement = await issue(limited);
    assert.equal(replacement.status, 200);
    assert.deepEqual(await listTools((await replacement.json()).access_token), ['hermes_list']);
    assert.equal(nativeCalls, 0);
  } finally {
    await gateway?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
