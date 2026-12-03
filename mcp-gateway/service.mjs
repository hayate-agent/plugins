import { createServer as createHttp } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { OidcProvider, validIssuer } from '../shared/oidc.mjs';

/** MCP gateway: external MCP clients (Codex, Claude, Hermes, ...) submit orders to this agent and poll
 * status and results. The agent never calls them. Every client is authenticated by an OAuth 2 access
 * token of the configured provider (Keycloak or any OpenID Connect issuer), has its own identity, budget
 * and conversation, and sees only its own orders. Clients are never the operator: the channel is
 * literal-input, so no slash command, budget phrase or operator authority is reachable through it. */
export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const TERMINAL = new Set(['done', 'failed', 'cancelled']);
const MAX_TEXT = 20000, MAX_RESULT = 200000, MAX_BODY = 1_000_000, KEEP_TERMINAL = 200;
const fail = (status, message, extra) => Object.assign(Error(message), { status, ...extra });
const list = value => Array.isArray(value) ? value.filter(item => typeof item === 'string' && item) : [];
/** Operator configuration list: absent = empty; anything malformed fails closed (never silently dropped). */
const strictList = (value, what, pattern = /^[\x21-\x7e]{1,200}$/) => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 100 || value.some(item => typeof item !== 'string' || !pattern.test(item))) throw Error(`MCP gateway ${what} must be a list of non-empty strings`);
  return [...value];
};
const loopback = host => ['127.0.0.1', '::1', 'localhost'].includes(host);

export function validateConfig(config) {
  if (!config || typeof config !== 'object') throw Error('Invalid MCP gateway configuration');
  const { listen = {}, resource, oauth, clients } = config;
  const host = listen.host ?? '127.0.0.1', port = listen.port ?? 3213;
  if (typeof host !== 'string' || !Number.isSafeInteger(port) || port < 0 || port > 65535) throw Error('MCP gateway listen address invalid');
  const tls = listen.keyFile || listen.certFile ? { keyFile: listen.keyFile, certFile: listen.certFile } : undefined;
  if (tls && (typeof tls.keyFile !== 'string' || typeof tls.certFile !== 'string')) throw Error('MCP gateway TLS needs keyFile and certFile');
  // Off loopback the listener serves TLS itself; a reverse proxy in front then terminates or re-encrypts.
  if (!loopback(host) && !tls) throw Error('MCP gateway listening beyond loopback requires TLS (keyFile, certFile)');
  let url; try { url = new URL(resource); } catch { throw Error('MCP gateway resource must be the public URL of the MCP endpoint'); }
  if (url.username || url.password || url.search || url.hash || !(url.protocol === 'https:' || url.protocol === 'http:' && loopback(url.hostname))) throw Error('MCP gateway resource must be https (http only on loopback)');
  if (!oauth || !validIssuer(oauth.issuer)) throw Error('MCP gateway requires an OAuth issuer (https)');
  const audience = oauth.audience ?? url.href;
  if (typeof audience !== 'string' || !audience) throw Error('MCP gateway audience invalid');
  if (!Array.isArray(clients) || !clients.length || clients.length > 100) throw Error('MCP gateway requires at least one client');
  const ids = new Set();
  const normalized = clients.map(client => {
    if (!client || typeof client.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(client.id) || ids.has(client.id)) throw Error('MCP client id must be unique [a-z0-9._-]');
    ids.add(client.id);
    if (!client.match || typeof client.match !== 'object' || Array.isArray(client.match) || Object.keys(client.match).some(key => !['subjects', 'clientIds', 'emails', 'groups'].includes(key))) throw Error(`MCP client ${client.id} match must use subjects, clientIds, emails or groups`);
    const match = Object.fromEntries(['subjects', 'clientIds', 'emails', 'groups'].map(key => [key, strictList(client.match[key], `client ${client.id} match.${key}`, /^[^\s]{1,200}$/)]));
    if (!match.subjects.length && !match.clientIds.length && !match.emails.length && !match.groups.length) throw Error(`MCP client ${client.id} needs a match rule`);
    const maxActive = client.maxActive ?? 2, maxPerDay = client.maxPerDay ?? 50;
    if (![maxActive, maxPerDay].every(v => Number.isSafeInteger(v) && v >= 1 && v <= 1000)) throw Error(`MCP client ${client.id} budget invalid`);
    return { id: client.id, title: typeof client.title === 'string' ? client.title.slice(0, 100) : client.id, match, maxActive, maxPerDay };
  });
  const allowedOrigins = strictList(config.allowedOrigins, 'allowedOrigins');
  for (const value of allowedOrigins) { let parsed; try { parsed = new URL(value); } catch { parsed = undefined; } if (!parsed || parsed.origin !== value) throw Error('MCP gateway allowedOrigins must be exact origins'); }
  // RFC 6749 scope-token syntax; a malformed entry must never weaken the required scopes.
  const scopes = strictList(oauth.scopes, 'oauth.scopes', /^[\x21\x23-\x5b\x5d-\x7e]{1,100}$/);
  return { host, port, tls, resource: url.href, issuer: oauth.issuer, audience, scopes, clients: normalized, allowedOrigins };
}

