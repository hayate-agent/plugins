// Headless access of ONE central WebUI backend to the agents of its operator, for exactly three Work Items uses:
//   GET  /api/work-items-machine/v1/agents               roster (id, name, the two Work Items features; no chats)
//   POST /api/work-items-machine/v1/agents/<id>/connect     native enrollment (AgentLink `work-items-central`)
//   POST /api/work-items-machine/v1/agents/<id>/install     fixed enrollment instructions for older agents
//   POST /api/work-items-machine/v1/agents/<id>/assignment one assignment notification (no caller-supplied prompt)
// The grant is its own credential (never the operator cookie, never an agent's Work Items MCP token), issued per
// WebUI by the signed-in operator, bound to that WebUI's origin and Work Items connection, and revocable on its own:
//   GET/POST /api/workspace/work-items/machine-grants    DELETE /api/workspace/work-items/machine-grants/<id>
// It reaches no workspace, project, shell or other agent route: every other route ignores it, and these routes
// refuse browser credentials. A chat is created by the target from a hashed key bound to the grant's connection, and
// the message goes only into that chat, so the grant can never write into an existing operator chat.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Store } from '../shared/store.mjs';

export const MACHINE_PREFIX = '/api/work-items-machine/v1';
export const GRANTS_PATH = '/api/workspace/work-items/machine-grants';
const TITLES = { install: 'Connect Work Items', assignment: 'Work Items assignment' };
const PROBED = ['assignment-state-v2','work-items-central-v1', 'async-chat-create-v1'];
const CONNECTION = /^webui-[0-9a-f]{16}$/, AGENT = /^[A-Za-z0-9_-]{1,128}$/;
const ENROLLMENT_CODE = /^[A-Za-z0-9_-]{32}$/;
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_GRANTS = 256;
const sha = value => createHash('sha256').update(value).digest('hex');
const fail = (status, message) => Object.assign(Error(message), { status });

/** A stable UUID (v4 layout, which AgentLink requires for stream-create keys): the same mapping as the dashboard's
 * `stableUuid(key, salt)` (SHA-256 of `${salt}\n${key}`), so browser and server deliveries meet in one chat/message. */
