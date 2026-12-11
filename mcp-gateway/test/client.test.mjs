import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { McpGateway } from '../service.mjs';
import { GatewayClient, serve } from '../client.mjs';
import { Store } from '../../shared/store.mjs';
import { fakeProvider } from '../../shared/test/oidc-provider.mjs';

/** Real gateway; the provider's client-credentials endpoint is stubbed in front of the fake IdP. */
async function fixture(t) {
  const idp = await fakeProvider(); t.after(() => idp.stop());
  const home = await mkdtemp(path.join(os.tmpdir(), 'mcp-client-')); t.after(() => rm(home, { recursive: true, force: true }));
  const store = new Store(path.join(home, 'orders.json'), { version: 1, orders: [] }); await store.load();
  const gateway = new McpGateway({ config: { listen: { port: 0 }, resource: 'http://127.0.0.1/mcp', oauth: { issuer: idp.issuer, audience: 'hayate-mcp', scopes: ['hayate:orders'] },
    clients: [{ id: 'codex', match: { clientIds: ['hayate-mcp-codex'] } }] }, store });
  const channel = gateway.channel(); const delivered = [];
  await channel.start(async message => { delivered.push(message); }, { mcpConversationSessions: 1, cancel: async () => 'queued' });
  t.after(() => channel.stop());
  idp.discovery = { issuer: idp.issuer, jwks_uri: idp.issuer + '/certs', token_endpoint: idp.issuer + '/custom-token', token_endpoint_auth_methods_supported: ['client_secret_post'] };
  const state = { secret: 'first', grants: [], expiresIn: 300 };
  const secrets = { reads: 0, async secret(ref) { assert.equal(ref, 'openbao:kv/hayate/oidc/hayate-mcp-codex#client-secret'); this.reads++; return state.secret; } };
  const fetcher = async (url, init) => {
    if (String(url) === idp.discovery.token_endpoint) {
      const form = new URLSearchParams(init.body.toString()); state.grants.push(Object.fromEntries(form));
      if (form.get('grant_type') !== 'client_credentials' || form.get('client_secret') !== state.validSecret) return new Response('{"error":"unauthorized_client"}', { status: 401 });
      return Response.json({ access_token: idp.token({ aud: 'hayate-mcp', azp: 'hayate-mcp-codex', scope: 'hayate:orders', ...state.claims }), expires_in: state.expiresIn, token_type: 'Bearer' });
    }
    return fetch(url, init);
  };
  state.validSecret = 'first';
  const client = new GatewayClient({ gateway: `http://127.0.0.1:${gateway.port}/mcp`, issuer: idp.issuer, clientId: 'hayate-mcp-codex', secret: 'openbao:kv/hayate/oidc/hayate-mcp-codex#client-secret', secrets, fetch: fetcher });
  return { idp, gateway, delivered, client, secrets, state };
}

test('bridge obtains a client-credentials token with the OpenBao secret and talks to the gateway as that client', async t => {
  const f = await fixture(t);
  const init = JSON.parse(await f.client.forward(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })));
  assert.equal(init.result.serverInfo.name, 'hayate-mcp-gateway');
  assert.equal(await f.client.forward(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })), undefined, 'notification has no reply');
  const tools = JSON.parse(await f.client.forward(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })));
  assert.deepEqual(tools.result.tools.map(t => t.name).sort(), ['hayate_get', 'hayate_list', 'hayate_stop', 'hayate_submit']);
  const submit = JSON.parse(await f.client.forward(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hayate_submit', arguments: { text: 'hello' } } })));
  assert.equal(submit.result.isError, false);
  assert.equal(f.state.grants.length, 1, 'access token reused while valid');
  assert.equal(f.state.grants[0].scope, 'hayate:orders');
});

test('a rotated secret is picked up when the access token is renewed; no secret is cached by the bridge', async t => {
  const f = await fixture(t); f.state.expiresIn = 1; // below the 30 s margin: every call fetches a new token
  await f.client.forward(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  f.state.secret = 'second'; f.state.validSecret = 'second';
  const reply = JSON.parse(await f.client.forward(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })));
  assert.ok(reply.result.tools.length);
  assert.equal(f.state.grants.at(-1).client_secret, 'second');
  assert.equal(f.secrets.reads, 2, 'secret read from OpenBao per token request');
});

test('fails closed: refused grant or unavailable OpenBao produce a JSON-RPC error, never an unauthenticated call', async t => {
  const f = await fixture(t);
  f.state.validSecret = 'other';
  const out = new PassThrough(), input = new PassThrough(); let text = ''; out.on('data', c => { text += c; });
  const done = serve({ client: f.client, input, output: out });
  input.end(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }) + '\n');
  await done;
  const reply = JSON.parse(text.trim());
  assert.equal(reply.id, 7); assert.match(reply.error.message, /Token request failed \(401\)/);
  assert.doesNotMatch(text, /first|other/, 'no secret in the error');
  f.secrets.secret = async () => { throw Error('OpenBao secret not found'); };
  await assert.rejects(f.client.forward(JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/list' })), /OpenBao/);
  assert.throws(() => new GatewayClient({ gateway: 'http://example.org/mcp', issuer: f.idp.issuer, clientId: 'x', secret: 'openbao:kv/a#b', secrets: f.secrets }), /https/);
  assert.throws(() => new GatewayClient({ gateway: 'https://example.org/mcp', issuer: f.idp.issuer, clientId: 'x', secret: 'plain-secret', secrets: f.secrets }), /openbao: secret reference/);
});

test('gateway refusals (persistent 401, 403) become correlated JSON-RPC errors instead of silence', async t => {
  const f = await fixture(t);
  const run = async () => {
    const out = new PassThrough(), input = new PassThrough(); let text = ''; out.on('data', c => { text += c; });
    const done = serve({ client: f.client, input, output: out });
    input.end(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' }) + '\n'); await done;
    return JSON.parse(text.trim());
  };
  // Audience the gateway rejects: 401 even after the one token refresh.
  f.state.claims = { aud: 'other' };
  let reply = await run();
  assert.equal(reply.id, 11); assert.match(reply.error.message, /Gateway answered 401/);
  // Valid token of a client the gateway does not know: 403.
  f.state.claims = { azp: 'unknown-client' };
  reply = await run();
  assert.equal(reply.id, 11); assert.match(reply.error.message, /Gateway answered 403/);
});
