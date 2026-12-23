import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { networkOptions, requireSession, sessionToken, cookie, oidcCookie, oidcBinding } from './access.mjs';
import { readFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { defaults, readUI, loadModules, activateSettingsTool } from './ui.mjs';
import { WorkspaceHTTP } from './workspace-http.mjs';
import { applyMessageStatus } from '../workspace/message-status.mjs';
import { Preferences } from './preferences.mjs';
import { dashboardRuntimeVersions } from './runtime-versions.mjs';
import { WorkItemsMachine, MACHINE_PREFIX, GRANTS_PATH } from './work-items-machine.mjs';
import { createWorkspaceStorage } from './workspace-storage/factory.mjs';
import { createWorkspaceReadModel } from './workspace-read-model.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fail = (status, message) => Object.assign(new Error(message), { status });
const MAX_TEXT = 64_000;

/** App return URI (already an exact configured value without query/fragment) with OAuth-style result parameters. */
const nativeReturn = (redirectUri, params) => redirectUri + '?' + new URLSearchParams(params).toString();

/** Truncate to at most `max` UTF-16 units without leaving a lone high surrogate. */
const clip = (value, max) => { const cut = value.slice(0, max); return /[\ud800-\udbff]$/.test(cut) && value.length > max ? cut.slice(0, -1) : cut; };

/** Native GatewayModule v1. No host imports, SDK subprocess or parallel agent runtime. */
export default {
  apiVersion: 1,
  // Ingress/agent work is host-owned; stop/onStop drain all presentation resources.
  // UI modules must explicitly uphold the same contract (validated at startup).
  updateAdmission: 'foreground-owned',
  activate: activateSettingsTool,
  async create(context) {
    const port = Number(process.env.HAYATE_WEBUI_PORT ?? 3210);
    let network;
    const file = path.join(context.home, 'webui-network.json');
    try {
      // An empty file (a leftover from an old installation) means no network configuration, like a missing one.
      const text = await readFile(file, 'utf8');
      if (text.trim()) network = JSON.parse(text);
    } catch (error) {
      if (error.code === 'ENOENT') { /* loopback without TLS */ }
      else if (error instanceof SyntaxError) throw Error(`Invalid ${file}: ${error.message}`, { cause: error });
      else throw error;
    }
    return { channel: new WebUIChannel({ home: context.home, agent: context.agent, port, services: context.services, network }) };
  },
};

export class WebUIChannel {
  name = 'webui';
  // Only loopback or identity-authenticated operator sessions reach #submitChat, which always uses this
  // sender: the host treats exactly these inputs as the operator (superadmin still needs /sudo).
  operatorSender = 'webui:local';
  #server;
  #deliver;
  #origin;
  #clients = new Set();
  #live = new Map();
  #data = { version: 1, chats: [] };
  #serial = Promise.resolve();
  #requests = new Set();
  #timer;
  #closing = false;
  #ui = {};
  #modules;
  #modulePaths = '[]';
  #refreshing = false;
  #refreshWork;
  #starting;
  #stopping;
  #cleanupError;
  #sockets = new Set();
  #uiError;
  #notifyTimer;
  #workspace;
  #preferences;
  #versions;
  #machine;
  #legacyCleanup;
  #services;
  #localAgent;
  #networkConfig;
  #access;
  #readModel;
  #readModelOptions;
  constructor({ home, agent = 'Hayate', port = 3210, services, network, localAgent = true, readModel = {} }) {
    this.#services = services; this.#networkConfig = network; this.#localAgent = localAgent; this.#readModelOptions = readModel;
    // Durable command journal: at-most-once execution survives restarts.
    // Durable chat outbox: accepted chat messages are retried under their stable id.
    this.#workspace = new WorkspaceHTTP(services, { localAgent, ledgerFile: home ? path.join(home, 'webui', 'command-ledger.json') : undefined, outboxFile: home ? path.join(home, 'webui', 'chat-outbox.json') : undefined });
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('Invalid WebUI port');
    this.port = port;
    this.home = home;
    this.agent = agent;
    this.file = path.join(home, 'webui', 'conversations.json');
    this.#preferences = new Preferences(path.join(home, 'webui', 'preferences.json'));
    this.#versions = dashboardRuntimeVersions(home);
    // Per-WebUI Work Items machine grants (roster, first setup, assignment delivery only).
    this.#machine = new WorkItemsMachine({ file: path.join(home, 'webui', 'work-items-machine-grants.json'), hub: () => {
      const hub = this.#services?.get('agent-hub'); return hub?.version === 1 ? hub.implementation : undefined;
    } });
  }
  get url() { return this.#origin; }
  async reloadTLS() {
    if (this.#closing || !this.#server?.setSecureContext || !this.#networkConfig) throw Error('TLS listener unavailable');
    const access = await networkOptions(this.#networkConfig, this.#services);
    this.#server.setSecureContext(access.tls); this.#access = access;
  }
  #transaction(fn) {
    const next = this.#serial.then(async () => {
      const candidate = structuredClone(this.#data);
      const result = await fn(candidate);
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const temp = `${this.file}.${randomUUID()}.tmp`;
      await writeFile(temp, JSON.stringify(candidate), { mode: 0o600 });
      await rename(temp, this.file);
      this.#data = candidate;
      this.#broadcast();
      return result;
    });
    this.#serial = next.catch(() => {});
    return next;
  }
  #chat(id, data = this.#data) {
    const chat = data.chats.find(c => c.id === id);
    if (!chat) throw fail(404, 'Conversation not found');
    return chat;
  }
  #presentation(id) {
    const extra = this.#modules?.project({ agent: this.agent, conversationId: id, active: id ? this.#live.has(id) : this.#live.size > 0 }) ?? { panels: [], actions: [] };
    return { ...defaults, ...this.#ui, modules: undefined, error: this.#uiError,
      panels: [...(this.#ui.panels ?? []), ...extra.panels], actions: [...(this.#ui.actions ?? []), ...extra.actions] };
  }
  #snapshot() {
    return { agent: this.agent, backends: this.#workspace.capabilities(), ui: this.#presentation(), chats: this.#data.chats.map(({ messages, deliveries, ...chat }) => chat).sort((a, b) => b.updatedAt - a.updatedAt) };
  }
  #view(id) { return { ...this.#chat(id), ui: this.#presentation(id), live: this.#live.get(id) ?? null }; }
  #notify() {
    if (this.#closing) return;
    if (!this.#notifyTimer) this.#notifyTimer = setTimeout(() => {
      this.#notifyTimer = undefined;
      for (const client of this.#clients) if (client.chat) {
        this.#writeEvent(client, { type: 'live', id: client.chat, live: this.#live.get(client.chat) ?? null });
      }
    }, 60);
  }
  async #refreshUI() {
    if (this.#refreshing || this.#closing) return;
    this.#refreshing = true;
    try {
      const next = await readUI(this.home);
      this.#uiError = JSON.stringify(next.modules ?? []) !== this.#modulePaths ? 'Module changes require a WebUI restart.' : undefined;
      this.#ui = next;
    } catch { this.#uiError = 'Invalid UI settings; retaining the last valid presentation.'; }
    finally { this.#refreshing = false; }
    if (!this.#closing) for (const client of this.#clients) {
      this.#writeEvent(client, { type: 'presentation', id: client.chat, ui: this.#presentation(client.chat) });
    }
  }
  #writeEvent(client, data) {
    if (client.authorized && !client.authorized()) { client.res.end(); return; }
    if (client.res.writableLength > 1_000_000) { client.res.destroy(); return; }
    client.res.write(`data: ${JSON.stringify(data)}\n\n`);
  }
  #broadcast() {
    this.#services?.get('workspaces')?.implementation.externalChanged?.();
    for (const client of this.#clients) {
      // Bound slow-reader memory. EventSource reconnect obtains a complete snapshot.
      const data = client.chat ? this.#view(client.chat) : this.#snapshot();
      this.#writeEvent(client, data);
    }
  }
  start(deliver) {
    if (this.#cleanupError) return Promise.reject(Error('WebUI cleanup failed; process restart required', { cause: this.#cleanupError }));
    if (this.#server || this.#starting || this.#stopping) return Promise.reject(Error('WebUI already started or transitioning'));
    this.#closing = false;
    const work = this.#open(deliver);
    this.#starting = work;
    void work.then(() => { this.#starting = undefined; }, () => { this.#legacyCleanup?.(); this.#legacyCleanup = undefined; this.#starting = undefined; });
    return work;
  }
  async #open(deliver) {
    this.#access = await networkOptions(this.#networkConfig, this.#services);
    try {
      this.#data = JSON.parse(await readFile(this.file, 'utf8'));
      if (this.#data.version !== 1 || !Array.isArray(this.#data.chats) || this.#data.chats.some(c => !uuid.test(c.id) || !Array.isArray(c.messages))) throw Error('Invalid WebUI conversation store');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const workspace = this.#services?.get('workspaces');
    if (workspace?.version === 1 && typeof workspace.implementation.registerTransport === 'function') {
      const backend = workspace.implementation;
      this.#legacyCleanup = backend.registerTransport('webui', {
        view: id => ({ updatedAt: this.#chat(id).updatedAt, messages: structuredClone(this.#chat(id).messages), activity: structuredClone(this.#live.get(id) ?? null) }),
        submit: (id, message, turn) => this.#submitChat(id, message, turn),
      });
      try { for (const chat of this.#data.chats.filter(chat => chat.messages.length)) await backend.attachConversation('operator', { conversationId: chat.id, title: chat.title }); }
      catch (error) { this.#legacyCleanup(); this.#legacyCleanup = undefined; throw error; }
    }
    await this.#preferences.load();
    await this.#machine.open();
    this.#ui = await readUI(this.home);
    this.#modulePaths = JSON.stringify(this.#ui.modules ?? []);
    try { this.#modules = await loadModules(this.home, this.#ui); }
    catch (error) { if (error.cleanupFailed) this.#cleanupError = error; throw error; }
    this.#deliver = deliver;
    const desktop = process.env.HAYATE_DESKTOP_PRIVATE === '1';
    if (desktop && (!process.connected || this.#access.host !== '127.0.0.1' || this.port !== 0 || this.#networkConfig)) throw Error('Desktop requires private loopback and IPC');
    const key = desktop ? randomUUID() : null;
    const handle = (req, res) => {
      if (key && req.headers['x-hayate-desktop'] !== key) { res.writeHead(403); res.end(); return; }
      const work = this.#handle(req, res).catch(error => {
        if (res.headersSent) { res.destroy(); return; }
        this.#json(res, error.status ?? 500, { error: error.status ? error.message : 'The WebUI could not complete this operation.' });
      });
      this.#requests.add(work);
      void work.then(() => this.#requests.delete(work), () => this.#requests.delete(work));
    };
    const server = this.#access.tls ? createSecureServer(this.#access.tls, handle) : createServer(handle);
    server.on('connection', socket => {
      this.#sockets.add(socket);
      socket.once('close', () => this.#sockets.delete(socket));
    });
    const liveRelay = this.#services?.get('agent-link-relay');
    const WebSocketServer = liveRelay?.version === 1 ? (await import('../agent-link/vendor/websocket.mjs')).WebSocketServer : null;
    // Command frames carry at most one media chunk (≤64000 base64 characters).
    const browserWS = WebSocketServer ? new WebSocketServer({ noServer: true, maxPayload: 96 * 1024, perMessageDeflate: false, handleProtocols: protocols => protocols.has('hayate.workspace.v1') ? 'hayate.workspace.v1' : false }) : null;
    server.once('close', () => { if (browserWS) { for (const client of browserWS.clients) client.terminate(); browserWS.close(); } });
    server.on('upgrade', (req, socket, head) => {
      if (key && req.headers['x-hayate-desktop'] !== key) return socket.destroy();
      if (req.url === '/api/workspace/live') {
        try {
          if (!browserWS || this.#closing || req.headers.host !== new URL(this.#origin).host || req.headers.origin !== this.#origin || req.headers['sec-websocket-protocol'] !== 'hayate.workspace.v1' || browserWS.clients.size >= 32) throw fail(403, 'WebSocket refused');
          const identity = this.#access.identity;
          const session = identity ? requireSession(identity, req, this.#origin) : { principal: 'operator' };
          const principal = session?.principal ?? 'operator';
          const relay = this.#services?.get('agent-link-relay');
          if (relay?.version !== 1 || typeof relay.implementation.subscribe !== 'function') throw fail(409, 'Live relay unavailable');
          const authorized = () => !identity || !!identity.authenticate(sessionToken(req), this.#origin);
          browserWS.handleUpgrade(req, socket, head, ws => {
            const send = event => { if (!authorized()) { ws.close(4003); return; } if (ws.bufferedAmount > 65536) { ws.close(1013); return; } if (ws.readyState === 1) ws.send(JSON.stringify(event)); };
            // Stream deltas carry the relay's target id; browsers address the
            // principal's registered hub agent. Unregistered targets are dropped.
            const hub = this.#services?.get('agent-hub');
            const agentFor = relayAgent => hub?.version === 1 ? hub.implementation.list(principal).find(agent => agent.adapter === 'hayate-wss' && agent.endpoint.endsWith('/agents/' + relayAgent))?.id : undefined;
            const deliver = event => {
              if (event?.type !== 'event') return send(event);
              if (!authorized()) { ws.close(4003); return; }
              // A browser that cannot keep up is disconnected rather than silently
              // missing deltas; its reconnect resynchronizes via `changes`.
              if (ws.bufferedAmount > 262144) { ws.close(1013); return; }
              const agentId = agentFor(event.relayAgent); if (!agentId) return;
              this.#workspace.cache.ingest(principal, agentId, event.envelope);
              send({ type: 'event', agentId, envelope: event.envelope });
            };
            const unsubscribe = relay.implementation.subscribe(principal, deliver);
            // Chat sends are REST only (POST /api/workspace/chat-outbox); this socket only
            // reports their durable status. Roster changes arrive as `{ type: 'roster' }`.
            const unwatchOutbox = this.#workspace.watchOutbox(principal, message => send({ type: 'chat-status', message }));
            const timer = setInterval(() => { if (!authorized()) ws.close(4003); else if (ws.readyState === 1) ws.ping(); }, 10000);
            // Commands (send, stop, media chunks): same opId ledger as the POST
            // fallback. Each is acknowledged on this socket; at most 8 in flight.
            let inFlight = 0;
            ws.on('message', (bytes, binary) => {
              let frame; try { frame = binary ? undefined : JSON.parse(bytes.toString('utf8')); } catch { /* invalid */ }
              if (frame?.type !== 'command' || typeof frame.opId !== 'string') { ws.close(1008, 'Invalid frame'); return; }
              if (!authorized()) { ws.close(4003); return; }
              const ack = outcome => { if (ws.readyState === 1 && authorized()) ws.send(JSON.stringify({ type: 'ack', opId: frame.opId, ...outcome })); };
              if (this.#closing) { ack({ ok: false, status: 503, error: 'WebUI stopping', executed: false }); return; }
              if (inFlight >= 8) { ack({ ok: false, status: 429, error: 'Too many commands in flight', executed: false }); return; }
              inFlight++;
              // Accepted host work is owned by this process and drained by stop().
              const work = this.#workspace.command(principal, frame).then(ack, () => ack({ ok: false, status: 502, error: 'Agent operation failed or outcome unknown' })).finally(() => { inFlight--; });
              this.#requests.add(work); void work.finally(() => this.#requests.delete(work));
            });
            ws.on('error', () => {});
            ws.once('close', () => { clearInterval(timer); unsubscribe(); unwatchOutbox(); });
            send({ type: 'changed', revision: relay.implementation.revision(principal) });
          });
        } catch { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); }
        return;
      }
      if (req.url === '/api/browser/v1/socket') {
        const browser = this.#services?.get('browser-bridge');
        if (this.#closing || browser?.version !== 1 || !this.#browserTransportAllowed(req)) { socket.destroy(); return; }
        browser.implementation.handleUpgrade(req, socket, head); return;
      }
      const relay = this.#services?.get('agent-link-relay');
      if (this.#closing || relay?.version !== 1 || !req.socket.encrypted || req.url !== '/api/agent-link/v1/connect') { socket.destroy(); return; }
      const task = relay.implementation.handleUpgrade(req, socket, head);
      this.#requests.add(task); void task.finally(() => this.#requests.delete(task)).catch(() => socket.destroy());
    });
    server.requestTimeout = 15_000;
    server.headersTimeout = 10_000;
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.port, this.#access.host, resolve);
      });
    } catch (error) {
      server.close();
      const modules = this.#modules; this.#modules = undefined;
      try { await modules.stop(); } catch (cleanupError) {
        this.#cleanupError = cleanupError;
        throw new AggregateError([error, cleanupError], 'WebUI startup and cleanup failed');
      }
      throw error;
    }
    this.#server = server;
    this.#origin = this.#access.origin ?? `http://127.0.0.1:${server.address().port}`;
    // A native Hayate gateway is part of the agent's loaded overlay, not a second installation.
    if (!this.#localAgent) await this.#versions.activate().catch(() => console.error('[versions] dashboard gateway metadata unavailable'));
    // Resume chat messages accepted before a restart (same ids; the agent deduplicates).
    await this.#workspace.outbox.start();
    await this.#openReadModel();
    if (key) process.send({ type: 'hayate-desktop', origin: this.#origin, key });
    this.#timer = setInterval(() => {
      this.#workspace.prune();
      if (!this.#refreshWork && !this.#closing) {
        this.#refreshWork = this.#refreshUI().catch(() => {
          this.#uiError = 'Presentation refresh failed; retaining the last valid settings.';
        }).finally(() => { this.#refreshWork = undefined; });
      }
      for (const client of this.#clients) {
        const { res } = client;
        if (client.authorized && !client.authorized()) { res.end(); continue; }
        if (res.writableLength > 1_000_000) res.destroy();
        else res.write(': heartbeat\n\n');
      }
    }, 2_000);
    this.#timer.unref();
  }
  #json(res, status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  }
  /** `session: false` only for the Work Items machine routes, which authenticate their own grant before reading. */
  async #body(req, { session = true } = {}) {
    if (req.headers['content-type'] !== 'application/json') throw fail(415, 'JSON required');
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      if (length > 300_000) throw fail(413, 'Request too large');
      chunks.push(chunk);
    }
    try {
      const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Expected object');
      if (this.#closing) throw fail(503, 'WebUI stopping');
      if (session && this.#access.identity && !['/api/auth/login', '/api/auth/logout', '/api/auth/native/token'].includes(new URL(req.url, this.#origin).pathname)) requireSession(this.#access.identity, req, this.#origin);
      return value;
    } catch (error) { if (error.status) throw error; throw fail(400, 'Invalid JSON object'); }
  }
  // Remote browsers require TLS. Plain HTTP is accepted only when the listener itself is
  // loopback-bound without TLS (local agent/browser on the same machine); no proxy trust.
  #browserTransportAllowed(req) {
    if (req.socket.encrypted) return true;
    return !this.#access.tls && ['127.0.0.1', '::1'].includes(this.#access.host);
  }
  async #handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    // Exact authority prevents DNS rebinding. No proxy or forwarded-header trust.
    if (req.headers.host !== new URL(this.#origin).host) throw fail(403, 'Invalid host');
    if (this.#closing) throw fail(503, 'WebUI stopping');
    // Paired browser extensions: device endpoints own their origin/credential checks.
    if (req.url.startsWith('/api/browser/v1/')) {
      const browser = this.#services?.get('browser-bridge');
      if (!this.#browserTransportAllowed(req) || browser?.version !== 1) throw fail(404, 'Browser bridge not enabled');
      await browser.implementation.handleRequest(req, res); return;
    }
    if (req.headers.origin && req.headers.origin !== this.#origin) throw fail(403, 'Invalid origin');
    // The OpenID Connect callback is the provider's cross-site top-level redirect; its state is
    // single-use and browser-bound, and it only ever sets the session of the browser that started it.
    const oidcCallback = req.method === 'GET' && req.url.startsWith('/api/auth/oidc/callback?');
    if (!oidcCallback && req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) throw fail(403, 'Cross-site request refused');
    // Work Items machine grant of a central WebUI backend: its own bearer credential, never a browser request.
    if (req.url === MACHINE_PREFIX || req.url.startsWith(MACHINE_PREFIX + '/')) {
      if (req.headers.origin || req.headers.cookie || req.headers['sec-fetch-site']) throw fail(403, 'Browser credentials are not accepted here');
      await this.#machine.handle(req, res, new URL(req.url, this.#origin), { body: request => this.#body(request, { session: false }), json: (response, status, data) => this.#json(response, status, data) });
      return;
    }
    if (['/api/agent-link/v1/enroll', '/api/agent-link/v1/leave'].includes(req.url)) {
      const relay = this.#services?.get('agent-link-relay');
      if (!req.socket.encrypted || relay?.version !== 1) throw fail(404, 'Agent relay not enabled');
      await relay.implementation.handleRequest(req, res); return;
    }
    // Native app grant exchange: a non-browser client sends no Origin. A browser always sends Origin on a
    // cross-origin POST (refused above), and the JSON body forces a CORS preflight this API never grants.
    const nativeExchange = req.method === 'POST' && req.url === '/api/auth/native/token' && (!req.headers.origin || req.headers.origin === this.#origin);
    if (!['GET', 'HEAD'].includes(req.method) && !nativeExchange && (req.headers.origin !== this.#origin || req.headers['x-hayate-webui'] !== '1')) throw fail(403, 'Same-origin WebUI request required');
    const url = new URL(req.url, this.#origin);
    const identity = this.#access.identity;
    if (identity) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    if (req.method === 'GET' && url.pathname === '/api/auth') {
      this.#json(res, 200, { required: !!identity, authenticated: !identity || !!identity.authenticate(sessionToken(req), this.#origin),
        methods: identity ? (typeof identity.methods === 'function' ? identity.methods() : ['password']) : [],
        ...(typeof identity?.nativeOidc === 'function' && identity.nativeOidc() ? { nativeOidc: true } : {}) }); return;
    }
    // Native app sign-in (opt-in via identity.json oidc.nativeRedirectUris), opened by the app in the system
    // browser. The provider returns to the normal backend callback; the app gets a single-use return grant.
    if (req.method === 'GET' && url.pathname === '/api/auth/native/start') {
      if (typeof identity?.nativeOidc !== 'function' || !identity.nativeOidc()) throw fail(404, 'Native sign-in is not enabled');
      const p = url.searchParams;
      const { url: target, binding } = await identity.oidcStart({ audience: this.#origin, redirectUri: this.#origin + '/api/auth/oidc/callback',
        native: { redirectUri: p.get('redirect_uri'), codeChallenge: p.get('code_challenge'), codeChallengeMethod: p.get('code_challenge_method'), state: p.get('state') } });
      res.setHeader('Set-Cookie', oidcCookie(binding, 600000));
      res.writeHead(302, { Location: target }); res.end(); return;
    }
    if (nativeExchange) {
      if (typeof identity?.nativeExchange !== 'function' || !identity.nativeOidc()) throw fail(404, 'Native sign-in is not enabled');
      const input = await this.#body(req);
      const session = await identity.nativeExchange({ audience: this.#origin, code: input.code, codeVerifier: input.code_verifier, redirectUri: input.redirect_uri });
      // The same opaque, audience-bound operator session cookie as every other sign-in; no new bearer format.
      res.setHeader('Set-Cookie', cookie(session.token, session.expiresAt - Date.now()));
      this.#json(res, 200, { authenticated: true, principal: session.principal, expiresAt: session.expiresAt }); return;
    }
    // OpenID Connect (Keycloak or any standard provider): top-level browser navigation, so GET.
    // The state is single-use and bound to this browser by a short-lived __Host- cookie.
    if (req.method === 'GET' && url.pathname === '/api/auth/oidc/start' && typeof identity?.oidcStart === 'function') {
      const { url: target, binding } = await identity.oidcStart({ audience: this.#origin, redirectUri: this.#origin + '/api/auth/oidc/callback', previousToken: sessionToken(req) });
      res.setHeader('Set-Cookie', oidcCookie(binding, 600000));
      res.writeHead(302, { Location: target }); res.end(); return;
    }
    if (req.method === 'GET' && url.pathname === '/api/auth/oidc/callback' && typeof identity?.oidcComplete === 'function') {
      try {
        const session = await identity.oidcComplete({ audience: this.#origin, redirectUri: this.#origin + '/api/auth/oidc/callback',
          state: url.searchParams.get('state'), code: url.searchParams.get('code'), binding: oidcBinding(req), client: req.socket.remoteAddress });
        if (session.native) {
          // Native return: the system browser gets no operator session; only the configured app URI gets the grant.
          res.setHeader('Set-Cookie', oidcCookie('', 0));
          res.writeHead(302, { Location: nativeReturn(session.native.redirectUri, { code: session.native.code, state: session.native.state }), 'X-Hayate-Native-Return': '1' }); res.end(); return;
        }
        res.setHeader('Set-Cookie', [oidcCookie('', 0), cookie(session.token, session.expiresAt - Date.now())]);
        res.writeHead(302, { Location: '/' }); res.end();
      } catch (error) {
        res.setHeader('Set-Cookie', oidcCookie('', 0));
        if (error.nativeReturn) {
          res.writeHead(302, { Location: nativeReturn(error.nativeReturn.redirectUri, { error: error.status === 403 ? 'access_denied' : error.status === 429 || error.status === 503 ? 'temporarily_unavailable' : 'login_failed', state: error.nativeReturn.state }), 'X-Hayate-Native-Return': '1' }); res.end(); return;
        }
        res.writeHead(302, { Location: '/?login=' + (error.status === 403 ? 'forbidden' : 'failed') }); res.end();
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/login' && identity) {
      const input = await this.#body(req);
      const session = await identity.login(input.username, input.password, { audience: this.#origin, client: req.socket.remoteAddress, previousToken: sessionToken(req) });
      res.setHeader('Set-Cookie', cookie(session.token, session.expiresAt - Date.now()));
      this.#json(res, 200, { authenticated: true }); return;
    }
    if (identity?.beginPairing && url.pathname === '/api/auth/devices') {
      res.setHeader('Cache-Control', 'no-store');
      const token = sessionToken(req);
      if (req.method === 'GET') {
        requireSession(identity, req, this.#origin);
        return this.#json(res, 200, { devices: identity.devices(token, this.#origin) });
      }
      if (req.method !== 'POST') throw fail(405, 'Method not allowed');
      const input = await this.#body(req, { session: false });
      if (input.action === 'redeem') {
        const session = await identity.redeemPairing(input.code, this.#origin);
        res.setHeader('Set-Cookie', cookie(session.token, session.expiresAt - Date.now()));
        return this.#json(res, 200, { authenticated: true });
      }
      requireSession(identity, req, this.#origin);
      if (input.action === 'pair') return this.#json(res, 200, identity.beginPairing(token, this.#origin));
      if (input.action !== 'revoke') throw fail(400, 'Unknown device action');
      await identity.revokeDevice(token, this.#origin, input.device);
      return this.#json(res, 200, { revoked: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/logout' && identity) {
      await this.#body(req); await identity.revoke(sessionToken(req), this.#origin);
      // Immutable history pages may sit in the browser HTTP cache: drop them.
      res.setHeader('Clear-Site-Data', '"cache"');
      res.setHeader('Set-Cookie', cookie('', 0)); this.#json(res, 200, { authenticated: false }); return;
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/renew' && identity) {
      requireSession(identity, req, this.#origin); await this.#body(req);
      if (typeof identity.renew !== 'function') throw fail(409, 'Session renewal is unavailable');
      const session = await identity.renew(sessionToken(req), this.#origin);
      res.setHeader('Set-Cookie', cookie(sessionToken(req), session.expiresAt - Date.now()));
      this.#json(res, 200, { authenticated: true, expiresAt: session.expiresAt }); return;
    }
    if (url.pathname === '/api/auth/account' && identity) {
      requireSession(identity, req, this.#origin);
      if (typeof identity.account !== 'function' || typeof identity.changeCredentials !== 'function') throw fail(409, 'Update the identity overlay to manage credentials');
      if (req.method === 'GET') this.#json(res, 200, identity.account(sessionToken(req), this.#origin));
      else if (req.method === 'POST') {
        const input = await this.#body(req);
        const result = await identity.changeCredentials(sessionToken(req), { audience: this.#origin, client: req.socket.remoteAddress }, input);
        res.setHeader('Set-Cookie', cookie('', 0)); this.#json(res, 200, result);
      } else throw fail(405, 'Method not allowed');
      return;
    }
    // Presentation is served by the independently installed dashboard process.
    if (!url.pathname.startsWith('/api/')) throw fail(404, 'API route not found');
    const session = identity ? requireSession(identity, req, this.#origin) : null;
    const authorized = () => !identity || !!identity.authenticate(sessionToken(req), this.#origin);
    if (url.pathname === '/api/workspace/runtime-versions/v1') {
      res.setHeader('Cache-Control', 'no-store');
      const principal = session?.principal ?? 'operator';
      const scope = this.#versions.scope(principal);
      if (req.method === 'GET') {
        const acknowledged = await this.#versions.acknowledgements(principal);
        if (!authorized()) throw fail(401, 'Authentication required');
        this.#json(res, 200, { schema: 1, scope, gateway: this.#versions.read(), acknowledged }); return;
      }
      if (req.method === 'POST') {
        const patch = await this.#body(req);
        if (!authorized()) throw fail(401, 'Authentication required');
        const { scope: sentScope, ...cursors } = patch ?? {};
        if (sentScope !== scope) throw fail(409, 'Update acknowledgement scope changed');
        this.#json(res, 200, { schema: 1, scope, acknowledged: await this.#versions.acknowledge(principal, cursors) }); return;
      }
      throw fail(405, 'Method not allowed');
    }
    if (url.pathname === '/api/preferences') {
      if (req.method === 'GET') { this.#json(res, 200, this.#preferences.value); return; }
      if (req.method === 'POST') { const patch = await this.#body(req); this.#json(res, 200, await this.#preferences.patch(patch)); return; }
      throw fail(405, 'Method not allowed');
    }
    const operatorAuthenticated = () => !!identity && identity.authenticate(sessionToken(req), this.#origin)?.principal === 'operator';
    if (url.pathname === GRANTS_PATH || url.pathname.startsWith(GRANTS_PATH + '/')) {
      // Issue/list/revoke: the signed-in operator only (never another grant or an agent).
      if (identity && !operatorAuthenticated()) throw fail(403, 'Operator session required');
      await this.#machine.handleOperator(req, res, url, { principal: session?.principal ?? 'operator', body: request => this.#body(request), json: (response, status, data) => this.#json(response, status, data) });
      return;
    }
    if (await this.#workspace.handle({ req, res, url, principal: session?.principal ?? 'operator', authorized, operatorAuthenticated,
      body: async request => { const value = await this.#body(request); if (!authorized()) throw fail(401, 'Authentication required'); return value; },
      json: (response, status, data) => this.#json(response, status, data) })) return;
    if (req.method === 'GET') {
      if (url.pathname === '/api/state') { this.#json(res, 200, this.#snapshot()); return; }
      if (url.pathname === '/api/events') {
        const chat = url.searchParams.get('chat');
        if (chat) this.#chat(chat);
        if (this.#clients.size >= 32) throw fail(429, 'Too many live connections');
        res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
        const client = { res, chat, authorized };
        this.#clients.add(client);
        res.on('close', () => this.#clients.delete(client));
        res.write(`data: ${JSON.stringify(chat ? this.#view(chat) : this.#snapshot())}\n\n`);
        return;
      }
      const match = /^\/api\/chats\/([^/]+)$/.exec(url.pathname);
      if (match) { this.#json(res, 200, this.#view(match[1])); return; }
    }
    if (!this.#localAgent && req.method !== 'GET' && url.pathname.startsWith('/api/chats')) throw fail(409, 'This administration service has no local agent; select a registered agent');
    if (req.method === 'POST' && url.pathname === '/api/chats') {
      await this.#body(req);
      const chat = { id: randomUUID(), title: 'New conversation', updatedAt: Date.now(), messages: [] };
      await this.#transaction(data => {
        data.chats.unshift(chat);
      });
      this.#json(res, 201, chat); return;
    }
    const match = /^\/api\/chats\/([^/]+)\/(messages|title)$/.exec(url.pathname);
    if (req.method === 'POST' && match) {
      const [, id, action] = match;
      this.#chat(id);
      const body = await this.#body(req);
      if (action === 'title') {
        if (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 120) throw fail(400, 'Title must have 1–120 characters');
        await this.#transaction(data => { this.#chat(id, data).title = body.title.trim(); });
        this.#json(res, 200, { ok: true }); return;
      }
      let receipt;
      try { receipt = await this.#submitChat(id, body); }
      catch (error) {
        if (error?.status) throw error;
        throw fail(500, 'Message submission could not be confirmed; retry with the same message ID.');
      }
      this.#json(res, 202, receipt); return;
    }
    throw fail(404, 'Not found');
  }
  async #submitChat(id, body, turn) {
      this.#chat(id);
      if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > MAX_TEXT || !uuid.test(body.id)) throw fail(400, 'Invalid message or ID (maximum 64000 characters)');
      if (body.deliveryMode !== undefined && !['steer', 'followUp', 'idle'].includes(body.deliveryMode)) throw fail(400, 'Invalid delivery mode');
      const text = body.text.trim();
      const workspace = this.#services?.get('workspaces');
      if (workspace?.version === 1 && typeof workspace.implementation.attachConversation === 'function') await workspace.implementation.attachConversation('operator', { conversationId: id, title: this.#chat(id).title === 'New conversation' ? clip(text, 72) : this.#chat(id).title });
      // Persist presentation before host acceptance. Failed/unconfirmed acceptance is safe to retry:
      // the host deduplicates the stable inbound id; no independent execution queue lives here.
      await this.#transaction(data => {
        const chat = this.#chat(id, data);
        const previous = chat.messages.find(m => m.id === body.id);
        if (previous && (previous.role !== 'user' || previous.text !== text || previous.deliveryMode !== body.deliveryMode)) throw fail(409, 'Message ID already used');
        if (!previous) {
          chat.messages.push({ id: body.id, role: 'user', text, ...(body.deliveryMode !== undefined ? { deliveryMode: body.deliveryMode } : {}), at: Date.now(), accepted: false });
          if (chat.title === 'New conversation') chat.title = clip(text.replace(/\s+/g, ' '), 72);
          chat.updatedAt = Date.now();
        }
      });
      if (this.#closing) throw fail(503, 'WebUI stopping; retry with the same message ID');
      await this.#deliver({ id: `webui:${id}:${body.id}`, sessionKey: `webui:${id}`, text,
        source: 'channel', sender: 'webui:local', replyTo: { channel: 'webui', target: id }, turn, ...(body.deliveryMode !== undefined ? { deliveryMode: body.deliveryMode } : {}) });
      await this.#transaction(data => {
        const row = this.#chat(id, data).messages.find(m => m.id === body.id);
        row.accepted = true;
        row.deliveryStatus ??= 'accepted';
      });
      return { accepted: true, id: body.id, deliveryStatus: this.#chat(id).messages.find(m => m.id === body.id).deliveryStatus };
  }
  async inputStatus(to, id, status) {
    const prefix = `webui:${to.target}:`;
    if (this.#closing) throw fail(503, 'WebUI stopping');
    if (!id.startsWith(prefix)) return;
    await this.#transaction(data => {
      const chat = data.chats.find(chat => chat.id === to.target);
      if (chat) applyMessageStatus(chat.messages, id.slice(prefix.length), status);
    });
  }
  async turnStatus(to, task, phase) {
    if (phase === 'started' && typeof task.id === 'string') await this.inputStatus(to, task.id, 'processing');
    await this.#services?.get('workspaces')?.implementation.externalTurn?.(to.target, task.id, phase);
  }
  async send(to, text, meta = {}) {
    if (this.#closing) throw fail(503, 'WebUI stopping');
    // Delivery acknowledgements happen only after presentation persistence. Core owns retries.
    await this.#transaction(data => {
      const chat = this.#chat(to.target, data);
      chat.deliveries ??= chat.messages.map(m => m.deliveryId).filter(Boolean);
      if (meta.deliveryId && chat.deliveries.includes(meta.deliveryId)) return;
      if (meta.deliveryId) chat.deliveries.push(meta.deliveryId);
      const message = { id: randomUUID(), role: 'assistant', text, at: Date.now(),
        deliveryId: meta.deliveryId, outcome: meta.outcome, progressId: meta.progressId,
        progress: meta.presentation === 'progress', ...(meta.notice === true ? { notice: true } : {}) };
      const previous = meta.progressId ? chat.messages.findIndex(m => m.role === 'assistant' && m.progressId === meta.progressId) : -1;
      if (previous >= 0) chat.messages[previous] = message;
      else chat.messages.push(message);
      chat.updatedAt = Date.now();
    });
    if (meta.presentation !== 'progress' && !meta.approvalId) this.#live.delete(to.target);
    this.#broadcast();
  }
  turnEvent(to, event) {
    if (this.#closing) return;
    if (!this.#data.chats.some(c => c.id === to.target)) return;
    if (this.#live.get(to.target)?.awaitingDelivery) this.#live.delete(to.target); // a new turn never extends a finished one
    const live = this.#live.get(to.target) ?? { text: '', tools: Object.create(null), completed: 0, failed: 0, startedAt: Date.now() };
    if (event.type === 'text') live.text += event.delta;
    if (event.type === 'tool') {
      const name = String(event.name).slice(0, 120);
      if (event.phase === 'start') live.tools[name] = (live.tools[name] ?? 0) + 1;
      else { live.tools[name] = Math.max(0, (live.tools[name] ?? 0) - 1); live.completed++; if (event.error) live.failed++; }
    }
    if (event.type === 'usage') live.usage = { model: event.model, input: event.input, output: event.output, costUsd: event.costUsd };
    // Deliberately ignore tool arguments/details and hidden reasoning.
    this.#live.set(to.target, live);
    this.#notify();
  }
  async typing(to, on) {
    if (this.#closing) return;
    if (on && this.#live.get(to.target)?.awaitingDelivery) this.#live.delete(to.target);
    if (on && !this.#live.has(to.target)) this.#live.set(to.target, { text: '', tools: Object.create(null), completed: 0, failed: 0, startedAt: Date.now() });
    if (!on) {
      const live = this.#live.get(to.target);
      // A preview made only of silent-turn tokens (one or several NO_REPLY) is no pending answer.
      if (live?.text && live.text.replace(/NO_REPLY/g, '').trim()) live.awaitingDelivery = true;
      else this.#live.delete(to.target);
    }
    this.#broadcast();
  }
  /** Persistent workspace read model: stored agent lists and messages, synchronized by the backend
   * independently of any browser. Configured by the optional `webui-storage.json` (WorkspaceStorage
   * `storage` section; default SQLite under `webui/data`). A failing provider is reported loudly and
   * disables only this feature (capability `workspace-store-v1` stays null); it never switches storage. */
  async #openReadModel() {
    const hub = this.#services?.get('agent-hub');
    if (hub?.version !== 1 || !this.home || this.#readModelOptions === false) return;
    let storage;
    try {
      const file = path.join(this.home, 'webui-storage.json');
      let config;
      try { const text = await readFile(file, 'utf8'); if (text.trim()) config = JSON.parse(text); }
      catch (error) { if (error.code !== 'ENOENT') throw Error(`Invalid ${file}: ${error.message}`, { cause: error }); }
      if (config?.enabled === false) return;
      storage = this.#readModelOptions.storage ?? await createWorkspaceStorage(config?.storage, { baseDir: path.join(this.home, 'webui') });
      const readModel = createWorkspaceReadModel({ storage, services: this.#services, ...this.#readModelOptions.sync,
        log: (level, message) => { if (level !== 'debug') console[level === 'error' ? 'error' : 'warn'](message); } });
      this.#readModel = readModel; this.#workspace.readModel = readModel; this.#workspace.readModelError = undefined;
      await readModel.start();
    } catch (error) {
      this.#workspace.readModel = undefined; this.#workspace.readModelError = String(error?.message ?? error).slice(0, 300);
      const readModel = this.#readModel; this.#readModel = undefined;
      await (readModel ? readModel.stop() : storage?.close())?.catch(() => {});
      console.error(`[read-model] workspace storage disabled: ${this.#workspace.readModelError}`);
    }
  }
  stop() {
    if (this.#stopping) return this.#stopping;
    // Fence synchronously, including requests paused in body parsing or persistence.
    this.#closing = true;
    const work = this.#close();
    this.#stopping = work;
    void work.then(() => { this.#stopping = undefined; }, error => {
      this.#cleanupError = error; this.#stopping = undefined;
    });
    return work;
  }
  async #close() {
    // An in-flight start owns its resources until it settles. Never return early.
    await this.#starting?.catch(() => {});
    clearInterval(this.#timer);
    clearTimeout(this.#notifyTimer);
    this.#notifyTimer = undefined;
    for (const { res } of this.#clients) res.end();
    this.#clients.clear();
    this.#workspace.stop();
    this.#legacyCleanup?.(); this.#legacyCleanup = undefined;
    const server = this.#server;
    if (server) {
      const closed = new Promise(resolve => server.close(resolve));
      // Interrupt incomplete headers/bodies and SSE, not their accepted host work.
      // A disconnected submission is unconfirmed and retries use its stable ID.
      for (const socket of this.#sockets) socket.destroy();
      await closed;
      this.#server = undefined;
    }
    await Promise.allSettled([...this.#requests]);
    const readModel = this.#readModel; this.#readModel = undefined; this.#workspace.readModel = undefined;
    await readModel?.stop().catch(error => console.error(`[read-model] close failed: ${error?.message ?? error}`));
    await this.#workspace.outbox.close();
    await this.#workspace.drainDeliveries();
    await this.#workspace.ledger.close();
    await this.#refreshWork;
    await this.#serial;
    await this.#machine.stop();
    this.#live.clear();
    const modules = this.#modules;
    this.#modules = undefined;
    await modules?.stop();
    if (this.#cleanupError) throw this.#cleanupError;
  }
}
