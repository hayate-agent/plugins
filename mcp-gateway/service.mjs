import { createServer as createHttp } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { OidcProvider, validIssuer } from '../shared/oidc.mjs';
import { BundledOAuth, bundledConfig } from './oauth.mjs';
import { EXTERNAL_AGENT_PROMPT, EXTERNAL_AGENT_PROMPT_INFO } from './agent-prompt.mjs';

/** MCP gateway: external MCP clients (Codex, Claude, Hermes, ...) submit orders to this agent and poll
 * status and results. The agent never calls them. Every client is authenticated by an OAuth 2 access
 * token of the bundled or configured provider, has its own identity and conversation,
 * and sees only its own orders. Clients are never the operator: the channel is
 * literal-input, so no slash command, budget phrase or operator authority is reachable through it. */
export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const TERMINAL = new Set(['done', 'failed', 'cancelled']);
const MAX_TEXT = 20000, MAX_RESULT = 200000, MAX_EXTERNAL_RESULT = 12000, MAX_BODY = 1_000_000, KEEP_TERMINAL = 200, OVERVIEW_RESULT = 2000;
const EXTERNAL_REPLY = 'Give the requester the concrete outcome: what changed or was found, what was verified, and what remains unresolved. Do not copy credentials, secrets, private internals, raw logs or tool output into the reply.';

// Only applied to an actual reply from Core, never to a transcript. Best-effort
// scrubbing of recognizable values is not classification of arbitrary private data.
function externalText(text) {
  return text.replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/gi, '[redacted private key]')
    .replace(/^.*\b(?:[\w-]*(?:password|passwd|passphrase|credential|secret|token|api[_ -]?key|private[_ -]?key)[\w-]*)["'`*]*\s*[:=][^\n]*$/gim, '[redacted credential detail]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+\/-]{8,}={0,2}/gi, '[redacted authorization]')
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-|sk-(?:proj-|ant-)?)[A-Za-z0-9_-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16}|hvs\.[A-Za-z0-9_-]{12,})\b/g, '[redacted token]')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s/<>]+@[^\s<>]+/gi, '[redacted authenticated URL]')
    .replace(/\b(?:openbao|vault):[^\s<>`]+|(?:\bfile:\/\/|\b[A-Z]:\\|(?<![\w:/])\/(?:Users|home|root|tmp|private|run\/secrets|etc|var)\/)[^\s<>`"']*/gi, '[redacted internal path]')
    .trim();
}
function boundedExternalText(text) {
  const safe = externalText(text);
  return safe.length <= MAX_EXTERNAL_RESULT ? safe : `${safe.slice(0, MAX_EXTERNAL_RESULT - 32).trimEnd()}\n\n[Result shortened]`;
}
const fail = (status, message, extra) => Object.assign(Error(message), { status, ...extra });
const list = value => Array.isArray(value) ? value.filter(item => typeof item === 'string' && item) : [];
/** Operator configuration list: absent = empty; anything malformed fails closed (never silently dropped). */
const strictList = (value, what, pattern = /^[\x21-\x7e]{1,200}$/) => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 100 || value.some(item => typeof item !== 'string' || !pattern.test(item))) throw Error(`MCP gateway ${what} must be a list of non-empty strings`);
  return [...value];
};
const loopback = host => ['127.0.0.1', '::1', '[::1]', 'localhost'].includes(host);
const oauthClientId = claims => [claims.azp, claims.client_id, claims.cid].find(value => typeof value === 'string' && value.length);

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
  if (!oauth || typeof oauth !== 'object' || Array.isArray(oauth)) throw Error('MCP gateway requires OAuth configuration');
  const bundled = oauth.bundled === undefined ? undefined : bundledConfig(oauth.bundled, url);
  if (bundled ? oauth.issuer !== undefined : typeof oauth.issuer !== 'string' || !validIssuer(oauth.issuer)) throw Error('MCP gateway requires either bundled OAuth or one external OAuth issuer (https)');
  const issuer = bundled?.issuer ?? oauth.issuer.replace(/\/$/, '');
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
    return { id: client.id, title: typeof client.title === 'string' ? client.title.slice(0, 100) : client.id, match };
  });
  const allowedOrigins = strictList(config.allowedOrigins, 'allowedOrigins');
  for (const value of allowedOrigins) { let parsed; try { parsed = new URL(value); } catch { parsed = undefined; } if (!parsed || parsed.origin !== value) throw Error('MCP gateway allowedOrigins must be exact origins'); }
  // RFC 6749 scope-token syntax; a malformed entry must never weaken the required scopes.
  const scopes = strictList(oauth.scopes === undefined && bundled ? ['hayate:orders'] : oauth.scopes, 'oauth.scopes', /^[\x21\x23-\x5b\x5d-\x7e]{1,100}$/);
  return { host, port, tls, resource: url.href, issuer, audience, scopes, clients: normalized, allowedOrigins, bundled };
}