/** First configured client whose rule matches the token; subject, OAuth client id, verified e-mail or group. */
export function clientFor(claims, clients) {
  const groups = [...list(claims.groups), ...list(claims.realm_access?.roles)];
  const clientId = typeof claims.azp === 'string' ? claims.azp : typeof claims.client_id === 'string' ? claims.client_id : undefined;
  const email = claims.email_verified === true && typeof claims.email === 'string' ? claims.email.toLowerCase() : undefined;
  return clients.find(({ match }) => match.subjects.includes(claims.sub) || clientId && match.clientIds.includes(clientId) ||
    email && match.emails.some(value => value.toLowerCase() === email) || match.groups.some(group => groups.includes(group)));
}

const TOOLS = [
  { name: 'hayate_submit', description: 'Submit an order to the Hayate agent. Returns at once with the order id; the agent works on it asynchronously. Poll hayate_get for status and result.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string', minLength: 1, maxLength: MAX_TEXT, description: 'What the agent should do, with all needed context.' }, title: { type: 'string', maxLength: 200 } } } },
  { name: 'hayate_get', description: 'Status and result of one of your orders: queued, running, done, failed or cancelled.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string' } } } },
  { name: 'hayate_list', description: 'Your orders, newest first (status only; use hayate_get for a result).',
    inputSchema: { type: 'object', additionalProperties: false, properties: { active: { type: 'boolean', description: 'Only queued or running orders.' } } } },
  { name: 'hayate_stop', description: 'Stop one of your queued or running orders.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string' } } } },
];

