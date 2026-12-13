import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import plugin from '../index.mjs';
import { McpGateway, validateConfig } from '../service.mjs';
import { GatewayClient } from '../client.mjs';
import { loadBrowserAccounts } from '../browser-account-store.mjs';
import { Store } from '../../shared/store.mjs';
import { fakeProvider } from '../../shared/test/oidc-provider.mjs';
import { workspaceRequest } from '../../agent-link/workspace-protocol.mjs';
import { validateAgentRead } from '../../dashboard-api/workspace-http.mjs';

const secret = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value, 'utf8').digest('hex');
const resource = 'https://mcp.example.test/orders/mcp';

const machineConfig = value => ({ listen: { port: 0 }, resource,
  oauth: { bundled: { clients: [{ id: 'my-client', secretSha256: digest(value) }] } },
  clients: [{ id: 'codex', match: { clientIds: ['my-client'] } }] });

function calls(base) {
  const rpc = (token, method = 'tools/list', params) => fetch(base + '/orders/mcp', { method: 'POST',
    headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const grant = (fields, headers = {}) => fetch(base + '/hayate-oauth/token', { method: 'POST', headers,
    body: new URLSearchParams({ grant_type: 'client_credentials', ...fields }) });
  return { rpc, grant };
}

test('enabling the actual plugin ships a working local authorization server and protected MCP endpoint', async t => {
  const value = secret();
  const home = await mkdtemp(path.join(os.tmpdir(), 'hayate-oauth-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(path.join(home, 'mcp-gateway.json'), JSON.stringify(machineConfig(value)), { mode: 0o600 });
  let channel, service, command, shutdown;
  await plugin.activate({ home, foregroundWork: f => f(), externalMcpToolGuard: 1, registerChannel: next => { channel = next; }, registerService: (_name, _version, impl) => { service = impl; },
    registerCommand: next => { command = next; }, onStop: fn => { shutdown = fn; } });
  const delivered = [];
  await channel.start(async message => { delivered.push(message); }, { mcpConversationSessions: 1, cancel: async () => 'queued' });
  t.after(shutdown);
  const base = `http://127.0.0.1:${service.port()}`;
  const { rpc, grant } = calls(base);
  const refused = await rpc();
  assert.equal(refused.status, 401);
  const metadataUrl = new URL(/resource_metadata="([^"]+)"/.exec(refused.headers.get('www-authenticate'))[1]);
  assert.equal(metadataUrl.origin, new URL(resource).origin);
  const protectedResource = await (await fetch(base + metadataUrl.pathname)).json();
  assert.deepEqual(protectedResource.authorization_servers, ['https://mcp.example.test/hayate-oauth']);
  const metadata = await (await fetch(base + '/.well-known/oauth-authorization-server/hayate-oauth')).json();
  assert.equal(metadata.issuer, protectedResource.authorization_servers[0]);
  assert.deepEqual(metadata.grant_types_supported, ['client_credentials']);
  const publicKeys = await (await fetch(base + new URL(metadata.jwks_uri).pathname)).json();
  assert.equal(publicKeys.keys[0].alg, 'ES256');
  assert.equal(Object.hasOwn(publicKeys.keys[0], 'd'), false);

  const basic = { authorization: 'Basic ' + Buffer.from(`my-client:${value}`).toString('base64') };
  const response = await grant({ resource }, basic);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { access_token: token, expires_in: expires } = await response.json();
  assert.equal(expires, 300);
  const submitted = await (await rpc(token, 'tools/call', { name: 'hayate_submit', arguments: { text: 'delegated order' } })).json();
  assert.equal(submitted.result.structuredContent.status, 'queued');
  assert.match(delivered[0].session, /^oauth-[a-f0-9]{64}:chat-[0-9a-f-]{36}$/);
  const orderId = submitted.result.structuredContent.id;
  const workspace = { externalMcpOrders: service, snapshot: () => ({ projects: [], streams: [] }) };
  const share = { shareExternalMcpOrders: true };
  const read = { action: 'external-mcp-orders' }, details = { ...read, id: orderId };
  const stop = { action: 'stop-external-mcp-order', id: orderId };
  const release = { action: 'release-external-mcp-result', id: orderId, summary: 'Cancelled without changing anything.' };
  const ask = (cap, input, options, config = share, owner = 'operator') => workspaceRequest(workspace, config, owner, cap, input, options);
  assert.doesNotThrow(() => validateAgentRead('streams', details));
  assert.throws(() => validateAgentRead('messages', stop), { status: 405 });
  assert.throws(() => validateAgentRead('messages', release), { status: 405 });
  for (const [options, config, owner] of [[{ inbound: true }, share, 'operator'], [{}, { shareStandalone: true }, 'operator'], [{ operatorLocal: true }, share, 'peer']]) {
    assert.equal((await ask('streams', { action: 'list' }, options, config, owner)).features.includes('external-mcp-orders-v1'), false);
    await assert.rejects(ask('streams', read, options, config, owner), { status: 403 });
    await assert.rejects(ask('messages', stop, options, config, owner), { status: 403 });
    await assert.rejects(ask('messages', release, options, config, owner), { status: 403 });
  }
  assert.equal((await ask('streams', { action: 'list' }, { operatorLocal: true }, {})).features.includes('external-mcp-orders-v1'), true);
  assert.equal((await ask('streams', { action: 'list' })).features.includes('external-mcp-orders-v1'), true);
  assert.equal((await ask('streams', read)).orders[0].id, orderId);
  assert.equal((await ask('streams', details)).client, 'codex');
  await channel.send({ target: orderId }, 'Private internal value');
  assert.equal((await ask('streams', details)).result, 'Private internal value');
  await assert.rejects(ask('messages', release), { status: 403 });
  assert.equal((await ask('messages', stop)).status, 'cancelled');
  await channel.send({ target: orderId }, 'Not delivered after stop', { finalReply: true });
  const stopped = await (await rpc(token, 'tools/call', { name: 'hayate_get', arguments: { id: orderId } })).json();
  assert.equal(stopped.result.structuredContent.status, 'cancelled');
  assert.equal(stopped.result.structuredContent.result, undefined);
  assert.doesNotMatch(JSON.stringify(stopped), /Private internal value|Not delivered after stop/);

  const access = { action: 'external-mcp-tools' };
  const { identities: [identity] } = await ask('streams', access, { operatorLocal: true }, {});
  assert.equal(identity.oauthClientId, 'my-client'); assert.equal(identity.tools, null);
  const policy = { action: 'set-external-mcp-tools', id: identity.id, tools: ['read'] };
  const key = `plugin:mcp:${delivered[0].session}`;
  assert.equal(service.allowsTool(key, 'bash'), true, 'unchanged instance access until operator sets a rule');
  assert.throws(() => validateAgentRead('messages', policy), { status: 405 });
  for (const [options, config, owner] of [[{ inbound: true }, share, 'operator'], [{}, {}, 'operator'], [{ operatorLocal: true }, share, 'peer']]) {
    await assert.rejects(ask('streams', access, options, config, owner), { status: 403 });
    await assert.rejects(ask('messages', policy, options, config, owner), { status: 403 });
  }
  assert.deepEqual((await ask('messages', policy)).tools, ['read']);
  assert.equal(service.allowsTool(key, 'read'), true);
  assert.equal(service.allowsTool(key, 'bash'), false);
  assert.equal(service.allowsTool('console:local', 'bash'), true);
  assert.equal(await command.run(`tools ${identity.id} none`, { operatorAuthorized: false }), 'Operator only.');
  await command.run(`tools ${identity.id} none`, { operatorAuthorized: true });
  assert.equal(service.allowsTool(key, 'read'), false);
  await command.run('tools', { operatorAuthorized: true, ui: { select: async () => identity.id, prompt: async () => 'inherit' } });
  assert.equal(service.allowsTool(key, 'bash'), true);
  assert.equal((await ask('streams', access)).identities[0].tools, null);

  const credentials = { client_id: 'my-client', client_secret: value };
  assert.equal((await grant(credentials)).status, 200, 'client_secret_post is also supported');
  assert.equal((await grant({ ...credentials, client_id: 'unknown' })).status, 401);
  assert.equal((await grant({ ...credentials, client_secret: secret() })).status, 401);
  assert.equal((await grant(credentials, basic)).status, 400, 'no mixed client authentication methods');
  assert.deepEqual(await (await grant({ resource: 'https://other.example/mcp' }, basic)).json(), { error: 'invalid_target' });
  assert.deepEqual(await (await grant({ scope: 'admin' }, basic)).json(), { error: 'invalid_scope' });
  assert.deepEqual(await (await grant({ grant_type: 'password' }, basic)).json(), { error: 'unsupported_grant_type' });
  assert.equal((await fetch(base + '/hayate-oauth/token', { method: 'POST', body: 'x'.repeat(8193),
    headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status, 413);
  assert.equal((await rpc(token.slice(0, token.lastIndexOf('.') + 1) + 'AAAA')).status, 401);

  const requests = [];
  const bridge = new GatewayClient({ gateway: resource, issuer: metadata.issuer, clientId: 'my-client', secret: 'openbao:kv/test#secret',
    secrets: { secret: async () => value }, fetch: (url, init) => {
      requests.push(new URL(url).pathname);
      return fetch(base + new URL(url).pathname, init);
    } });
  const reply = JSON.parse(await bridge.forward(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'prompts/get', params: { name: 'hayate_delegate_order' } })));
  assert.match(reply.result.messages[0].content.text, /hayate_submit/);
  assert.deepEqual(requests, ['/.well-known/oauth-authorization-server/hayate-oauth', '/hayate-oauth/token', '/orders/mcp']);
});

test('an older host never advertises unenforced settings or starts with saved tool restrictions', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'hayate-oauth-legacy-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(path.join(home, 'mcp-gateway.json'), JSON.stringify(machineConfig(secret())), { mode: 0o600 });
  let service, command, shutdown;
  const api = { home, foregroundWork: f => f(), registerChannel: () => {}, registerService: (_name, _version, impl) => { service = impl; },
    registerCommand: next => { command = next; }, onStop: fn => { shutdown = fn; } };
  await plugin.activate(api);
  assert.equal(service.setTools, undefined);
  const workspace = { externalMcpOrders: service, snapshot: () => ({ projects: [], streams: [] }) };
  assert.equal((await workspaceRequest(workspace, {}, 'operator', 'streams', { action: 'list' }, { operatorLocal: true })).features.includes('external-mcp-tools-v1'), false);
  await assert.rejects(workspaceRequest(workspace, {}, 'operator', 'messages', { action: 'set-external-mcp-tools', id: 'a'.repeat(64), tools: [] }, { operatorLocal: true }), { status: 403 });
  assert.match(await command.run(`tools ${'a'.repeat(64)} none`, { operatorAuthorized: true }), /does not support enforcing/);
  await shutdown();
  const access = new Store(path.join(home, 'mcp-gateway/identities.json'), { version: 1, identities: {} });
  await access.load();
  await access.change(data => { data.identities['a'.repeat(64)] = { subject: 'agent', client: 'rule', tools: [] }; });
  await access.stop();
  await assert.rejects(plugin.activate({ ...api, registerChannel: () => assert.fail('must not advertise a listener') }), /cannot enforce/);
});

test('bundled tokens expire and switching issuer removes bundled endpoints and trust', async t => {
  const value = secret(), config = machineConfig(value);
  const home = await mkdtemp(path.join(os.tmpdir(), 'hayate-oauth-switch-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new Store(path.join(home, 'orders.json'), { version: 1, orders: [] });
  let now = Date.now();
  const start = async input => {
    const channel = input.channel();
    await channel.start(async () => {}, { cancel: async () => 'queued' });
    t.after(() => channel.stop());
    return { close: () => channel.stop(), ...calls(`http://127.0.0.1:${input.port}`) };
  };
  const local = await start(new McpGateway({ config, store, now: () => now }));
  const { access_token: token } = await (await local.grant({ client_id: 'my-client', client_secret: value })).json();
  assert.equal((await local.rpc(token)).status, 200);
  now += 300000;
  assert.equal((await local.rpc(token)).status, 401);
  await local.close();

  const idp = await fakeProvider(); t.after(() => idp.stop());
  const external = await start(new McpGateway({ config: { ...config, oauth: { issuer: idp.issuer } }, store }));
  assert.equal((await external.grant({ client_id: 'my-client', client_secret: value })).status, 404);
  assert.equal((await external.rpc(token)).status, 401);
  assert.equal((await external.rpc(idp.token({ aud: resource, azp: 'my-client' }))).status, 200);
});

test('browser authorization and machine grants coexist on the same protected MCP endpoint', async t => {
  const machineSecret = secret(), ownerKey = secret(), password = secret().slice(0, 8), username = 'operator';
  const origin = new URL(resource).origin;
  const redirect = 'http://127.0.0.1:8080/callback';
  const config = machineConfig(machineSecret);
  config.clients.push({ id: 'ops', match: { subjects: ['user:ops'] } });
  config.oauth.bundled.interactive = {
    clients: [{ id: 'hayate-browser', redirectUris: [redirect] }],
    accountId: 'ops', ownerSetupKeySha256: createHash('sha256').update(ownerKey).digest('hex'),
  };
  const home = await mkdtemp(path.join(os.tmpdir(), 'hayate-oauth-browser-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  let now = Date.now();
  const file = path.join(home, 'browser-account.json');
  const browserAccounts = await loadBrowserAccounts(file, config);
  const gateway = new McpGateway({ config, browserAccounts, now: () => now, store: new Store(path.join(home, 'orders.json'), { version: 1, orders: [] }) });
  const channel = gateway.channel();
  await channel.start(async () => {}, { cancel: async () => 'queued' });
  t.after(() => channel.stop());
  const base = `http://127.0.0.1:${gateway.port}`;
  const { grant, rpc } = calls(base);
  const metadata = await (await fetch(base + '/.well-known/oauth-authorization-server/hayate-oauth')).json();
  assert.equal(metadata.authorization_endpoint, origin + '/hayate-oauth/authorize');
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  const verifier = secret();
  const authorize = base + '/hayate-oauth/authorize';
  const query = new URLSearchParams({ client_id: 'hayate-browser', redirect_uri: redirect, response_type: 'code',
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), state: 'test-state', resource });
  assert.equal((await fetch(`${authorize}?${query}`)).status, 503);
  assert.equal(metadata.hayate_account_setup_endpoint, origin + '/hayate-oauth/account');
  const setup = base + '/hayate-oauth/account';
  const page = await fetch(setup);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const setupHtml = await page.text();
  assert.match(setupHtml, /<meta name="viewport"/);
  assert.match(setupHtml, /type="password" name="password"[^>]+minlength="8"[^>]+aria-describedby="password-hint"/);
  const style = setupHtml.match(/<style>([\s\S]+?)<\/style>/)?.[1];
  assert.ok(style);
  const csp = page.headers.get('content-security-policy');
  assert.ok(csp.includes(`style-src 'sha256-${createHash('sha256').update(style).digest('base64')}'`));
  assert.ok(csp.includes("default-src 'none'"));
  assert.doesNotMatch(csp, /unsafe-inline/);
  const save = (key, requestOrigin, nextPassword = password) => fetch(setup, { method: 'POST',
    headers: requestOrigin ? { origin: requestOrigin } : {}, body: new URLSearchParams({ ownerKey: key, username, password: nextPassword }) });
  assert.equal((await save(machineSecret, origin)).status, 403);
  assert.equal((await save(ownerKey, undefined)).status, 403);
  assert.equal((await save(ownerKey, 'https://other.invalid')).status, 403);
  const tooShort = password.slice(0, 7);
  const rejected = await save(ownerKey, origin, tooShort);
  assert.equal(rejected.status, 400);
  assert.match(await rejected.text(), /at least 8 characters/);
  await assert.rejects(() => browserAccounts.set(username, tooShort), /at least 8 characters/);
  assert.deepEqual(browserAccounts.status(), { configured: false, username: null });
  assert.equal(metadata.hayate_account_setup_ticket_supported, true);
  const issue = (key, requestOrigin) => fetch(setup, { method: 'POST', headers: {
    authorization: `Bearer ${key}`, ...(requestOrigin && { origin: requestOrigin }),
  } });
  assert.equal((await issue(machineSecret)).status, 403);
  assert.equal((await issue(ownerKey, origin)).status, 403);
  assert.equal(gateway.hasAccountSetup, true);
  const localLink = new URL(gateway.issueAccountSetup());
  assert.equal(localLink.origin, origin);
  const localPage = await fetch(setup + localLink.search);
  assert.equal(localPage.status, 200);
  assert.doesNotMatch(await localPage.text(), /name="ownerKey"/);
  const issued = await issue(ownerKey);
  assert.equal(issued.status, 201);
  const link = new URL((await issued.json()).url);
  assert.equal(link.origin, origin);
  const ticket = link.searchParams.get('ticket');
  const submitTicket = (requestOrigin, nextPassword = password, value = ticket) => fetch(setup, {
    method: 'POST', headers: { origin: requestOrigin }, body: new URLSearchParams({ ticket: value, username, password: nextPassword }),
  });
  const html = await (await fetch(setup + link.search)).text();
  assert.match(html, /type="hidden" name="ticket"/);
  assert.doesNotMatch(html, /name="ownerKey"/);
  assert.equal((await submitTicket('https://other.invalid')).status, 403);
  assert.equal((await submitTicket(origin, tooShort)).status, 400);
  const parallel = await Promise.all([submitTicket(origin), submitTicket(origin)]);
  assert.deepEqual(parallel.map(r => r.status).sort(), [200, 403]);
  assert.equal((await fetch(setup + link.search)).status, 403);
  const expired = new URL((await (await issue(ownerKey)).json()).url).searchParams.get('ticket');
  now += 5 * 60_000;
  assert.equal((await submitTicket(origin, password, expired)).status, 403);
  assert.deepEqual(browserAccounts.status(), { configured: true, username });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.ok(!(await readFile(file, 'utf8')).includes(password));
  assert.deepEqual((await loadBrowserAccounts(file, config)).status(), { configured: true, username });
  const invalid = await fetch(`${authorize}?${new URLSearchParams({ ...Object.fromEntries(query), redirect_uri: redirect + '/' })}`, { redirect: 'manual' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.headers.get('location'), null);
  const prompt = await fetch(`${authorize}?${query}`);
  assert.equal(prompt.status, 200);
  assert.equal(prompt.headers.get('cache-control'), 'no-store');
  const cookie = prompt.headers.get('set-cookie');
  assert.match(cookie, /^__Host-hayate-mcp-login=[\w-]+; .*HttpOnly; SameSite=Lax; Secure$/);
  const transaction = (await prompt.text()).match(/name="transaction" value="([\w-]+)"/)[1];
  const submit = (body, headers = {}) => fetch(authorize, { method: 'POST', redirect: 'manual',
    headers: { origin, cookie: cookie.split(';')[0], ...headers },
    body: new URLSearchParams({ transaction, username, password, approve: 'yes', ...body }) });
  assert.equal((await submit({}, { origin: 'https://other.example.test' })).status, 403);
  assert.equal((await submit({}, { cookie: '' })).status, 400);
  assert.equal((await submit({ approve: '' })).status, 400);
  assert.equal((await submit({ password: 'wrong-password' })).status, 401);
  assert.equal((await submit({})).status, 429);
  now += 1_000;
  const approved = await submit({});
  assert.equal(approved.status, 303);
  const location = new URL(approved.headers.get('location'));
  assert.equal(location.origin + location.pathname, redirect);
  assert.equal(location.searchParams.get('state'), 'test-state');
  assert.equal((await submit({})).status, 400);
  const exchange = fields => grant({ grant_type: 'authorization_code', client_id: 'hayate-browser', redirect_uri: redirect,
    code: location.searchParams.get('code'), code_verifier: verifier, resource, ...fields });
  for (const fields of [{ code_verifier: secret() }, { client_id: 'my-client' }, { redirect_uri: redirect + '/' }]) {
    const rejected = await exchange(fields);
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).error, 'invalid_grant');
  }
  const exchanged = await exchange({});
  assert.equal(exchanged.status, 200);
  const browserToken = (await exchanged.json()).access_token;
  const claims = jwt => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url'));
  assert.equal(claims(browserToken).sub, 'user:ops');
  assert.equal(claims(browserToken).aud, resource);
  assert.equal((await rpc(browserToken)).status, 200);
  assert.equal((await exchange({})).status, 400);
  const machineGrant = await grant({ client_id: 'my-client', client_secret: machineSecret });
  assert.equal(machineGrant.status, 200);
  const machineToken = (await machineGrant.json()).access_token;
  assert.equal(claims(machineToken).sub, 'my-client');
  assert.equal((await rpc(machineToken)).status, 200);
  await browserAccounts.set('renamed-operator', secret());
  assert.equal((await rpc(browserToken)).status, 401);
  assert.equal((await rpc(machineToken)).status, 200);
  assert.equal((await loadBrowserAccounts(file, config)).current().subject, 'user:ops');
});

test('invalid bundled or ambiguous OAuth settings fail closed', () => {
  const base = machineConfig(secret());
  for (const oauth of [undefined, {}, { bundled: true }, { bundled: { clients: [] } },
    { bundled: { clients: [{ id: 'my-client', secretSha256: 'not-a-digest' }] } },
    { bundled: { clients: [{ id: 'a', secretSha256: digest('same') }, { id: 'b', secretSha256: digest('same') }] } },
    { ...base.oauth, issuer: 'https://other.example' }]) {
    assert.throws(() => validateConfig({ ...base, oauth }), /OAuth/);
  }
  assert.throws(() => validateConfig({ ...base, resource: 'https://mcp.example.test/hayate-oauth/token' }), /conflicts/);
});