/** First configured client whose rule matches the token; subject, OAuth client id, verified e-mail or group. */
export function clientFor(claims, clients) {
  const groups = [...list(claims.groups), ...list(claims.realm_access?.roles)];
  const clientId = oauthClientId(claims);
  const email = claims.email_verified === true && typeof claims.email === 'string' ? claims.email.toLowerCase() : undefined;
  return clients.find(({ match }) => match.subjects.includes(claims.sub) || clientId && match.clientIds.includes(clientId) ||
    email && match.emails.some(value => value.toLowerCase() === email) || match.groups.some(group => groups.includes(group)));
}

// A rule admits a principal; it does not define order ownership. In particular two agents
// matching the same group or client registration must not share conversations or orders.
function authenticatedClient(claims, config) {
  const client = clientFor(claims, config.clients);
  if (!client || typeof claims.sub !== 'string' || !claims.sub.trim()) return undefined;
  const owner = createHash('sha256').update(JSON.stringify([config.issuer, claims.sub, oauthClientId(claims) ?? null])).digest('hex');
  return { ...client, owner, session: `oauth-${owner}`, subject: claims.sub, oauthClientId: oauthClientId(claims) };
}

const TOOLS = [
  { name: 'hayate_submit', description: 'Submit an order to the Hayate agent. Returns at once with the order id; the agent works on it asynchronously. Poll hayate_get for status and result.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string', minLength: 1, maxLength: MAX_TEXT, description: 'What the agent should do, with all needed context.' }, title: { type: 'string', maxLength: 200 },
      idempotencyKey: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[\\x21-\\x7e]{1,128}$', description: 'Optional retry key: the same key and content returns the existing order instead of submitting again.' } } } },
  { name: 'hayate_get', description: 'Status of one of your orders: queued, running, done, failed or cancelled. The ordinary final answer is returned automatically as result when available.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string' } } } },
  { name: 'hayate_list', description: 'Your orders, newest first (status only; use hayate_get for a result).',
    inputSchema: { type: 'object', additionalProperties: false, properties: { active: { type: 'boolean', description: 'Only queued or running orders.' } } } },
  { name: 'hayate_stop', description: 'Stop one of your queued or running orders.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string' } } } },
];