export class McpGateway {
  #config; #store; #provider; #server; #deliver; #control; #now; #closed = false; #pending = new Set();
  constructor({ config, store, fetch: fetcher, now = Date.now }) {
    this.#config = validateConfig(config); this.#store = store; this.#now = now;
    this.#provider = new OidcProvider({ issuer: this.#config.issuer, fetch: fetcher, now });
  }
  get config() { return this.#config; }

  // ---- channel side (host) ----
  channel() {
    return {
      name: 'mcp', literalInput: true,
      start: async (deliver, control) => {
        // Literal input (never a command, never the operator) and scoped cancel arrived together in Core
        // (#1289); a host passes `control` only if it enforces both. Never expose the listener on an older host.
        if (!control || typeof control.cancel !== 'function') throw Error('MCP gateway requires a Hayate Core with literal-input plugin channels (Core #1289 or newer)');
        this.#deliver = deliver; this.#control = control; await this.listen();
      },
      send: (to, text, meta) => this.#result(to.target, text, meta),
      turnStatus: (to, _input, status) => this.#status(to.target, status),
      stop: () => this.close(),
    };
  }
  #order(id) { return this.#store.read().orders.find(order => order.id === id); }
  #result(id, text, meta = {}) {
    if (meta.maintenance || meta.presentation === 'progress' || typeof text !== 'string') {
      if (meta.presentation === 'progress' && typeof text === 'string') return this.#change(id, order => { order.progress = text.slice(0, 2000); });
      return Promise.resolve();
    }
    return this.#change(id, order => {
      // A terminal order is final: late output neither changes its status nor its result.
      if (TERMINAL.has(order.status)) return;
      order.result = ((order.result ? order.result + '\n\n' : '') + text).slice(-MAX_RESULT);
      if (meta.outcome) { order.status = meta.outcome === 'cancelled' ? 'cancelled' : 'failed'; order.finishedAt = this.#now(); delete order.progress; }
      order.updatedAt = this.#now();
    });
  }
  #status(id, status) {
    const next = { started: 'running', completed: 'done', failed: 'failed', cancelled: 'cancelled' }[status];
    if (!next) return Promise.resolve();
    return this.#change(id, order => {
      // A terminal state is final; a late "started" never reopens a stopped order.
      if (TERMINAL.has(order.status)) return;
      order.status = next; order.updatedAt = this.#now();
      if (TERMINAL.has(next)) { order.finishedAt = this.#now(); delete order.progress; }
    });
  }
  #change(id, mutate) {
    return this.#store.change(data => {
      const order = data.orders.find(item => item.id === id);
      if (order) mutate(order);
    });
  }

  // ---- client side (MCP tools) ----
  #clientMutations = new Map();
  #serializeClient(clientId, operation) {
    const prior = this.#clientMutations.get(clientId) ?? Promise.resolve();
    const work = prior.catch(() => {}).then(operation);
    this.#clientMutations.set(clientId, work);
    this.#pending.add(work);
    return work.finally(() => {
      if (this.#clientMutations.get(clientId) === work) this.#clientMutations.delete(clientId);
      this.#pending.delete(work);
    });
  }
  submit(client, input = {}) {
    return this.#serializeClient(client.id, () => this.#submit(client, input));
  }
  async #submit(client, { text, title } = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) throw fail(400, `text must be 1..${MAX_TEXT} characters`);
    if (title !== undefined && (typeof title !== 'string' || title.length > 200)) throw fail(400, 'title too long');
    if (!this.#deliver) throw fail(503, 'Agent not ready');
    const id = randomUUID(), now = this.#now();
    const order = await this.#store.change(data => {
      const own = data.orders.filter(item => item.client === client.id);
      if (own.filter(item => !TERMINAL.has(item.status)).length >= client.maxActive) throw fail(429, `At most ${client.maxActive} active orders`);
      // Daily quota from its own submission log, independent of the bounded order history.
      data.submissions ??= {};
      const recent = (data.submissions[client.id] ?? []).filter(at => at > now - 86400000);
      if (recent.length >= client.maxPerDay) throw fail(429, `At most ${client.maxPerDay} orders per day`);
      data.submissions[client.id] = [...recent, now];
      const record = { id, client: client.id, title: (title ?? text.split('\n')[0]).slice(0, 200), status: 'queued', createdAt: now, updatedAt: now };
      data.orders.push(record);
      // Bounded history: drop the oldest finished orders of this client.
      const finished = data.orders.filter(item => item.client === client.id && TERMINAL.has(item.status));
      const drop = new Set(finished.slice(0, Math.max(0, finished.length - KEEP_TERMINAL)).map(item => item.id));
      data.orders = data.orders.filter(item => !drop.has(item.id));
      return record;
    });
    try {
      // Literal channel: the host never parses this as a command and never treats the client as the operator.
      await this.#deliver({ session: client.id, target: id, id, sender: `mcp:${client.id}`,
        text: `[Order from MCP client "${client.title}" (not the operator). Answer with the result for that client.]\n\n${text}` });
    } catch (error) {
      await this.#change(id, item => { item.status = 'failed'; item.result = 'Not accepted by the agent: ' + String(error?.message ?? error).slice(0, 500); item.finishedAt = this.#now(); });
      throw fail(503, 'Agent did not accept the order; retry later');
    }
    return this.view(order);
  }
  #own(client, id) {
    const order = typeof id === 'string' ? this.#order(id) : undefined;
    // Foreign and unknown ids look the same.
    if (!order || order.client !== client.id) throw fail(404, 'No such order');
    return order;
  }
  get(client, id) { return this.view(this.#own(client, id), true); }
  list(client, { active } = {}) {
    return this.#store.read().orders.filter(order => order.client === client.id && (!active || !TERMINAL.has(order.status)))
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, 100).map(order => this.view(order));
  }
  async stop(client, id) {
    return this.#serializeClient(client.id, () => this.#cancel(this.#own(client, id)));
  }
  async #cancel(order) {
    if (TERMINAL.has(order.status)) return order;
    const result = this.#control ? await this.#control.cancel(order.client, order.id) : false;
    if (result === 'queued' || result === false) {
      // Queued: removed before it ran. False: not in the agent any more (finished or lost) - stop it here.
      await this.#change(order.id, item => { if (!TERMINAL.has(item.status)) { item.status = 'cancelled'; item.finishedAt = this.#now(); item.updatedAt = this.#now(); } });
    } else {
      await this.#change(order.id, item => { if (!TERMINAL.has(item.status)) { item.stopRequested = true; item.updatedAt = this.#now(); } });
    }
    return this.view(this.#order(order.id));
  }
  view(order, full = false) {
    const { id, title, status, createdAt, updatedAt, finishedAt, progress, result, stopRequested } = order;
    return { id, title, status, createdAt: new Date(createdAt).toISOString(), updatedAt: new Date(updatedAt).toISOString(),
      ...(finishedAt ? { finishedAt: new Date(finishedAt).toISOString() } : {}), ...(stopRequested && !TERMINAL.has(status) ? { stopping: true } : {}),
      ...(full ? { ...(progress ? { progress } : {}), ...(result !== undefined ? { result } : {}) } : {}) };
  }

  // ---- operator side (WebUI / command): sees and controls every client's orders ----
  operatorList() { return this.#store.read().orders.sort((a, b) => b.createdAt - a.createdAt).slice(0, 200).map(order => ({ client: order.client, ...this.view(order) })); }
  async operatorStop(id) {
    const order = this.#order(id); if (!order) throw fail(404, 'No such order');
    return this.#serializeClient(order.client, () => this.#cancel(this.#order(id)));
  }

  // ---- HTTP (Streamable HTTP, JSON responses) ----
  metadata() {
    return { resource: this.#config.resource, authorization_servers: [this.#config.issuer], bearer_methods_supported: ['header'],
      ...(this.#config.scopes.length ? { scopes_supported: this.#config.scopes } : {}), resource_name: 'Hayate agent' };
  }
  #metadataUrl() { const url = new URL(this.#config.resource); return `${url.origin}/.well-known/oauth-protected-resource${url.pathname === '/' ? '' : url.pathname}`; }
  async authenticate(req) {
    const header = req.headers.authorization;
    const challenge = `Bearer resource_metadata="${this.#metadataUrl()}"`;
    if (typeof header !== 'string' || !/^Bearer [A-Za-z0-9._~+/-]+=*$/.test(header)) throw fail(401, 'Authentication required', { challenge });
    let claims;
    try { claims = await this.#provider.verify(header.slice(7), { audience: this.#config.audience }); }
    catch { throw fail(401, 'Invalid token', { challenge: challenge + ', error="invalid_token"' }); }
    if (this.#config.scopes.length) {
      const granted = new Set(typeof claims.scope === 'string' ? claims.scope.split(' ') : []);
      if (!this.#config.scopes.every(scope => granted.has(scope))) throw fail(403, 'Insufficient scope', { challenge: challenge + `, error="insufficient_scope", scope="${this.#config.scopes.join(' ')}"` });
    }
    const client = clientFor(claims, this.#config.clients);
    if (!client) throw fail(403, 'This identity is not an enabled MCP client');
    return client;
  }
  async listen() {
    if (this.#server || this.#closed) return;
    const handler = (req, res) => { const work = this.#handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); }); this.#pending.add(work); void work.finally(() => this.#pending.delete(work)); };
    const { tls, host, port } = this.#config;
    this.#server = tls ? createHttps({ key: await readFile(tls.keyFile), cert: await readFile(tls.certFile) }, handler) : createHttp(handler);
    this.#server.headersTimeout = 15000; this.#server.requestTimeout = 30000;
    await new Promise((resolve, reject) => { this.#server.once('error', reject); this.#server.listen(port, host, resolve); });
  }
  get port() { return this.#server?.address()?.port; }
  async #handle(req, res) {
    const url = new URL(req.url, 'http://local');
    const json = (status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }); res.end(JSON.stringify(body)); };
    const resourcePath = new URL(this.#config.resource).pathname;
    if (req.method === 'GET' && url.pathname.startsWith('/.well-known/oauth-protected-resource')) return json(200, this.metadata());
    if (url.pathname !== resourcePath) return json(404, { error: 'not found' });
    // DNS rebinding / browser cross-origin: a browser Origin must be explicitly allowed.
    if (req.headers.origin && !this.#config.allowedOrigins.includes(req.headers.origin)) return json(403, { error: 'origin not allowed' });
    if (req.method !== 'POST') return json(405, { error: 'POST only' }, { allow: 'POST' });
    let client;
    try { client = await this.authenticate(req); }
    catch (error) { return json(error.status, { error: error.message }, error.challenge ? { 'www-authenticate': error.challenge } : {}); }
    if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return json(415, { error: 'application/json required' });
    let body = '', size = 0;
    for await (const chunk of req) { size += chunk.length; if (size > MAX_BODY) return json(413, { error: 'too large' }); body += chunk; }
    let message; try { message = JSON.parse(body); } catch { return json(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    if (Array.isArray(message)) return json(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batches are not supported' } });
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      // A response or anything else from the client: nothing to answer.
      if (message && message.jsonrpc === '2.0' && message.method === undefined) { res.writeHead(202); res.end(); return; }
      return json(400, { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid Request' } });
    }
    if (message.id === undefined) { res.writeHead(202); res.end(); return; } // notification
    const reply = await this.#rpc(client, message.method, message.params ?? {});
    json(200, { jsonrpc: '2.0', id: message.id, ...reply });
  }
  async #rpc(client, method, params) {
    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        return { result: { protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0], capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'hayate-mcp-gateway', version: '1' },
          instructions: 'Submit work to the Hayate agent with hayate_submit, then poll hayate_get until the status is done, failed or cancelled. You only see your own orders.' } };
      }
      case 'ping': return { result: {} };
      case 'tools/list': return { result: { tools: TOOLS } };
      case 'tools/call': {
        const name = params?.name, args = params?.arguments ?? {};
        if (!args || typeof args !== 'object' || Array.isArray(args)) return { error: { code: -32602, message: 'Invalid arguments' } };
        try {
          const value = name === 'hayate_submit' ? await this.submit(client, args) : name === 'hayate_get' ? this.get(client, args.id)
            : name === 'hayate_list' ? { orders: this.list(client, args) } : name === 'hayate_stop' ? await this.stop(client, args.id) : undefined;
          if (value === undefined) return { error: { code: -32602, message: 'Unknown tool' } };
          return { result: { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false } };
        } catch (error) {
          if (!error.status) throw error;
          return { result: { content: [{ type: 'text', text: error.message }], isError: true } };
        }
      }
      default: return { error: { code: -32601, message: 'Method not found' } };
    }
  }
  async close() {
    this.#closed = true;
    const server = this.#server; this.#server = undefined;
    if (server) { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); }
    await Promise.allSettled([...this.#pending]);
  }
}
