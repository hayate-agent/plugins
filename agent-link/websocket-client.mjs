import { MCP_ACTIVE_ORDER_REASON } from '../shared/mcp-delivery-refusal.mjs';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { Store } from '../shared/store.mjs';
import { HayateAdapter, canonicalOrigin } from './transport.mjs';
import { workspaceRequest, CAPABILITIES, teamsReviewVisible } from './workspace-protocol.mjs';
import { WebSocket } from './vendor/websocket.mjs';
import { agentInstanceId } from './instance-id.mjs';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

/** Agent-originated connection. Reconnects the channel, never productive requests. */
export class OutboundAgentLink {
  static validConfig(config) { return !(!Array.isArray(config?.capabilities) || config.capabilities.some(c => !CAPABILITIES.includes(c)) || !config.projects || typeof config.projects !== 'object' || Array.isArray(config.projects) || Object.values(config.projects).some(v => typeof v !== 'string')) && (config.historyOnly === undefined || typeof config.historyOnly === 'boolean') && (config.relays === undefined || Array.isArray(config.relays) && config.relays.every(peer => peer && typeof peer.origin === 'string')); }
  #socket; #timer; #closing = false; #work = new Set(); #active = new Set(); #seen = new Set(); #stop; #delay; #connecting; #heartbeat; #blocked = false; #enrolling = false;
  constructor({ home, agent, workspace, credentials, connectWorkItems = () => undefined, config, foregroundWork = work => work(), reconnectMinMs = 500, reconnectMaxMs = 30000, heartbeatTimeoutMs = 90000 }) {
    if (typeof agent !== 'string' || !agent || !workspace || !credentials?.withSecret || !OutboundAgentLink.validConfig(config)) throw Error('Explicit outbound agent identity, services and local capability/project policy required');
    if (!Number.isSafeInteger(reconnectMinMs) || reconnectMinMs < 25 || !Number.isSafeInteger(reconnectMaxMs) || reconnectMaxMs < reconnectMinMs || reconnectMaxMs > 60000) throw Error('Invalid reconnect limits');
    if (!Number.isSafeInteger(heartbeatTimeoutMs) || heartbeatTimeoutMs < 100 || heartbeatTimeoutMs > 180000) throw Error('Invalid heartbeat deadline');
    this.heartbeatTimeoutMs = heartbeatTimeoutMs;
    this.agent = agent; this.workspace = workspace; this.credentials = credentials; this.config = config; this.foregroundWork = foregroundWork;
    this.minDelay = reconnectMinMs; this.maxDelay = reconnectMaxMs; this.#delay = reconnectMinMs;
    this.home = home; this.connectWorkItems = connectWorkItems;
    this.store = new Store(path.join(home, 'agent-link-outbound/state.json'), { version: 1, connection: null });
    this.policy = new Map((config.relays ?? []).map(peer => [canonicalOrigin(peer.origin), peer]));
  }
  /** Live policy change (operator-released configuration overlay): later connects and requests use it.
   * An established connection whose relay is no longer allowed is closed by the next policy check. */
  reconfigure(config) {
    if (!OutboundAgentLink.validConfig(config)) throw Error('Invalid outbound AgentLink configuration');
    const policy = new Map((config.relays ?? []).map(peer => [canonicalOrigin(peer.origin), peer]));
    const historyModeChanged = (config.historyOnly === true) !== (this.config.historyOnly === true);
    this.config = config; this.policy = policy;
    if (historyModeChanged) this.#socket?.terminate(); // Replace the advertised feature set.
    // A relay that is no longer allowed loses its live socket at once (requests, events and a
    // handshake in progress check #allowed too); the stored enrollment stays for an operator decision.
    const connection = this.store.read().connection;
    if (connection && !this.#allowed(connection.endpoint)) { clearTimeout(this.#timer); this.#timer = undefined; this.#socket?.terminate(); }
  }
  #allowed(origin) { return this.policy.has(origin) || this.config.allowOperatorRelays === true; }
  #owned(work) {
    if (this.#closing) return Promise.reject(Error('Outbound AgentLink stopping'));
    const operation = this.foregroundWork(work); this.#work.add(operation);
    void operation.then(() => this.#work.delete(operation), () => this.#work.delete(operation)); return operation;
  }
  #policy(origin) { const policy = this.policy.get(origin); if (!policy && this.config.allowOperatorRelays !== true) throw Error('Relay is not in the operator allowlist'); return policy ?? {}; }
  #transport(origin) { const policy = this.#policy(origin); return new HayateAdapter([{ origin, ...(policy.caFile ? { caFile: policy.caFile } : {}) }]); }
  async open() { this.instanceId = await agentInstanceId(this.home); await this.store.load(); if (this.store.read().connection && !this.store.read().connection.revoked && !this.store.read().connection.disconnectPending) this.#connect(); }
  status() { const connection = this.store.read().connection; return connection ? { endpoint: connection.endpoint, id: connection.id, capabilities: connection.capabilities, connected: this.#socket?.readyState === 1, revoked: !!connection.revoked, activeRequests: this.#active.size } : { connected: false, configured: false }; }
  enroll(endpoint, code) { return this.#owned(async () => {
    if (this.#enrolling || this.store.read().connection) throw Error('An outbound connection is already configured or enrollment is in progress');
    this.#enrolling = true;
    try {
    const origin = canonicalOrigin(endpoint), transport = this.#transport(origin);
    this.instanceId ??= await agentInstanceId(this.home);
    const paired = await transport.call(origin, '/api/agent-link/v1/enroll', { code, agent: this.agent, capabilities: this.config.capabilities, instanceId: this.instanceId });
    if (paired.protocol !== 1 || paired.endpoint !== origin || !UUID.test(paired.id) || !/^[A-Za-z0-9_-]{43}$/.test(paired.token) || !Array.isArray(paired.capabilities) || paired.capabilities.some(capability => !this.config.capabilities.includes(capability)) || !Number.isSafeInteger(paired.expiresAt) || paired.expiresAt <= Date.now()) throw Error('Invalid relay enrollment response');
    let credential;
    try {
      credential = await this.credentials.put('operator', { kind: 'peer', label: 'Outbound AgentLink relay', value: paired.token });
      await this.store.change(data => { if (data.connection) throw Error('Outbound enrollment already completed'); data.connection = { endpoint: origin, id: paired.id, capabilities: paired.capabilities, credential: credential.id, expiresAt: paired.expiresAt }; });
    } catch (error) {
      let revoked = false;
      try { await transport.call(origin, '/api/agent-link/v1/leave', { id: paired.id }, paired.token); revoked = true; } catch { /* Incoming record must be reconciled on the relay. */ }
      if (credential && revoked) await this.credentials.remove('operator', credential.id);
      throw Error('Outbound enrollment failed; reconcile the incoming connection before retrying', { cause: error });
    }
    this.#blocked = false; this.#connect(); return this.status();
    } finally { this.#enrolling = false; }
  }); }
  disconnect() { return this.#owned(async () => {
    const connection = this.store.read().connection; if (!connection) return;
    this.#blocked = true; clearTimeout(this.#timer); this.#socket?.terminate();
    await this.store.change(data => { if (data.connection?.id === connection.id) data.connection.disconnectPending = true; });
    if (!connection.revoked) await this.credentials.withSecret('operator', connection.credential, token => this.#transport(connection.endpoint).call(connection.endpoint, '/api/agent-link/v1/leave', { id: connection.id }, token));
    this.#socket?.terminate();
    await this.store.change(data => { if (data.connection?.id === connection.id) data.connection.revoked = true; });
    await this.credentials.remove('operator', connection.credential);
    await this.store.change(data => { if (data.connection?.id === connection.id) data.connection = null; });
  }); }
  #schedule() {
    if (this.#closing || this.#blocked || this.#timer || !this.store.read().connection || !this.#allowed(this.store.read().connection.endpoint)) return;
    this.#timer = setTimeout(() => { this.#timer = undefined; this.#connect(); }, this.#delay);
    this.#delay = Math.min(this.maxDelay, this.#delay * 2);
  }
  #connect() {
    if (this.#closing || this.#blocked || this.#connecting || this.#socket && this.#socket.readyState < 2) return;
    const connection = this.store.read().connection;
    // A legacy deadline is not a local revocation; the authenticated relay owns
    // approval and revocation. Preserve explicit disconnect and refusal state.
    if (!connection || connection.revoked || connection.disconnectPending) return;
    // Opening an idle connection does not reserve host productive work. Stop
    // nevertheless awaits this bounded handshake setup and destroys its socket.
    const work = (async () => {
      const policy = this.#policy(connection.endpoint), ca = policy.caFile ? await readFile(policy.caFile) : undefined;
      await this.credentials.withSecret('operator', connection.credential, token => {
        if (this.#closing || this.#blocked || !this.#allowed(connection.endpoint)) return;
        const features = [];
        if (this.config.historyOnly !== true && connection.capabilities.includes('messages') && this.config.capabilities.includes('messages')) {
          if (this.workspace.agentSettings?.routing && this.config.shareStandalone === true) features.push('routing-v1');
          if (typeof this.workspace.events?.subscribe === 'function') features.push('stream-delta-v1');
          if (typeof this.connectWorkItems() === 'function') features.push('work-items-central-v1');
          // durable-chat-v1: `send` persists the stable message id before admission and a
          // same-id resend returns the stored receipt (workspace/service.mjs #submit with
          // classifyDelivery). Only then may the central outbox retry an unknown outcome.
          if (typeof this.workspace.submit === 'function') features.push('durable-chat-v1');
        }
        const socket = new WebSocket(connection.endpoint.replace(/^https:/, 'wss:') + '/api/agent-link/v1/connect', 'hayate.agent-link.v1', {
          headers: { Authorization: 'Bearer ' + token, 'X-Hayate-Agent-ID': connection.id, 'X-Hayate-Instance-ID': this.instanceId, ...(features.length ? { 'X-Hayate-Agent-Features': features.join(',') } : {}) }, ca, handshakeTimeout: 10000,
          maxPayload: 262144, perMessageDeflate: false, followRedirects: false,
        });
        this.#socket = socket;
        const heartbeat = () => {
          if (this.#socket !== socket || this.#closing) return;
          clearTimeout(this.#heartbeat);
          this.#heartbeat = setTimeout(() => { if (this.#socket === socket) socket.terminate(); }, this.heartbeatTimeoutMs);
          this.#heartbeat.unref?.();
        };
        // stream-delta-v1: pushed only after the relay acknowledged the feature on this
        // socket (older relays never send `features` and keep polling `changes`). An event
        // that cannot be delivered becomes an invalidation (`changed`), never a silent drop.
        let streaming = false, unsubscribe;
        const forward = envelope => {
          // Events carry message text and tool activity: same grant as a `messages` request.
          if (this.config.historyOnly === true || !streaming || this.#socket !== socket || socket.readyState !== 1 || !this.#allowed(connection.endpoint) || !connection.capabilities.includes('messages') || !this.config.capabilities.includes('messages')) return;
          // Same target-owned scope as `workspaceRequest`: only streams of shared projects.
          const allowed = new Set(Object.values(this.config.projects ?? {})); if (this.config.shareStandalone === true) allowed.add(null);
          try {
            const stream = this.workspace.stream('operator', envelope.session);
            if (!teamsReviewVisible(stream, { owner: 'operator', shareStandalone: this.config.shareStandalone })) return;
            const { projectId } = stream;
            // Projects created through this operator's outbound dashboard are
            // shared too (same scope as workspaceRequest, not just static mappings).
            if (!allowed.has(projectId) && !this.workspace.snapshot('operator').projects.some(project => project.id === projectId && project.shared === true)) return;
          } catch { return; }
          const text = JSON.stringify({ type: 'event', envelope });
          if (Buffer.byteLength(text) > 70000 || socket.bufferedAmount >= 500000) { if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'changed', revision: String(Date.now()) })); return; }
          socket.send(text);
        };
        socket.on('open', () => { if (this.#closing || this.#socket !== socket || !this.#allowed(connection.endpoint)) { socket.terminate(); return; } this.#delay = this.minDelay; this.#seen.clear(); heartbeat(); if (this.config.historyOnly !== true && connection.capabilities.includes('messages') && this.config.capabilities.includes('messages')) unsubscribe = this.workspace.events?.subscribe?.(forward); });
        socket.once('close', () => unsubscribe?.());
        // Server pings are required liveness evidence. TCP can remain half-open
        // after a NAT/proxy failure; reconnect the channel, never replay work.
        socket.on('ping', heartbeat);
        socket.on('error', () => {});
        socket.on('unexpected-response', (_request, response) => { response.resume(); if ([401, 403].includes(response.statusCode)) this.#invalidate(connection.id); socket.terminate(); });
        socket.on('close', code => { if (this.#socket !== socket) return; clearTimeout(this.#heartbeat); this.#socket = undefined; if (code === 4003) this.#invalidate(connection.id); this.#schedule(); });
        socket.on('message', (bytes, binary) => {
          if (this.#closing || this.#blocked || this.#socket !== socket || binary || this.#active.size >= 16) { socket.close(1008, 'Unavailable'); return; }
          if (!this.#allowed(connection.endpoint)) { socket.terminate(); return; }
          let frame;
          try {
            frame = JSON.parse(bytes.toString('utf8'));
            if (frame.type === 'features') { streaming = this.config.historyOnly !== true && connection.capabilities.includes('messages') && this.config.capabilities.includes('messages') && Array.isArray(frame.features) && frame.features.includes('stream-delta-v1'); if (streaming) socket.send(JSON.stringify({ type: 'changed', revision: String(Date.now()) })); return; }
            if (frame.type !== 'request' || !UUID.test(frame.id) || this.#seen.has(frame.id) || this.#active.has(frame.id) || !connection.capabilities.includes(frame.capability) || !this.config.capabilities.includes(frame.capability) || !frame.input || typeof frame.input !== 'object') throw Error();
            if (frame.capability === 'streams' && frame.input.action === 'create' && !UUID.test(frame.input.idempotencyKey)) throw Error();
          } catch { socket.close(1008, 'Invalid scoped request'); return; }
          this.#seen.add(frame.id); if (this.#seen.size > 1024) this.#seen.delete(this.#seen.values().next().value);
          this.#active.add(frame.id);
          void this.#owned(async () => {
            let response;
            try { response = { type: 'response', id: frame.id, ok: true, result: await workspaceRequest(this.workspace, this.config, 'operator', frame.capability, frame.input, { workItemsConnect: this.connectWorkItems(), relay: { origin: connection.endpoint, caFile: policy.caFile } }) }; }
            catch (error) { response = { type: 'response', id: frame.id, ok: false, reason: error?.code === 'PRE_DELIVERY_REJECTED' ? (error.reason === MCP_ACTIVE_ORDER_REASON ? MCP_ACTIVE_ORDER_REASON : 'not-delivered') : error?.code === 'SEND_OUTCOME_UNKNOWN' ? 'send-unknown' : (({ 400: 'invalid', 403: 'forbidden', 404: 'not-found', 409: 'conflict', 413: 'too-large' })[error?.status] ?? 'unavailable') }; }
            const serialized = JSON.stringify(response);
            if (Buffer.byteLength(serialized) > 250000 || socket.bufferedAmount > 500000) { socket.close(1009, 'Response limit'); return; }
            if (this.#socket === socket && socket.readyState === 1) socket.send(serialized, () => {});
          }).catch(() => { if (socket.readyState === 1) socket.close(1013, 'Host unavailable'); }).finally(() => this.#active.delete(frame.id));
        });
      });
    })();
    this.#connecting = work;
    void work.catch(() => this.#schedule()).finally(() => { this.#connecting = undefined; });
  }
  #invalidate(id) {
    this.#blocked = true; clearTimeout(this.#timer);
    void this.#owned(() => this.store.change(data => { if (data.connection?.id === id) data.connection.revoked = true; })).catch(() => {});
  }
  stop() { return this.#stop ??= (async () => {
    this.#closing = true; clearTimeout(this.#timer); clearTimeout(this.#heartbeat);
    const socket = this.#socket;
    const closed = socket && socket.readyState !== 3 ? new Promise(resolve => socket.once('close', resolve)) : Promise.resolve();
    socket?.terminate();
    await this.#connecting?.catch(() => {});
    await Promise.allSettled([...this.#work]); await closed; await this.store.stop();
  })(); }
}