export function stableUuid(key, salt) {
  const bytes = createHash('sha256').update(`${salt}\n${key}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function webuiOrigin(value) {
  let url; try { url = new URL(value); } catch { throw fail(400, 'Invalid WebUI origin'); }
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (!(url.protocol === 'https:' || url.protocol === 'http:' && local) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw fail(400, 'Use the canonical WebUI origin (HTTPS, or HTTP on loopback)');
  return url.origin;
}

function exactFields(input, allowed) {
  if (Object.keys(input).some(key => !allowed.includes(key))) throw fail(400, 'Unexpected Work Items operation field');
}

function installMessage(grant, code) {
  const name = `work-items-${grant.connection}`;
  return `Connect this agent to central Work Items (${grant.connection}).

1. On Hayate, ensure the native work-items plugin is installed and active; enable MCP if needed.
2. Exchange the single-use invitation with POST ${grant.origin}/api/work-items/v1/enroll and JSON {"code":"${code}"}. Never echo the invitation or the returned token.
3. Register the server ${name} at ${grant.origin}/api/work-items/v1/mcp using the returned token in the Authorization Bearer header. Keep other servers unchanged and store the token as an MCP credential. Hayate and PI use the agent directory's mcp.json (Hayate: direct exposure); Hermes uses its profile's mcp_servers.
4. Check list_providers on the new server. Report only "Work Items connected" or the error, without credentials.`;
}

function assignmentMessage(connection, ref) {
  return `New Work Items assignment in ${connection}: ${ref}.

Read this task using the Work Items get_task operation (native connection ${connection} or MCP server work-items-${connection}). If it is assigned to you, work on it and update it via Work Items. If it is no longer assigned to you or cannot be read, report that without acting on it.`;
}

const reasons = new Set(['order_unresolved','order_closed','order_missing','generation_mismatch','binding_uncertain','binding_revoked',
  'manual_stop','effects_unknown','dependency','backoff','capacity','expired','parent_active','question','unavailable','technical_blocker']);
// Closed projection: don't forward any model output, call/turn IDs, account names or errors.
export function assignmentProjection(state) {
  const counts=Object.fromEntries(['running','ready','paused','blocked','completed','cancelled'].map(k=>[k,state.counts?.[k]]));
  const {questions,held,assessments,answered,direct:d}=state;
  if (![...Object.values(counts),questions,held,assessments,answered].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=64) ||
      !Array.isArray(state.reasons) || state.reasons.length>reasons.size || !state.reasons.every(r=>reasons.has(r))) return;
  const result={version:2,counts,questions,held,assessments,answered,reasons:state.reasons};
  if (d!==undefined) {
    if (!['running','result','failed','interrupted','unavailable','stopped'].includes(d?.state) || !['clear','unknown'].includes(d.effects)) return;
    result.direct={state:d.state,effects:d.effects,...(d.recovered===true ? {recovered:true} : {}),
      ...(['verified','wrong_account','missing_right','wrong_connector','unknown'].includes(d.capability) ? {capability:d.capability} : {})};
  }
  return result;
}

export class WorkItemsMachine {
  #store; #hub; #file;
  /** @param file grant store  @param hub () => AgentHub or undefined */
  constructor({ file, hub }) { this.#file = file; this.#store = new Store(file, { version: 1, grants: [] }); this.#hub = hub; }
  /** (Re)opens from disk; a channel restarted after stop() gets a fresh store. */
  open() { this.#store = new Store(this.#file, { version: 1, grants: [] }); return this.#store.load(); }
  stop() { return this.#store.stop(); }
  list(owner) { return this.#store.read().grants.filter(g => g.owner === owner).map(({ digest: _digest, ...grant }) => grant); }
  async issue(owner, { label, origin, connection } = {}) {
    if (typeof owner !== 'string' || !owner) throw fail(401, 'Operator required');
    if (typeof label !== 'string' || !label.trim() || label.length > 160) throw fail(400, 'Name the WebUI (label)');
    if (typeof connection !== 'string' || !CONNECTION.test(connection)) throw fail(400, 'Invalid Work Items connection of the WebUI');
    const token = randomBytes(32).toString('base64url');
    const grant = { id: randomUUID(), owner, label: label.trim(), origin: webuiOrigin(origin), connection, digest: sha(token), createdAt: Date.now(), revokedAt: null };
    await this.#store.change(data => {
      if (data.grants.some(g => g.owner === owner && !g.revokedAt && g.connection === connection)) throw fail(409, 'This WebUI already has an active Work Items grant; revoke it first');
      if (data.grants.length >= MAX_GRANTS) throw fail(409, 'Too many Work Items grants; remove revoked ones first');
      data.grants.push(grant);
    });
    const { digest: _digest, ...view } = grant;
    return { ...view, token }; // shown once; only the digest is stored
  }
  async revoke(owner, id) {
    await this.#store.change(data => {
      const grant = data.grants.find(g => g.owner === owner && g.id === id);
      if (!grant) throw fail(404, 'Work Items grant not found');
      grant.revokedAt ??= Date.now();
    });
  }
  /** Authorization: Bearer <grant token> -> active grant, else undefined. Checked on every request. */
  authenticate(header) {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(typeof header === 'string' ? header : '')?.[1];
    if (!token) return undefined;
    const digest = sha(token);
    return this.#store.read().grants.find(g => !g.revokedAt && g.digest === digest);
  }

  /** Operator routes (the caller has already required the operator session). */
  async handleOperator(req, res, url, { principal, body, json }) {
    const route = url.pathname.slice(GRANTS_PATH.length);
    if (route === '' && req.method === 'GET') return json(res, 200, { grants: this.list(principal) });
    if (route === '' && req.method === 'POST') return json(res, 201, await this.issue(principal, await body(req)));
    const one = /^\/([0-9a-f-]{36})$/.exec(route);
    if (one && req.method === 'DELETE') { await this.revoke(principal, one[1]); return json(res, 200, { revoked: true }); }
    throw fail(404, 'Not found');
  }

  /** Machine routes (no Origin, cookie or Sec-Fetch-Site; the caller has already refused those). */
  async handle(req, res, url, { body, json }) {
    const grant = this.authenticate(req.headers.authorization);
    if (!grant) throw fail(401, 'Unknown or revoked Work Items machine grant');
    const hub = this.#hub();
    if (!hub) throw fail(404, 'Agent hub unavailable');
    const route = url.pathname.slice(MACHINE_PREFIX.length);
    const call = async (agentId, capability, input, timeout = 20000) => {
      try { return await hub.request(grant.owner, agentId, capability, input, AbortSignal.timeout(timeout)); }
      catch (error) {
        if (/capability unavailable/i.test(error?.message ?? '')) throw fail(404, 'Agent or capability unavailable');
        throw fail(502, 'The agent did not accept the request; the outcome may be unknown, retry with the same key');
      }
    };
    if (route === '/agents') {
      if (req.method !== 'GET') throw fail(405, 'Method not allowed');
      // Only what the WebUI needs to decide first setup: the agent, and whether it announces the connector path.
      // features null = could not be read now (the WebUI keeps what it knew and skips setup for that agent).
      const agents = hub.list(grant.owner); const out = new Array(agents.length); let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, agents.length) }, async () => {
        while (next < agents.length) {
          const index = next++, agent = agents[index];
          let features = [];
          if (agent.capabilities?.includes('streams')) {
            try { const answer = await hub.request(grant.owner, agent.id, 'streams', { action: 'list' }, AbortSignal.timeout(5000)); features = Array.isArray(answer?.features) ? answer.features.filter(f => PROBED.includes(f)) : []; }
            catch { features = null; }
          }
          out[index] = { id: agent.id, name: agent.name, features };
        }
      }));
      return json(res, 200, { connection: grant.connection, agents: out });
    }
    const action = /^\/agents\/([^/]+)\/(connect|install|assignment|settled)$/.exec(route);
    if (!action) throw fail(404, 'Not found');
    if (req.method !== 'POST') throw fail(405, 'Method not allowed');
    const [, agentId, operation] = action;
    if (!AGENT.test(agentId)) throw fail(400, 'Invalid agent');
    const input = await body(req);
    const requireActive = () => {
      if (this.authenticate(req.headers.authorization)?.id !== grant.id) throw fail(401, 'Unknown or revoked Work Items machine grant');
    };
    requireActive();
    if (operation === 'settled') {
      exactFields(input, ['eventId','streamId','assignmentState']);
      if (!Number.isSafeInteger(input.eventId) || input.eventId < 1 || typeof input.streamId !== 'string' || !TASK_ID.test(input.streamId)) throw fail(400,'Invalid assignment receipt');
      if (!hub.list(grant.owner).some(a => a.id === agentId)) throw fail(404,'Agent not found');
      const key = `wi-assign-${grant.connection}-${agentId}-${input.eventId}`;
      const stream = await call(agentId,'messages',{action:'read',streamId:input.streamId});
      requireActive();
      // workspace.page spreads the stream metadata at top level; messages are paged.
      if (stream?.creationKey !== stableUuid(key,'chat')) return json(res,200,{settled:false});
      const settled=!stream.busy && !stream.activity && ['completed','failed','interrupted'].includes(stream.phase);
      if (!settled && ![1,2].includes(input.assignmentState)) return json(res,200,{settled:false});
      const receipt=await call(agentId,'messages',{action:'submission-status',streamId:input.streamId,id:stableUuid(key,'message'),...([1,2].includes(input.assignmentState)?{assignmentState:input.assignmentState}:{})});
      requireActive();
      if(receipt?.status!=='accepted')return json(res,200,{settled:false});
      const state=receipt.assignmentState;
      if(input.assignmentState===2 && state?.version===2){
        const projection = assignmentProjection(state);
        return json(res,200,projection ? {settled,assignmentState:projection} : {settled:false});
      }
      if(input.assignmentState===1 && state?.version===1){
        const counts=Object.fromEntries(['running','ready','paused','blocked','completed','cancelled'].map(k=>[k,state.counts?.[k]]));
        const {questions,held,assessments}=state;
        if([...Object.values(counts),questions,held,assessments].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=64))
          return json(res,200,{settled,assignmentState:{version:1,counts,questions,held,assessments}});
      }
      return json(res,200,{settled});
    }
    if (operation === 'connect') {
      exactFields(input, ['connection', 'endpoint', 'code']);
      if (input.connection !== grant.connection) throw fail(403, 'Foreign Work Items connection');
      if (input.endpoint !== `${grant.origin}/api/work-items/v1/enroll`) throw fail(403, 'Enrollment endpoint is not this WebUI');
      if (typeof input.code !== 'string' || !ENROLLMENT_CODE.test(input.code)) throw fail(400, 'Invalid enrollment code');
      if (!hub.list(grant.owner).some(a => a.id === agentId)) throw fail(404, 'Agent not found');
      const result = await call(agentId, 'messages', { action: 'work-items-central', operation: 'connect', endpoint: input.endpoint, code: input.code, connection: grant.connection }, 60000);
      if (result?.connected !== true || result.connection !== grant.connection) throw fail(502, 'The agent did not confirm Work Items setup');
      return json(res, 200, { status: 'accepted', connected: true, connection: grant.connection });
    }
    let key, text, assignment;
    if (operation === 'install') {
      exactFields(input, ['code', 'day', 'async']);
      if (typeof input.code !== 'string' || !ENROLLMENT_CODE.test(input.code)) throw fail(400, 'Invalid enrollment code');
      if (typeof input.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.day)) throw fail(400, 'Invalid installation day');
      key = `wi-install-${grant.connection}-${agentId}-${input.day}`;
      text = installMessage(grant, input.code);
    } else {
      exactFields(input, ['eventId', 'taskRef', 'async','binding','requirement']);
      if (input.binding !== undefined && input.binding !== 2 || input.requirement !== undefined && input.binding !== 2) throw fail(400,'Invalid binding');
      if (!Number.isSafeInteger(input.eventId) || input.eventId < 1 || typeof input.taskRef !== 'string' || input.taskRef.length > 96) throw fail(400, 'Invalid Work Items assignment');
      const [kind, connection, encoded, ...extra] = input.taskRef.split('.');
      if (kind !== 'task' || !encoded || extra.length || !/^[A-Za-z0-9_-]{48}$/.test(encoded) || !TASK_ID.test(Buffer.from(encoded, 'base64url').toString('utf8'))) throw fail(400, 'Invalid Work Items task reference');
      if (connection !== grant.connection) throw fail(403, 'Foreign Work Items connection');
      key = `wi-assign-${grant.connection}-${agentId}-${input.eventId}`;
      text = assignmentMessage(grant.connection, input.taskRef);
      if (input.binding === 2) {
        const r = input.requirement;
        if (r !== undefined && (!r || r.capability !== 'forgejo.review' || typeof r.account !== 'string' || !/^[A-Za-z0-9_.-]{1,100}$/.test(r.account) ||
            typeof r.repository !== 'string' || !/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r.repository))) throw fail(400,'Invalid review requirement');
        assignment={event:input.eventId,task:input.taskRef,...(r ? {requirement:{capability:r.capability,account:r.account,repository:r.repository}} : {})};
      }
    }
    if (input.async !== undefined && typeof input.async !== 'boolean') throw fail(400, 'Invalid async flag');
    if (!hub.list(grant.owner).some(a => a.id === agentId)) throw fail(404, 'Agent not found');
    // Deliberately derived here: no caller key, title, stream ID or chat text reaches AgentLink.
    const idempotencyKey = stableUuid(key, 'chat'), messageId = stableUuid(key, 'message');
    const stream = await call(agentId, 'streams', { action: 'create', projectId: null, title: TITLES[operation], idempotencyKey, ...(input.async ? { async: true } : {}) });
    if (stream?.status && stream.status !== 'ready') {
      if (stream.status === 'starting' || stream.code === 'preview-busy') return json(res, 202, { status: 'starting', retryAfterMs: Math.min(60000, Math.max(250, Number(stream.retryAfterMs) || 1000)) });
      throw fail(502, 'The agent could not create the chat');
    }
    if (typeof stream?.id !== 'string' || !stream.id) throw fail(502, 'The agent returned no chat');
    requireActive();
    const address = { streamId: stream.id, id: messageId };
    let receipt, sendError;
    try { receipt = await call(agentId, 'messages', { action: 'send', ...address, text, ...(assignment ? {assignment} : {}) }); }
    catch (error) { sendError = error; }
    // Hayate includes the caller's ID in its receipt. Pi and Hermes can omit it, or refuse to replay a
    // send after a lost response. In those cases ask the same target about this exact stream and ID.
    if (receipt?.accepted !== true || receipt.id !== messageId) {
      if (sendError?.status === 404) throw sendError;
      if (receipt?.id !== undefined || receipt?.accepted === false || receipt?.refused) throw fail(502, 'The agent did not confirm receipt of this Work Items message');
      requireActive();
      const status = await call(agentId, 'messages', { action: 'submission-status', ...address, ...(assignment ? {expectedAssignment:assignment} : {}) }, 5000).catch(() => null);
      if (status?.status !== 'accepted') throw sendError ?? fail(502, 'The agent did not confirm receipt of this Work Items message');
    }
    // Accepted = the agent took the message. Whether it acts on it is its answer, observed elsewhere.
    return json(res, 200, { status: 'accepted', streamId: stream.id, messageId });
  }
}
