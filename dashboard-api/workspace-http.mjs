import { workOverview } from '../agent-hub/work.mjs';
import { describeAgentFailure, describeAgentReadFailure } from './relay-errors.mjs';
import { dashboardToolsRequest, workspaceRequest } from '../agent-link/workspace-protocol.mjs';
import { AGENT_TYPES } from '../agent-link/enroll-prompt.mjs';

const isAccountSetup = (capability, input) => capability === 'messages' && input?.action === 'mcp-oauth' && input.operation === 'account-setup';
const isHermesMcpOwnerRequest = input => input?.action === 'hermes-mcp-server';
/** HTTP projection only. Projects, files, secrets and agent registration belong
 * to independently installed backend plugins, never to the WebUI data store. */
export function validateAgentRead(capability, input) {
  const allowed = { projects: ['list', 'resolve'], streams: ['list', 'fork-eligibility', 'directories', 'orders', 'new-chat-models', 'slash-commands', 'external-mcp-orders', 'external-mcp-tools'], messages: ['read', 'submission-status', 'changes', 'image-read', 'outline', 'around', 'work', 'work-status', 'work-step', 'models', 'schedule', 'runtime-versions'], activity: ['list'] };
  if (!input || typeof input !== 'object' || Array.isArray(input) || !allowed[capability]?.includes(input.action)) {
    // Dashboard polling: listing tools, or a call the browser declares read-only (the agent enforces that claim).
    const dashboardRead = capability === 'messages' && input?.action === 'dashboard-tools' && (input.op === 'list' || input.op === 'call' && input.readOnly === true);
    const catalogRead = capability === 'projects' && input?.action === 'catalog' && ['providers', 'organizations', 'repositories'].includes(input.operation);
    if (!catalogRead && !dashboardRead && !(capability === 'messages' && ['pi-chats', 'sessions'].includes(input?.action) && ['list', 'preview'].includes(input.operation))) throw Object.assign(Error('Read-only agent operation required'), { status: 405 });
  }
  return { capability, input };
}

import { createCommandLedger, OP_ID } from './command-ledger.mjs';
import { createChatOutbox, MESSAGE_ID, DURABLE_CHAT_UNSUPPORTED } from './chat-outbox.mjs';
import { createStreamCache } from './stream-cache.mjs';

const AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
export class WorkspaceHTTP {
  #events = new Set();
  #outboxListeners = new Set();
  #deliveries = new Set();
  async drainDeliveries() { await Promise.allSettled([...this.#deliveries]); }
  constructor(services, { localAgent = true, ledgerFile, ledger = createCommandLedger({ file: ledgerFile }), cache = createStreamCache(), outboxFile, outbox, readModel } = {}) {
    this.services = services; this.localAgent = localAgent; this.ledger = ledger; this.cache = cache;
    // Persistent read model (stored projects/chats/messages); attached by the channel after storage opened.
    this.readModel = readModel;
    // Chat messages only: queued durably, retried under their stable id until the
    // agent's receipt. Every other command stays on the at-most-once ledger.
    this.outbox = outbox ?? createChatOutbox({ file: outboxFile,
      authorize: (principal, agentId) => this.chatTarget(principal, agentId),
      deliver: (principal, agentId, input, signal) => agentId === 'local' ? this.agentRequest(principal, agentId, 'messages', input) : this.service('agent-hub').request(principal, agentId, 'messages', input, signal, { durableChat: true }),
      // Any roster change of the principal (agent connected, disconnected, approved) is a retry hint.
      watch: (principal, wake) => { const relay = this.services?.get('agent-link-relay'); return relay?.version === 1 && typeof relay.implementation.subscribe === 'function' ? relay.implementation.subscribe(principal, event => { if (event?.type === 'changed' || event?.type === 'roster') wake(); }) : undefined; },
      onStatus: (principal, message) => { for (const listener of this.#outboxListeners) if (listener.principal === principal) listener.send(message); } });
  }
  /** Owner binding for queued chat messages, checked on enqueue and before every attempt. */
  chatTarget(principal, agentId) {
    if (agentId === 'local') return this.localAgent && typeof this.services?.get('workspaces')?.implementation?.submit === 'function' ? 'ok' : 'missing';
    const hub = this.services?.get('agent-hub');
    if (hub?.version !== 1 || typeof hub.implementation.list !== 'function') return 'unavailable';
    const agent = hub.implementation.list(principal).find(item => item.id === agentId);
    if (!agent) return 'missing';
    if (agent.authorizationRevoked) return 'revoked';
    if (!Array.isArray(agent.capabilities) || !agent.capabilities.includes('messages')) return 'forbidden';
    // Only agents whose build proved same-id dedup (durable-chat-v1) are retried.
    // Others (older builds, Pi/Hermes connectors, HTTP peers) keep their live send path.
    return this.durableChatAgent(principal, agent) ? 'ok' : 'unsupported';
  }
  durableChatAgent(principal, agent) {
    if (agent.adapter !== 'hayate-wss' || agent.authorizationRevoked) return false;
    try { return this.services?.get('agent-link-relay')?.implementation?.rosterFeatures?.(principal, agent.endpoint)?.includes('durable-chat-v1') === true; } catch { return false; }
  }
  /** Status updates of the principal's queued chat messages (live WebSocket). */
  watchOutbox(principal, send) { const listener = { principal, send }; this.#outboxListeners.add(listener); return () => this.#outboxListeners.delete(listener); }
  /** `changes` with the bounded cache. The agent always authorizes: on a cache
   * hit it is asked only for events after the cached head (a small answer), so
   * revoked access, a new epoch or a reset from the agent always wins. Cached
   * events are returned only together with a successful agent answer. */
  async changes(principal, agentId, input) {
    const hub = this.service('agent-hub');
    const cached = this.liveAgent(principal, agentId) ? this.cache.since(principal, agentId, input.streamId, input.since, input.epoch) : undefined;
    if (!cached) return hub.request(principal, agentId, 'messages', input);
    const head = await hub.request(principal, agentId, 'messages', { ...input, since: cached.seq });
    if (!head || head.reset || head.epoch !== cached.epoch || !Array.isArray(head.events)) return head;
    // Same bounds as one agent page: ≤128 events and ≤200000 serialized bytes.
    // A truncated answer reports `more` and the last included seq.
    // Strictly contiguous by seq; anything after a gap is left for the next page.
    const events = []; let bytes = 0, expected = input.since + 1;
    const candidates = [...cached.events, ...head.events.filter(event => event?.seq > cached.seq)];
    for (const event of candidates) {
      if (event?.seq !== expected) break;
      const size = Buffer.byteLength(JSON.stringify(event));
      if (events.length >= 128 || events.length && bytes + size > 200_000) break;
      events.push(event); bytes += size; expected++;
    }
    const complete = !cached.truncated && events.length === candidates.length;
    if (!events.length) return { ...head, seq: input.since, events: [], more: true };
    // Truncated: the cursor is the last returned event, so resuming from `seq`
    // never skips anything.
    return { ...head, ...(complete ? {} : { seq: events.at(-1).seq }), events, more: complete ? !!head.more : true, cached: Math.min(events.length, cached.events.length) };
  }
  /** Whether `agentId` is currently the principal's registered relay agent. */
  liveAgent(principal, agentId) {
    const hub = this.services?.get('agent-hub');
    try { return hub?.version === 1 && hub.implementation.list(principal).some(agent => agent.id === agentId && agent.adapter === 'hayate-wss'); } catch { return false; }
  }
  /** Agent command with idempotent opId. Same ledger for the browser WebSocket
   * and the POST fallback: an operation executes at most once per principal. */
  agentRequest(principal, agentId, capability, input) {
    if(capability==='messages' && input?.action==='work-status') {
      if(typeof input.streamId!=='string'||!input.streamId||input.streamId.length>128)throw Object.assign(Error('Chat required'),{status:400});
      return Promise.resolve(this.agentRequest(principal,agentId,'messages',{action:'work',streamId:input.streamId})).then(workOverview);
    }
    if (agentId !== 'local') return this.service('agent-hub').request(principal, agentId, capability, input);
    if (!this.localAgent) throw Object.assign(Error('No local execution host'), { status: 409 });
    // Same contract and owner checks as AgentLink, but no peer sharing policy: this is
    // the authenticated operator on their own agent. This flag is never accepted from input.
    return workspaceRequest(this.service('workspaces'), { shareStandalone: true }, principal, capability, input, { operatorLocal: true });
  }
  async controlWork(principal, agentId, input) {
    const {streamId,operation,message}=input;
    if(typeof streamId!=='string'||!streamId||streamId.length>128||!['continue','pause','steer','cancel'].includes(operation)||
       Object.keys(input).some(k=>!['action','operation','streamId','message'].includes(k))||
       (operation==='steer' ? typeof message!=='string'||!message.trim()||message.length>4000||/^\s*\//.test(message):message!==undefined))
      return {status:'invalid'};
    const request=(cap,args)=>this.agentRequest(principal,agentId,cap,args);
    const roster=await request('streams',{action:'list'});
    const chat=roster?.streams?.find(s=>s.id===streamId);
    if(!chat||chat.archived||chat.deleted||chat.readOnly)return {status:'unavailable'};
    const features=new Set(roster.features??[]);
    const page=await request('messages',{action:'read',streamId});
    if(page?.id!==streamId||page.stale||page.busyUnknown||page.readOnly)return {status:'unknown'};
    if(operation==='continue'||operation==='pause') {
      if(!features.has('work-list-v1'))return {status:'unsupported'};
      const work=await request('messages',{action:'work',streamId});
      const overview=workOverview(work);
      if(!Array.isArray(work?.records)||work.partial||work.truncated||work.more||work.nextOffset!=null||!Number.isSafeInteger(work.total)||work.total!==work.records.length||work.records.some(r=>!r||typeof r!=='object'))return {status:'unknown'};
      if(work.records.some(r=>r.questions?.length||r.dispatchStatus?.holdCause==='ownership'||r.dispatchStatus?.automaticResume===false))return {status:'needs_decision',tasks:overview.tasks};
      const orders=work.records?.filter(r=>r.kind==='order'&&r.state==='open')??[];
      const op=operation==='continue'?'start':'stop';
      if(orders.length>1)return {status:'choose',tasks:overview.tasks};
      if(!features.has('order-control-v1')||!orders[0]?.actions?.includes(op)||!orders[0].orderId)return {status:'unsupported',tasks:overview.tasks};
      const receipt=await request('messages',{action:'order',streamId,orderId:orders[0].orderId,op});
      return {status:receipt?.accepted===true?'accepted':receipt?.refused?'refused':'unknown'};
    }
    if(page.busy!==true)return {status:'not_running'};
    if(!features.has('turn-control-v1')&&!features.has('run-control-v1'))return {status:'unsupported'};
    const scoped=features.has('generation-control-v1')||features.has('run-control-v1');
    if(scoped&&page.controlRef==null)return {status:'unknown'};
    const target={streamId,...(scoped&&{controlRef:page.controlRef})};
    const receipt=await request('messages',operation==='steer'?{...target,action:'send',mode:'steer',text:message,id:globalThis.crypto.randomUUID()}:{...target,action:'stop'});
    return {scope:'turn',status:receipt?.accepted===true||receipt?.stopped===true?'accepted':'unknown'};
  }
  command(principal, { opId, agentId, capability, input } = {}, onAdmission) {
    if (input?.action === 'runtime-versions') return Promise.resolve({ ok: false, status: 405, executed: false, error: 'Use the runtime version read route' });
    if (isHermesMcpOwnerRequest(input)) return Promise.resolve({ ok: false, status: 400, executed: false, error: 'Hermes MCP owner controls require a non-durable authenticated request' });
    if (isAccountSetup(capability, input)) return Promise.resolve({ ok: false, status: 400, executed: false, error: 'Account setup requires a non-durable authenticated request' });
    if (!OP_ID.test(opId ?? '') || !AGENT_ID.test(agentId ?? '') || typeof capability !== 'string' || capability.length > 64 || !input || typeof input !== 'object' || Array.isArray(input)) return Promise.resolve({ ok: false, status: 400, executed: false, error: 'Invalid agent command; nothing was executed' });
    if(capability==='messages' && input.action==='work-control') {
      if(principal!=='operator')return Promise.resolve({ok:false,status:403,executed:false,error:'Operator required'});
      return this.ledger.run(principal,opId,{agentId,capability,input},async()=>{
        try{return await this.controlWork(principal,agentId,input);}catch{return {status:'unknown'};}
      });
    }
    return this.ledger.run(principal, opId, { agentId, capability, input }, () => this.agentRequest(principal, agentId, capability, input), onAdmission);
  }
  capabilities() {
    const live = this.services?.get('agent-link-relay')?.implementation?.subscribe ? 1 : null;
    return { 'routing-settings-v1': this.services?.get('agent-hub')?.implementation?.routing ? 1 : null, 'runtime-version-history-v1': 1, 'workspace-store-v1': this.readModel ? 1 : null, ...(this.readModelError ? { 'workspace-store-error': this.readModelError } : {}), 'browser-live-v1': live, 'browser-stream-v1': live, 'chat-admission-v1': this.ledger.state === 'ready' ? 1 : null, 'browser-commands-v1': live && this.services?.get('agent-hub')?.version === 1 ? 1 : null, 'chat-outbox-v1': this.outbox.durable && this.outbox.state === 'ready' ? 1 : null, serverTime: Date.now(), ...Object.fromEntries(['workspaces', 'credentials', 'agent-hub', 'git-catalog', 'agent-link-relay', 'agent-link-outbound'].map(name => [name, this.services?.get(name)?.version ?? null])), 'local-agent': this.localAgent, 'local-agent-protocol-v1': this.localAgent ? 1 : null, 'project-creation': this.localAgent, 'local-work-v1': this.localAgent && typeof this.services?.get('workspaces')?.implementation?.work === 'function' ? 1 : null, 'local-work-step-v1': this.localAgent && typeof this.services?.get('workspaces')?.implementation?.step === 'function' ? 1 : null, ...this.#localControls() };
  }
  /** What this agent's OWN dashboard can control, announced like the neutral features a relayed agent announces: the client decides only by these. */
  #localControls() {
    const impl = this.localAgent ? this.services?.get('workspaces')?.implementation : undefined;
    const has = (...names) => impl && names.every(name => typeof impl[name] === 'function') ? 1 : null;
    return { 'local-runtime-versions-v1': has('runtimeVersions'), 'local-mcp-oauth-v1': impl?.mcpOAuth ? 1 : null, 'local-delivery-mode-v1': has('submit') && impl.deliveryModes ? 1 : null, 'local-orders-v1': has('allOrders'), 'local-background-jobs-v1': impl?.orders?.backgroundJobs === true ? 1 : null, 'local-order-control-v1': has('controlOrder'), 'local-turn-control-v1': has('stopTurn'), 'local-model-v1': has('models', 'chooseModel') && impl.hostModels ? 1 : null, 'local-message-actions-v1': has('rewindStream'), 'local-reactions-v1': has('reactToMessage'), 'local-durable-chat-v1': has('submit') && this.outbox.durable && this.outbox.state === 'ready' ? 1 : null };
  }
  service(name) {
    const value = this.services?.get(name);
    if (value?.version !== 1) throw Object.assign(Error(`Install backend plugin ${name} to use this feature`), { status: 409 });
    return value.implementation;
  }
  async handle({ req, res, url, body, json, principal = 'operator', authorized = () => true, operatorAuthenticated = () => false }) {
    if (!url.pathname.startsWith('/api/workspace')) return false;
    const route = url.pathname.slice('/api/workspace'.length);
    if (req.method === 'GET' && route === '/capabilities') { json(res, 200, this.capabilities()); return true; }
    if (req.method === 'GET' && route.startsWith('/stored/')) { json(res, 200, await this.stored(principal, route, url)); return true; }
    if (req.method === 'GET' && route.startsWith('/git')) {
      const service = this.service('git-catalog');
      const match = /^\/git\/([a-z][a-z0-9_-]*)\/(organizations|repositories)$/.exec(route);
      if (route === '/git') json(res, 200, { providers: service.list() });
      else if (match) json(res, 200, match[2] === 'organizations' ? await service.organizations(principal, match[1], Number(url.searchParams.get('page') ?? 1)) : await service.repositories(principal, match[1], url.searchParams.get('organization') ?? undefined, Number(url.searchParams.get('page') ?? 1)));
      else throw Object.assign(Error('Git catalog route not found'), { status: 404 });
      return true;
    }
    if (route === '/work-items/due') {
      // Operator-only: these settings decide which authors can make the agent execute work.
      if (!operatorAuthenticated()) throw Object.assign(Error('Authenticated operator session required for due-task settings'), { status: 401 });
      const settings = this.service('work-items').dueSettings;
      if (!settings) throw Object.assign(Error('Update the work-items plugin to configure due tasks'), { status: 409 });
      if (req.method === 'GET') json(res, 200, { settings: settings.get() });
      else if (req.method === 'PUT') {
        const input = await body(req);
        try { json(res, 200, { settings: await settings.set(input) }); }
        catch (error) { throw Object.assign(error, { status: 400 }); }
      } else return false;
      return true;
    }
    if (route === '/routing') {
      if (!operatorAuthenticated() || principal !== 'operator') throw Object.assign(Error('Operator session required'), {status:403});
      const hub = this.service('agent-hub');
      if (req.method === 'GET') json(res,200,hub.routing(principal));
      else if (req.method === 'POST') {
        const value = await body(req);
        if (!operatorAuthenticated() || !authorized()) throw Object.assign(Error('Session expired'), {status:403});
        json(res,200,await hub.setRouting(principal,value));
      } else throw Object.assign(Error('Method not allowed'),{status:405});
      return true;
    }
    if (route === '/agent-relay') {
      const relay = this.service('agent-link-relay');
      if (req.method === 'GET') json(res, 200, { agents: relay.list(principal), transport: 'hayate-wss', agentTypes: AGENT_TYPES });
      else if (req.method === 'POST') json(res, 201, await relay.invite(principal, await body(req)));
      else return false;
      return true;
    }
    const relayAction = /^\/agent-relay\/([a-f0-9-]{36})\/(accept|reject)$/.exec(route);
    if (req.method === 'POST' && relayAction) {
      await body(req); const relay = this.service('agent-link-relay');
      const result = relayAction[2] === 'accept' ? await relay.accept(principal, relayAction[1], this.service('agent-hub')) : await relay.reject(principal, relayAction[1]);
      json(res, 200, result); return true;
    }
    if (route === '/agent-outbound') {
      const client = this.service('agent-link-outbound');
      if (req.method === 'GET') json(res, 200, client.status());
      else if (req.method === 'POST') { const input = await body(req); json(res, 200, input.action === 'disconnect' ? await client.disconnect() ?? { disconnected: true } : await client.enroll(input.endpoint, input.code)); }
      else return false;
      return true;
    }
    if (req.method === 'GET' && route === '/state') { json(res, 200, this.service('workspaces').snapshot(principal)); return true; }
    if (!this.localAgent && (route === '/files' || req.method === 'POST' && ['/projects', '/streams'].includes(route))) throw Object.assign(Error('No local execution host; use a registered agent'), { status: 409 });
    // Tools for generated dashboards on THIS agent's own dashboard (the same rules as for a relayed agent: reads declared by the
    // MCP server may poll over GET, everything else is a POST; the agent side refuses a read that is not declared read-only).
    if (route === '/dashboard-tools' && ['GET', 'POST'].includes(req.method)) {
      if (!this.localAgent) throw Object.assign(Error('No local execution host; use a registered agent'), { status: 409 });
      let input;
      if (req.method === 'GET') {
        const encoded = url.searchParams.get('input') ?? '{}';
        if (encoded.length > 8192) throw Object.assign(Error('Read query too large'), { status: 413 });
        try { input = JSON.parse(encoded); } catch { throw Object.assign(Error('Invalid read query'), { status: 400 }); }
        validateAgentRead('messages', input);
      } else input = await body(req);
      if (!input || typeof input !== 'object' || input.action !== 'dashboard-tools' || typeof input.streamId !== 'string') throw Object.assign(Error('Invalid dashboard tool request'), { status: 400 });
      const service = this.service('workspaces');
      service.stream(principal, input.streamId);
      try { json(res, 200, await dashboardToolsRequest(service, input)); }
      catch (error) { if (error?.status) throw error; const failure = describeAgentFailure(error); json(res, failure.status, { error: failure.error }); }
      return true;
    }
    if (req.method === 'GET' && route === '/slash-commands') {
      const input = { action: 'slash-commands' };
      for (const key of ['projectId', 'streamId']) {
        if (url.searchParams.has(key)) input[key] = url.searchParams.get(key);
      }
      json(res, 200, await this.agentRequest(principal, 'local', 'streams', input));
      return true;
    }
    if (req.method === 'GET' && route === '/files') {
      const service = this.service('workspaces');
      const directory = url.searchParams.get('path');
      json(res, 200, directory ? await service.files.browse(directory) : { roots: service.files.roots() }); return true;
    }
    if (req.method === 'GET' && route === '/events') {
      const service = this.service('workspaces');
      if (this.#events.size >= 32) throw Object.assign(Error('Too many workspace subscriptions'), { status: 429 });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      const project = url.searchParams.get('project'), stream = url.searchParams.get('stream');
      const send = () => {
        if (res.destroyed) return;
        if (!authorized()) { res.end(); return; }
        if (res.writableLength > 1_000_000) { res.destroy(); return; }
        let snapshot = service.snapshot(principal);
        if (stream) snapshot = { ...snapshot, conversation: service.stream(principal, stream) };
        if (project) snapshot = { ...snapshot, streams: snapshot.streams.filter(s => s.projectId === project) };
        res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
      };
      const subscription = { res, authorized, stop: service.subscribe(send) };
      this.#events.add(subscription);
      res.once('close', () => { subscription.stop(); this.#events.delete(subscription); });
      send(); return true;
    }
    if (req.method === 'HEAD' && route === '/revision') {
      const relay = this.service('agent-link-relay');
      if (typeof relay.revision !== 'function') throw Object.assign(Error('Live revision unavailable'), { status: 409 });
      const etag = '"' + relay.revision(principal) + '"'; res.setHeader('ETag', etag);
      res.writeHead(req.headers['if-none-match'] === etag ? 304 : 200); res.end(); return true;
    }
    const agentRead = /^\/agents\/([^/]+)\/read$/.exec(route);
    if (['GET', 'HEAD'].includes(req.method) && agentRead) {
      const encoded = url.searchParams.get('input') ?? '{}';
      if (encoded.length > 8192) throw Object.assign(Error('Read query too large'), { status: 413 });
      let input; try { input = JSON.parse(encoded); } catch { throw Object.assign(Error('Invalid read query'), { status: 400 }); }
      const capability = url.searchParams.get('capability');
      validateAgentRead(capability, input);
      // `changes` is answered from the bounded cache when it holds the window;
      // otherwise (miss, other epoch, gap) the agent answers as before.
      let value;
      try {
        value = agentRead[1] !== 'local' && capability === 'messages' && input.action === 'changes'
          ? await this.changes(principal, agentRead[1], input)
          : await this.agentRequest(principal, agentRead[1], capability, input);
      } catch (error) {
        if (!authorized()) throw Object.assign(Error('Authentication required'), { status: 401 });
        if (error?.status) throw error;
        const failure = describeAgentReadFailure(error);
        json(res, failure.status, { error: failure.error });
        return true;
      }
      if (!authorized()) throw Object.assign(Error('Authentication required'), { status: 401 });
      // HEAD currently performs the same authorized read. A push-maintained
      // revision will replace this computation, not hide periodic upstream work.
      const { createHash } = await import('node:crypto');
      const etag = '"' + createHash('sha256').update(JSON.stringify(value)).digest('hex') + '"';
      res.setHeader('ETag', etag);
      // Closed history pages (explicit `before` cursor, declared immutable by the
      // agent) have a stable ETag. The browser may keep them but must revalidate
      // every use (`no-cache`), so session expiry and revoked access always apply;
      // an unchanged page then costs a 304 without body. Everything else no-store.
      if (capability === 'messages' && input.action === 'read' && typeof input.before === 'string' && input.before && value?.immutable === true) {
        res.setHeader('Cache-Control', 'private, no-cache'); res.setHeader('Vary', 'Cookie');
      }
      if (req.headers['if-none-match'] === etag) { res.writeHead(304); res.end(); }
      else if (req.method === 'HEAD') { res.writeHead(200); res.end(); }
      else json(res, 200, value);
      return true;
    }
    const agentRequest = /^\/agents\/([^/]+)\/request$/.exec(route);
    if (req.method === 'POST' && agentRequest) {
      const input = await body(req);
      // POST fallback of the WebSocket command channel: with an opId it shares
      // the same ledger. Requests without opId keep the previous behavior.
      if (input.opId !== undefined) {
        const asyncChat = input.admitChat === true && input.capability === 'messages' && input.input?.action === 'send';
        let acknowledge;
        const admission = asyncChat && new Promise(resolve => { acknowledge = () => resolve({ admitted: true }); });
        const work = this.command(principal, { opId: input.opId, agentId: agentRequest[1], capability: input.capability, input: input.input }, acknowledge);
        if (asyncChat) {
          this.#deliveries.add(work);
          const done = () => this.#deliveries.delete(work);
          work.then(done, done);
        }
        const outcome = await (asyncChat ? Promise.race([admission, work]) : work);
        if (outcome.admitted) { json(res, 202, { admitted: true, opId: input.opId }); return true; }
        if (outcome.ok) { res.setHeader('X-Hayate-Op-Duplicate', outcome.duplicate ? '1' : '0'); json(res, 200, outcome.result); }
        else json(res, outcome.status ?? 502, { error: outcome.error, ...(outcome.executed !== undefined ? { executed: outcome.executed } : {}) });
        return true;
      }
      if(input.input?.action==='work-control')throw Object.assign(Error('Use the command channel with a stable opId'),{status:400});
      if (isHermesMcpOwnerRequest(input.input) && !operatorAuthenticated()) {
        throw Object.assign(Error('Authenticated operator session required for Hermes MCP owner controls'), { status: 401 });
      }
      if (isAccountSetup(input.capability, input.input) && !operatorAuthenticated()) {
        throw Object.assign(Error('Authenticated operator session required for account setup'), { status: 401 });
      }
      try { json(res, 200, await this.agentRequest(principal, agentRequest[1], input.capability, input.input)); }
      catch (error) { if (error?.status) throw error; const failure = describeAgentFailure(error); json(res, failure.status, { error: failure.error }); }
      return true;
    }
    if (route === '/chat-outbox' || route.startsWith('/chat-outbox/')) {
      const item = /^\/chat-outbox\/([^/]+)(\/retry)?$/.exec(route);
      if (req.method === 'POST' && route === '/chat-outbox') {
        let result;
        try { result = await this.outbox.enqueue(principal, await body(req)); }
        catch (error) {
          // The one refusal a client may answer with a live send: proven nothing is queued under this id.
          if (error?.code === DURABLE_CHAT_UNSUPPORTED && error.queued === false) { json(res, 409, { error: error.message, code: DURABLE_CHAT_UNSUPPORTED, queued: false }); return true; }
          throw error;
        }
        res.setHeader('X-Hayate-Op-Duplicate', result.duplicate ? '1' : '0');
        json(res, 202, { duplicate: result.duplicate, message: result.entry }); return true;
      }
      if (req.method === 'GET' && route === '/chat-outbox') {
        const agentId = url.searchParams.get('agentId') ?? undefined, streamId = url.searchParams.get('streamId') ?? undefined;
        json(res, 200, { messages: await this.outbox.list(principal, { agentId, streamId, limit: Number(url.searchParams.get('limit') ?? 100) || 100 }) }); return true;
      }
      if (!item || !MESSAGE_ID.test(item[1])) throw Object.assign(Error('Chat outbox route not found'), { status: 404 });
      if (req.method === 'GET' && !item[2]) {
        const message = await this.outbox.status(principal, item[1]);
        if (!message) throw Object.assign(Error('Unknown chat message'), { status: 404 });
        json(res, 200, message); return true;
      }
      if (req.method === 'POST' && item[2]) { await body(req); json(res, 202, await this.outbox.retry(principal, item[1])); return true; }
      throw Object.assign(Error('Method not allowed'), { status: 405 });
    }
    const operation = /^\/operations\/([A-Za-z0-9_-]{16,64})$/.exec(route);
    if (req.method === 'GET' && operation) { json(res, 200, await this.ledger.status(principal, operation[1])); return true; }
    const dashboard = /^\/projects\/([^/]+)\/agents$/.exec(route);
    if (req.method === 'GET' && dashboard) {
      const project = this.service('workspaces').snapshot(principal).projects.find(project => project.id === dashboard[1]);
      if (!project) throw Object.assign(Error('Project not found'), { status: 404 });
      const cancellation = new AbortController();
      const close = () => cancellation.abort(); res.once('close', close);
      try { json(res, 200, await this.service('agent-hub').projectDashboard(principal, project.id, cancellation.signal)); }
      finally { res.removeListener('close', close); }
      return true;
    }
    const projectSync = /^\/projects\/([^/]+)\/sync$/.exec(route);
    if (req.method === 'POST' && projectSync) {
      await body(req);
      const project = this.service('workspaces').snapshot(principal).projects.find(project => project.id === projectSync[1]);
      if (!project) throw Object.assign(Error('Project not found'), { status: 404 });
      json(res, 200, { results: await this.service('agent-hub').syncProject(principal, { id: project.id, title: project.title, settings: project.settings }) }); return true;
    }
    const match = /^\/(projects|streams)\/([^/]+)(?:\/(messages|convert|fork|rewind|react|media|image))?$/.exec(route);
    if (req.method === 'GET' && match?.[1] === 'streams' && match[3] === 'image') {
      const index = Number(url.searchParams.get('index')), offset = Number(url.searchParams.get('offset') ?? 0), messageId = url.searchParams.get('message') ?? '';
      if (!messageId || messageId.length > 200 || !Number.isInteger(index) || !Number.isInteger(offset)) throw Object.assign(Error('Invalid image request'), { status: 400 });
      json(res, 200, await this.service('workspaces').imageChunk(principal, match[2], messageId, index, offset)); return true;
    }
    // This agent's OWN dashboard: what the agent does in a chat (neutral `work-list-v1`) and what one step asked and answered
    // (`work-step-v1`) - the same records a relayed agent answers over the link. Read-only, same owner scope as the chat.
    const dispatchAnswer = /^\/streams\/([^/]+)\/dispatch-answer$/.exec(route);
    if(req.method==='POST' && dispatchAnswer){
      if(!this.localAgent || principal!=='operator')throw Object.assign(Error('Operator required'),{status:403});
      const service=this.service('workspaces'),value=await body(req);
      if(typeof service.answerDispatch!=='function')throw Object.assign(Error('Questions unavailable'),{status:409});
      json(res,200,await service.answerDispatch(principal,dispatchAnswer[1],value.dispatchId,value.ref,value.text,value.interaction));return true;
    }
    const localWork = /^\/streams\/([^/]+)\/(work|work-step)$/.exec(route);
    if (req.method === 'GET' && localWork) {
      if (!this.localAgent) throw Object.assign(Error('No local execution host; use a registered agent'), { status: 409 });
      const service = this.service('workspaces');
      if (localWork[2] === 'work') {
        if (typeof service.work !== 'function') throw Object.assign(Error('Work list not available'), { status: 409 });
        json(res, 200, service.work(principal, localWork[1],{operatorQuestions:principal==='operator'})); return true;
      }
      const run = url.searchParams.get('run') ?? '', call = url.searchParams.get('call') ?? '';
      const step = run.length <= 60 && call.length <= 80 && typeof service.step === 'function' ? service.step(principal, localWork[1], run, call) : undefined;
      if (!step) throw Object.assign(Error('Step not found'), { status: 404 });
      json(res, 200, step); return true;
    }
    // This agent's OWN dashboard: the same controls as a relayed agent (`order-control-v1`, `orders-list-v1`, `turn-control-v1`, `session-model-v1`).
    // They act as the operator (like the chat's own /stop, /orders, /model) and refuse what the service refuses.
    if (route === '/orders' && req.method === 'GET') {
      if (!this.localAgent) throw Object.assign(Error('No local execution host; use a registered agent'), { status: 409 });
      const service = this.service('workspaces'); if (typeof service.allOrders !== 'function') throw Object.assign(Error('Orders not available'), { status: 409 });
      json(res, 200, service.allOrders(principal)); return true;
    }
    const control = /^\/streams\/([^/]+)\/(stop|orders\/[^/]+|models|model)$/.exec(route);
    if (control && ['GET', 'POST'].includes(req.method)) {
      const [, streamId, what] = control, readOnly = what === 'models';
      if (readOnly !== (req.method === 'GET')) throw Object.assign(Error('Method not allowed'), { status: 405 });
      if (!this.localAgent) throw Object.assign(Error('No local execution host; use a registered agent'), { status: 409 });
      const service = this.service('workspaces'); const need = { stop: 'stopTurn', models: 'models', model: 'chooseModel' }[what] ?? 'controlOrder';
      if (typeof service[need] !== 'function' || (['models', 'model'].includes(what) && !service.hostModels)) throw Object.assign(Error('Not available on this agent'), { status: 409 });
      if (what === 'stop') { json(res, 200, await service.stopTurn(principal, streamId)); return true; }
      if (what === 'models') { json(res, 200, await service.models(principal, streamId)); return true; }
      const value = await body(req);
      if (what === 'model') {
        const text = item => item === undefined || typeof item === 'string' && item.length <= 200;
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['model', 'thinking'].includes(key)) || !text(value.model) || !text(value.thinking)) throw Object.assign(Error('Invalid model choice'), { status: 400 });
        json(res, 200, await service.chooseModel(principal, streamId, { model: value.model, thinking: value.thinking })); return true;
      }
      const orderId = decodeURIComponent(what.slice('orders/'.length));
      if (!value || typeof value.op !== 'string' || !['start', 'stop', 'done'].includes(value.op)) throw Object.assign(Error('Invalid order action'), { status: 400 });
      json(res, 200, await service.controlOrder(principal, streamId, orderId, value.op)); return true;
    }
    if (req.method === 'GET' && match?.[1] === 'streams' && !match[3]) {
      json(res, 200, this.service('workspaces').stream(principal, match[2])); return true;
    }
    if (req.method === 'POST' && route === '/projects') { json(res, 201, await this.service('workspaces').createProject(principal, await body(req))); return true; }
    if (req.method === 'POST' && route === '/streams') { json(res, 201, await this.service('workspaces').createStream(principal, await body(req))); return true; }
    if (req.method === 'POST' && match) {
      const service = this.service('workspaces'); const value = await body(req);
      if (match[1] === 'streams' && match[3] === 'media') json(res, 200, await service.uploadMedia(principal, match[2], value));
      else if (match[1] === 'streams' && match[3] === 'messages') json(res, 202, await service.submit(principal, match[2], value));
      else if (match[1] === 'streams' && match[3] === 'fork') json(res, 201, await service.forkStream(principal, match[2], value));
      else if (match[1] === 'streams' && match[3] === 'rewind') json(res, 200, await service.rewindStream(principal, match[2], value));
      else if (match[1] === 'streams' && match[3] === 'react') json(res, 200, await service.reactToMessage(principal, match[2], value));
      else if (match[1] === 'streams' && match[3] === 'convert') json(res, 201, await service.convert(principal, match[2]));
      else if (!match[3]) { await service.update(principal, match[1] === 'projects' ? 'project' : 'stream', match[2], value); json(res, 200, { ok: true }); }
      else throw Object.assign(Error('Not found'), { status: 404 });
      return true;
    }
    if (req.method === 'POST' && route === '/settings') { await this.service('workspaces').update(principal, 'global', null, await body(req)); json(res, 200, { ok: true }); return true; }
    if (route === '/credentials') {
      const vault = this.service('credentials');
      if (req.method === 'GET') json(res, 200, { entries: vault.list(principal) });
      else if (req.method === 'POST') json(res, 201, await vault.put(principal, await body(req)));
      else return false;
      return true;
    }
    if (route.startsWith('/credentials/') && req.method === 'DELETE') { await this.service('credentials').remove(principal, route.slice('/credentials/'.length)); json(res, 200, { ok: true }); return true; }
    if (route === '/agents') {
      const hub = this.service('agent-hub');
      if (req.method === 'GET') {
        let relay; try { relay = this.service('agent-link-relay'); } catch { /* Optional transport. */ }
        // Served from hub/relay state only: an offline agent is listed without being contacted.
        // `connected` only for approved outbound WSS entries of this owner; others stay unprojected.
        const durable = this.outbox.durable && this.outbox.state === 'ready';
        const agents = hub.list(principal).map(agent => {
          if (agent.adapter !== 'hayate-wss' || agent.authorizationRevoked) return agent;
          const status = typeof relay?.rosterStatus === 'function' ? relay.rosterStatus(principal, agent.endpoint) : undefined;
          const features = status ? status.features : relay?.rosterFeatures ? relay.rosterFeatures(principal, agent.endpoint) : undefined;
          if (!features) return agent;
          return { ...agent, features: durable ? features : features.filter(feature => feature !== 'durable-chat-v1'), ...(status ? { connected: status.connected } : {}) };
        });
        json(res, 200, { agents, adapters: hub.adapters(), features: ['agent-presentation', 'connection-check'] });
      }
      else if (req.method === 'POST') json(res, 201, await hub.connect(principal, await body(req)));
      else return false;
      return true;
    }
    const agentAction = /^\/agents\/([a-f0-9-]{36})(?:\/(check))?$/.exec(route);
    if (req.method === 'POST' && agentAction) {
      const hub = this.service('agent-hub'); const input = await body(req);
      if (agentAction[2] === 'check') json(res, 200, await hub.check(principal, agentAction[1]));
      else { await hub.update(principal, agentAction[1], input); json(res, 200, { agent: hub.list(principal).find(a => a.id === agentAction[1]) }); }
      return true;
    }
    if (req.method === 'POST' && route === '/pairing') {
      await body(req);
      const link = this.service('agent-link');
      const issued = await this.service('agent-hub').issueCode(principal, { name: 'Agent', capabilities: ['projects', 'streams', 'messages', 'activity'] });
      json(res, 201, { ...issued, endpoint: link.origin }); return true;
    }
    if (route.startsWith('/agents/') && req.method === 'DELETE') { const agentId = route.slice('/agents/'.length); this.cache.dropAgent(principal, agentId); await this.service('agent-hub').remove(principal, agentId); this.cache.dropAgent(principal, agentId); await this.readModel?.sweep(); json(res, 200, { ok: true }); return true; }
    throw Object.assign(Error('Workspace route not found'), { status: 404 });
  }
  /** Stored read model (served from WorkspaceStorage only, never contacts an agent). Principal-scoped like every agent route. */
  async stored(principal, route, url) {
    if (!this.readModel) throw Object.assign(Error('Workspace storage is not enabled'), { status: 409 });
    if (route === '/stored/agents') return { agents: await this.readModel.agents(principal) };
    const match = /^\/stored\/agents\/([^/]+)(\/messages)?$/.exec(route);
    if (!match || !AGENT_ID.test(match[1])) throw Object.assign(Error('Workspace route not found'), { status: 404 });
    if (!match[2]) return this.readModel.snapshot(principal, match[1]);
    const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)) throw Object.assign(Error('limit must be between 1 and 200'), { status: 400 });
    return this.readModel.messages(principal, match[1], url.searchParams.get('streamId') ?? '', { before: url.searchParams.get('before') || undefined, limit });
  }
  prune() { for (const subscription of this.#events) if (!subscription.authorized()) subscription.res.end(); }
  stop() { for (const subscription of this.#events) { subscription.stop(); subscription.res.end(); } this.#events.clear(); }
}