export class McpGateway {
  #config; #store; #access; #identities = new Map(); #provider; #bundled; #server; #deliver; #control; #now; #closed = false; #pending = new Set();
  constructor({ config, store, access, fetch: fetcher, now = Date.now }) {
    const { bundled, ...settings } = validateConfig(config);
    this.#config = settings; this.#store = store; this.#access = access; this.#now = now;
    for (const [id, identity] of Object.entries(access?.read().identities ?? {})) {
      if (!/^[a-f0-9]{64}$/.test(id) || !identity || typeof identity.subject !== 'string' || typeof identity.client !== 'string' ||
          !(identity.tools === null || Array.isArray(identity.tools) && identity.tools.every(tool => typeof tool === 'string'))) throw Error('Invalid MCP identity store');
      this.#identities.set(id, identity);
    }
    if (bundled) this.#bundled = new BundledOAuth({ ...bundled, audience: settings.audience, scopes: settings.scopes, now });
    this.#provider = new OidcProvider({ issuer: settings.issuer, fetch: this.#bundled?.discoveryFetch ?? fetcher, now, oauth: true });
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
    if (meta.maintenance || typeof text !== 'string') return Promise.resolve();
    if (meta.presentation === 'progress') return this.#change(id, order => {
      if (!TERMINAL.has(order.status)) order.progress = text.slice(0, 2000);
    });
    return this.#change(id, order => {
      // A Core-marked final reply was durably committed by the host. Store the
      // result and visible completion together, including an explicit empty reply.
      if (meta.finalReply === true && !meta.notice && !meta.approvalId && !meta.statusKey && !meta.outcome) {
        const terminal = TERMINAL.has(order.status);
        // Interim hosts marked replies but did not announce the reliable contract.
        // Preserve their late result without changing an already terminal status.
        if (terminal && (order.status !== 'done' || order.waitsForFinalReply || order.finalReplyReceived || order.finalResult)) return;
        order.finalReplyReceived = true;
        order.finalResult = order.owner ? boundedExternalText(text) || undefined : undefined;
        if (text) order.result = text.slice(-MAX_RESULT);
        if (terminal) order.updatedAt = this.#now();
        else this.#finish(order, 'done');
        return;
      }
      if (TERMINAL.has(order.status)) return;
      order.result = ((order.result ? order.result + '\n\n' : '') + text).slice(-MAX_RESULT);
      if (meta.outcome) this.#finish(order, meta.outcome === 'cancelled' ? 'cancelled' : 'failed');
      else order.updatedAt = this.#now();
    });
  }
  #finish(order, status) {
    order.status = status;
    order.updatedAt = order.finishedAt = this.#now();
    delete order.progress;
    delete order.awaitingReply;
  }
  #status(id, status) {
    const next = { started: 'running', completed: 'done', failed: 'failed', cancelled: 'cancelled' }[status];
    if (!next) return Promise.resolve();
    return this.#change(id, order => {
      // A terminal state is final; a late "started" never reopens a stopped order.
      if (TERMINAL.has(order.status)) return;
      if (next === 'done' && order.waitsForFinalReply) {
        // Telemetry can run before the durable outbox drains; keep polling.
        order.status = 'running'; order.awaitingReply = true; order.updatedAt = this.#now();
      } else if (TERMINAL.has(next)) this.#finish(order, next);
      else if (!order.awaitingReply) { order.status = next; order.updatedAt = this.#now(); }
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
    return this.#serializeClient(client.session, () => this.#submit(client, input));
  }
  async #submit(client, { text, title, idempotencyKey } = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) throw fail(400, `text must be 1..${MAX_TEXT} characters`);
    if (title !== undefined && (typeof title !== 'string' || title.length > 200)) throw fail(400, 'title too long');
    if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(idempotencyKey))) throw fail(400, 'idempotencyKey must be 1..128 printable ASCII characters');
    if (!this.#deliver) throw fail(503, 'Agent not ready');
    const id = randomUUID(), now = this.#now();
    // Normalised content (trimmed text and title); only its hash is kept, on the order record itself.
    const idemHash = idempotencyKey === undefined ? undefined : createHash('sha256').update(JSON.stringify([text.trim(), title?.trim() ?? null])).digest('hex');
    const { order, reused } = await this.#store.change(data => {
      // Drop the legacy quota ledger from existing stores on their next submission.
      delete data.submissions;
      const prior = idempotencyKey === undefined ? undefined : data.orders.find(item => item.owner === client.owner && item.idemKey === idempotencyKey);
      if (prior) {
        if (prior.idemHash !== idemHash) throw fail(409, 'idempotencyKey was already used with different content');
        return { order: prior, reused: true };
      }
      const record = { id, client: client.id, owner: client.owner, session: client.session,
        title: (title ?? text.split('\n')[0]).slice(0, 200), status: 'queued', createdAt: now, updatedAt: now,
        ...(this.#control.finalReplies === 1 ? { waitsForFinalReply: true } : {}), ...(idemHash ? { idemKey: idempotencyKey, idemHash } : {}) };
      data.orders.push(record);
      // Bounded history: drop the oldest finished orders of this authenticated principal.
      const finished = data.orders.filter(item => item.owner === client.owner && TERMINAL.has(item.status));
      const drop = new Set(finished.slice(0, Math.max(0, finished.length - KEEP_TERMINAL)).map(item => item.id));
      data.orders = data.orders.filter(item => !drop.has(item.id));
      return { order: record, reused: false };
    });
    if (reused) return this.view(this.#order(order.id));
    try {
      // Literal channel: the host never parses this as a command and never treats the client as the operator.
      await this.#deliver({ session: client.session, target: id, id, sender: `mcp:${client.session}`,
        text, turn: { instructions: EXTERNAL_REPLY } });
    } catch (error) {
      await this.#change(id, item => { item.status = 'failed'; item.result = 'Delivery failed with an unknown outcome (the agent may or may not have accepted the order): ' + String(error?.message ?? error).slice(0, 500); item.finishedAt = this.#now(); });
      // idemKey/idemHash stay: a rejected delivery does not prove it had no effect, so a repeat returns this record and never delivers again.
      throw fail(503, 'Delivery failed with an unknown outcome; the order may have been accepted. Repeating the same idempotencyKey returns this record without a new delivery');
    }
    return this.view(order);
  }
  #own(client, id) {
    const order = typeof id === 'string' ? this.#order(id) : undefined;
    // Foreign and unknown ids look the same.
    if (!order || !order.owner || order.owner !== client.owner) throw fail(404, 'No such order');
    return order;
  }
  get(client, id) {
    const order = this.#own(client, id);
    const result = this.#externalResult(order);
    // Keep 'released' for clients already using it; it now means available, not manually approved.
    return { ...this.view(order), resultStatus: result ? 'released' : TERMINAL.has(order.status) ? 'unavailable' : 'pending',
      ...(result ? { result } : {}) };
  }
  #externalResult(order) {
    if (!TERMINAL.has(order.status)) return undefined;
    return order.finalResult ?? (order.externalResult ? boundedExternalText(order.externalResult) : undefined);
  }
  list(client, { active } = {}) {
    return this.#store.read().orders.filter(order => order.owner && order.owner === client.owner && (!active || !TERMINAL.has(order.status)))
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, 100).map(order => this.view(order));
  }
  async stop(client, id) {
    return this.#serializeClient(client.session, () => this.#cancel(this.#own(client, id)));
  }
  async #cancel(order) {
    if (TERMINAL.has(order.status) || order.awaitingReply) return this.view(order);
    const result = this.#control ? await this.#control.cancel(order.session ?? order.client, order.id) : false;
    if (result === 'queued' || result === false) {
      // Do not discard an already-committed result still in the outbox.
      await this.#change(order.id, item => { if (!TERMINAL.has(item.status) && !item.awaitingReply) this.#finish(item, 'cancelled'); });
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

  // No rule inherits the instance's existing tool set. A configured allowlist
  // only narrows it; [] explicitly permits none. This is not a shell sandbox.
  allowsTool(key, tool) {
    const id = /^plugin:mcp:oauth-([a-f0-9]{64})$/.exec(key)?.[1];
    const tools = id ? this.#identities.get(id)?.tools : undefined;
    return tools == null || tools.includes(tool);
  }
  operatorIdentities() {
    const safeLabel = value => String(value ?? '').replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 100);
    return { identities: [...this.#identities].map(([id, identity]) => ({ id, client: safeLabel(identity.client), subject: safeLabel(identity.subject), oauthClientId: safeLabel(identity.oauthClientId), tools: identity.tools })) };
  }
  async operatorSetTools(id, tools) {
    if (!this.#access || typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) ||
        !(tools === null || Array.isArray(tools) && tools.length <= 256 && tools.every(tool => typeof tool === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(tool)))) throw fail(400, 'Invalid tool settings');
    const result = await this.#access.change(data => {
      const identity = data.identities[id];
      if (!identity) throw fail(404, 'Unknown MCP identity');
      identity.tools = tools === null ? null : [...new Set(tools)].sort();
      return identity;
    });
    this.#identities.set(id, result);
    return { id, tools: result.tools };
  }
  async #remember(client) {
    if (!this.#access || this.#identities.has(client.owner)) return;
    const identity = await this.#access.change(data => data.identities[client.owner] ??= {
      subject: client.subject, oauthClientId: client.oauthClientId ?? null, client: client.id, tools: null,
    });
    // Never replace a rule an operator just committed while this caller waited.
    if (!this.#identities.has(client.owner)) this.#identities.set(client.owner, identity);
  }

  // ---- operator side (WebUI / command): sees and controls every client's orders ----
  operatorList() { return this.#store.read().orders.sort((a, b) => b.createdAt - a.createdAt).slice(0, 200).map(order => ({ client: order.client, ...this.view(order) })); }
  // Read-only bounded projection for the workspace overview: live records, newest first, minimal fields, result tail-capped.
  operatorOverview() {
    return [...this.#store.read().orders].sort((a, b) => b.createdAt - a.createdAt).slice(0, 200).map(order => {
      const { client, id, title, status, createdAt, updatedAt, finishedAt, progress, result, stopping } = { client: order.client, ...this.view(order, true) };
      return { client, id, title, status, createdAt, updatedAt, ...(finishedAt ? { finishedAt } : {}), ...(stopping ? { stopping } : {}),
        ...(progress ? { progress } : {}), ...(typeof result === 'string' ? { result: result.slice(-OVERVIEW_RESULT) } : {}) };
    });
  }
  operatorGet(id) {
    const order = this.#order(id); if (!order) throw fail(404, 'No such order');
    // Bound the dashboard projection even if a result contains multi-byte text.
    const view = this.view({ ...order, ...(order.result !== undefined ? { result: order.result.slice(-24000) } : {}) }, true);
    const result = this.#externalResult(order);
    return { client: order.client, ...view, ...(order.result?.length > 24000 ? { resultTruncated: true } : {}),
      ...(result ? { releasedResult: result } : {}) };
  }
  async operatorStop(id) {
    const order = this.#order(id); if (!order) throw fail(404, 'No such order');
    return this.#serializeClient(order.session ?? order.client, () => this.#cancel(this.#order(id)));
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
    if (typeof header !== 'string' || !/^Bearer [A-Za-z0-9._~+/-]+=*$/i.test(header)) throw fail(401, 'Authentication required', { challenge });
    let claims;
    try { claims = await this.#provider.verify(header.slice(7), { audience: this.#config.audience, ...(this.#bundled ? { clockSkewSeconds: 0 } : {}) }); }
    catch { throw fail(401, 'Invalid token', { challenge: challenge + ', error="invalid_token"' }); }
    if (this.#config.scopes.length) {
      const granted = new Set(typeof claims.scope === 'string' ? claims.scope.split(' ') : list(claims.scp));
      if (!this.#config.scopes.every(scope => granted.has(scope))) throw fail(403, 'Insufficient scope', { challenge: challenge + `, error="insufficient_scope", scope="${this.#config.scopes.join(' ')}"` });
    }
    const client = authenticatedClient(claims, this.#config);
    if (!client) throw fail(403, 'This identity is not an enabled MCP client');
    await this.#remember(client);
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
    if (await this.#bundled?.handle(req, url, json)) return;
    if (req.method === 'GET' && url.pathname === new URL(this.#metadataUrl()).pathname) return json(200, this.metadata());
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
        return { result: { protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0], capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
          serverInfo: { name: 'hayate-mcp-gateway', version: '1' }, instructions: EXTERNAL_AGENT_PROMPT } };
      }
      case 'ping': return { result: {} };
      case 'prompts/list': return { result: { prompts: [EXTERNAL_AGENT_PROMPT_INFO] } };
      case 'prompts/get':
        if (params?.name !== EXTERNAL_AGENT_PROMPT_INFO.name) return { error: { code: -32602, message: 'Unknown prompt' } };
        return { result: { description: EXTERNAL_AGENT_PROMPT_INFO.description, messages: [{ role: 'user', content: { type: 'text', text: EXTERNAL_AGENT_PROMPT } }] } };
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
