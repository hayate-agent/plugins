// Work Items machine grant of a central WebUI backend, end to end over the real stack: TLS WebUI channel -> AgentHub ->
// HayateAdapter -> loopback AgentLink target (paired, no Work Items enrollment) whose runtime writes its own answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:https';
import { tlsFixture } from './tls-fixture.mjs';
import { setup } from '../../agent-link/test/fixture.mjs';
import { stableUuid, assignmentProjection } from '../work-items-machine.mjs';

const CONNECTION_A = 'webui-0123456789abcdef', CONNECTION_B = 'webui-fedcba9876543210';
async function until(fn, ms = 8000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw Error('deadline'); await new Promise(r => setTimeout(r, 25)); } }

async function stack(t) {
  const peers = await setup(t);
  peers.config.shareStandalone = true; // the target accepts new standalone chats (projectId null) from its paired central
  const issued = await peers.target.issueCode('operator', { name: 'Target', capabilities: ['projects', 'streams', 'messages', 'activity'] });
  const agent = await peers.central.connect('operator', { adapter: 'hayate', endpoint: peers.origin, code: issued.code, name: 'Loopback target', color: '#112233' });
  const f = await tlsFixture({ extraServices: { 'agent-hub': { version: 1, implementation: peers.central } } }); t.after(() => f.stop());
  const login = await f.call('/api/auth/login', { method: 'POST', body: { username: 'admin', password: f.password } });
  const Cookie = login.headers['set-cookie'][0].split(';')[0];
  const operator = (route, { method = 'GET', body } = {}) => f.call(route, { method, body, headers: { Cookie, ...(method === 'GET' ? {} : { Origin: f.origin, 'X-Hayate-WebUI': '1' }) } });
  // A machine request: Bearer only, no Origin, cookie or Sec-Fetch-Site (what the WebUI backend sends).
  const machine = (route, { method = 'GET', token, body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = request(f.origin + route, { method, rejectUnauthorized: false, family: 4, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => { const text = Buffer.concat(chunks).toString(); let json; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, json, text }); });
    }); req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  return { peers, agent, f, operator, machine };
}

test('machine grant: per-WebUI issue, roster, chat accepted vs the target\'s own answer, stable ids, isolation and revocation', async t => {
  const { peers, agent, operator, machine } = await stack(t);
  // Issued only by the signed-in operator; the token is shown once and never listed.
  assert.equal((await machine('/api/workspace/work-items/machine-grants', { method: 'POST', body: { label: 'A', origin: 'https://a.example', connection: CONNECTION_A } })).status, 403);
  const issuedA = await operator('/api/workspace/work-items/machine-grants', { method: 'POST', body: { label: 'WebUI A', origin: 'https://a.example', connection: CONNECTION_A } });
  assert.equal(issuedA.status, 201, issuedA.text); const grantA = JSON.parse(issuedA.text);
  assert.match(grantA.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal((await operator('/api/workspace/work-items/machine-grants', { method: 'POST', body: { label: 'again', origin: 'https://a.example', connection: CONNECTION_A } })).status, 409);
  const grantB = JSON.parse((await operator('/api/workspace/work-items/machine-grants', { method: 'POST', body: { label: 'WebUI B', origin: 'https://b.example', connection: CONNECTION_B } })).text);
  const listed = await operator('/api/workspace/work-items/machine-grants');
  assert.ok(!listed.text.includes(grantA.token) && !listed.text.includes('digest'));
  assert.deepEqual(JSON.parse(listed.text).grants.map(g => [g.connection, g.revokedAt]), [[CONNECTION_A, null], [CONNECTION_B, null]]);

  // Roster: the operator's agents with the Work Items features they announce; no chats or projects.
  const roster = await machine('/api/work-items-machine/v1/agents', { token: grantA.token });
  assert.equal(roster.status, 200, roster.text);
  assert.deepEqual(roster.json, { connection: CONNECTION_A, agents: [{ id: agent.id, name: 'Loopback target', features: [] }] });

  // Auth isolation: the grant is nothing but this path. Browser routes, workspace, agent reads/requests, preferences: refused.
  for (const route of ['/api/workspace/agents', `/api/workspace/agents/${agent.id}/read?capability=streams`, '/api/preferences', '/api/state', '/api/workspace', '/api/workspace/work-items/machine-grants']) {
    const answer = await machine(route, { token: grantA.token });
    assert.ok([401, 403].includes(answer.status), `${route}: ${answer.status}`);
  }
  assert.equal((await machine(`/api/workspace/agents/${agent.id}/request`, { method: 'POST', token: grantA.token, body: { capability: 'streams', input: { action: 'list' } } })).status, 403);
  // The machine routes accept no browser credentials: not the operator cookie, not an Origin, not alone and not with the grant.
  assert.equal((await machine('/api/work-items-machine/v1/agents')).status, 401);
  assert.equal((await operator('/api/work-items-machine/v1/agents')).status, 403);
  assert.equal((await machine('/api/work-items-machine/v1/agents', { token: grantA.token, headers: { Cookie: 'hayate_session=x' } })).status, 403);
  assert.equal((await machine('/api/work-items-machine/v1/agents', { token: grantA.token, headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 403);
  assert.equal((await machine('/api/work-items-machine/v1/agents', { token: 'x'.repeat(43) })).status, 401);
  // Only the three uses, bound to this WebUI: unknown actions, other agents, foreign keys/endpoints are refused.
  assert.equal((await machine(`/api/work-items-machine/v1/agents/${agent.id}/read`, { method: 'POST', token: grantA.token, body: {} })).status, 404);
  const route = `/api/work-items-machine/v1/agents/${agent.id}/assignment`;
  const taskId = Buffer.from('10000000-0000-4000-8000-000000000001').toString('base64url');
  const taskRef = `task.${CONNECTION_A}.${taskId}`;
  const payload = { eventId: 7, taskRef };
  const key = `wi-assign-${CONNECTION_A}-${agent.id}-7`;
  const calls = [];
  const request = peers.central.request.bind(peers.central);
  peers.central.request = (...args) => { calls.push(args.slice(1, 4)); return request(...args); };
  const legacy = { kind: 'assignment', key, text: `Caller text with ${CONNECTION_A}` };
  assert.equal((await machine(`/api/work-items-machine/v1/agents/${agent.id}/chat`, { method: 'POST', token: grantA.token, body: legacy })).status, 404);
  assert.equal((await machine(route, { method: 'POST', token: grantA.token, body: legacy })).status, 400);
  assert.equal((await machine(route, { method: 'POST', token: grantA.token, body: { ...payload, text: legacy.text } })).status, 400);
  assert.equal((await machine(route, { method: 'POST', token: grantA.token, body: { ...payload, taskRef: `${taskRef}\nextra instructions` } })).status, 400);
  assert.equal((await machine('/api/work-items-machine/v1/agents/nobody/assignment', { method: 'POST', token: grantA.token, body: payload })).status, 404);
  assert.equal((await machine(route, { method: 'POST', token: grantB.token, body: payload })).status, 403);
  assert.equal((await machine(`/api/work-items-machine/v1/agents/${agent.id}/connect`, { method: 'POST', token: grantA.token, body: { endpoint: 'https://b.example/api/work-items/v1/enroll', code: 'c'.repeat(32), connection: CONNECTION_A } })).status, 403);
  assert.deepEqual(calls, [], 'invalid requests never invoke AgentHub');
  assert.equal(peers.received.length, 0);

  // Delivery: accepted by the target (receipt) is not its answer; the answer arrives afterwards in that chat.
  const sent = await machine(route, { method: 'POST', token: grantA.token, body: payload });
  assert.equal(sent.status, 200, sent.text);
  assert.deepEqual(Object.keys(sent.json).sort(), ['messageId', 'status', 'streamId']); assert.equal(sent.json.status, 'accepted');
  assert.equal(sent.json.messageId, stableUuid(key, 'message'));
  await until(() => peers.received.length === 1);
  const text = peers.received[0].text;
  assert.ok(text.startsWith(`New Work Items assignment in ${CONNECTION_A}: ${taskRef}.\n`));
  assert.ok(text.includes('If it is assigned to you') && !text.includes(legacy.text));
  const answered = await until(async () => { const page = await peers.central.request('operator', agent.id, 'messages', { action: 'read', streamId: sent.json.streamId }); return page.messages.some(m => m.text === 'Remote answer') && page; });
  const settled=eventId=>machine(route.replace('/assignment','/settled'),{method:'POST',token:grantA.token,body:{eventId,streamId:sent.json.streamId}});
  assert.deepEqual((await settled(payload.eventId)).json,{settled:true});
  assert.deepEqual((await settled(payload.eventId+10)).json,{settled:false});
  const state={version:1,counts:{running:0,ready:0,paused:1,blocked:2,completed:0,cancelled:0},questions:1,held:0,assessments:0};
  peers.workspace.orders={assignmentState:(parent,id)=>{
    assert.equal(parent,'plugin:workspaces:'+sent.json.streamId);assert.equal(id,sent.json.messageId);
    return {...state,private:'never relay'};
  }};
  const probe=eventId=>machine(route.replace('/assignment','/settled'),{method:'POST',token:grantA.token,body:{eventId,streamId:sent.json.streamId,assignmentState:1}});
  assert.deepEqual((await probe(payload.eventId)).json,{settled:true,assignmentState:state});
  assert.deepEqual((await probe(payload.eventId+1)).json,{settled:false});
  delete peers.workspace.orders;
  assert.deepEqual(answered.messages.filter(m => m.text === text || m.text === 'Remote answer').map(m => m.text), [text, 'Remote answer']);

  // Lost answer -> retry with the same key: the same chat and message, nothing delivered twice.
  const again = await machine(route, { method: 'POST', token: grantA.token, body: payload });
  assert.equal(again.status, 200, again.text); assert.deepEqual(again.json, sent.json);
  await new Promise(r => setTimeout(r, 200)); assert.equal(peers.received.length, 1);
  const streams = await peers.central.request('operator', agent.id, 'streams', { action: 'list' });
  assert.equal(streams.streams.filter(s => s.title === 'Work Items assignment').length, 1);

  // Revocation: immediate, per WebUI. A's grant stops at once; B's grant keeps working.
  const revoked = await operator(`/api/workspace/work-items/machine-grants/${grantA.id}`, { method: 'DELETE' });
  assert.equal(revoked.status, 200, revoked.text);
  assert.equal((await machine('/api/work-items-machine/v1/agents', { token: grantA.token })).status, 401);
  assert.equal((await machine(route, { method: 'POST', token: grantA.token, body: { ...payload, eventId: 8 } })).status, 401);
  assert.equal((await machine('/api/work-items-machine/v1/agents', { token: grantB.token })).status, 200);
  assert.equal(peers.received.length, 1);
});

test('machine grant: the target refusing the chat is a failure, not an acceptance', async t => {
  const { agent, operator, machine, peers } = await stack(t);
  const grant = JSON.parse((await operator('/api/workspace/work-items/machine-grants', { method: 'POST', body: { label: 'A', origin: 'https://a.example', connection: CONNECTION_A } })).text);
  peers.config.shareStandalone = false; // the target no longer accepts standalone chats
  const refused = await machine(`/api/work-items-machine/v1/agents/${agent.id}/install`, { method: 'POST', token: grant.token, body: { code: 'c'.repeat(32), day: '2026-12-13' } });
  assert.equal(refused.status, 502, refused.text); assert.notEqual(refused.json?.status, 'accepted');
  peers.config.shareStandalone = true;
  const request = peers.central.request.bind(peers.central);
  peers.central.request = (owner, id, capability, input, signal) => capability === 'messages' && input.action === 'send'
    ? Promise.resolve({ accepted: false, id: input.id }) : request(owner, id, capability, input, signal);
  const deniedReceipt = await machine(`/api/work-items-machine/v1/agents/${agent.id}/install`, { method: 'POST', token: grant.token, body: { code: 'c'.repeat(32), day: '2026-12-13' } });
  assert.equal(deniedReceipt.status, 502, deniedReceipt.text);
  assert.equal(peers.received.length, 0);
});

test('machine grant: reconcile adapter receipts by the exact target stream and message ID', async t => {
  const { agent, operator, machine, peers } = await stack(t);
  const issued = await operator('/api/workspace/work-items/machine-grants', { method: 'POST', body: { label: 'A', origin: 'https://a.example', connection: CONNECTION_A } });
  assert.equal(issued.status, 201);
  const grant = JSON.parse(issued.text).token;
  const route = `/api/work-items-machine/v1/agents/${agent.id}/assignment`;
  const taskRef = `task.${CONNECTION_A}.${Buffer.from('12345678-2222-4333-8444-555555555555').toString('base64url')}`;
  const deliver = eventId => machine(route, { method: 'POST', token: grant, body: { eventId, taskRef } });
  const request = peers.central.request.bind(peers.central);
  let adapter = 'pi', known, queries = 0;
  peers.central.request = async (owner, id, capability, input, signal) => {
    if (capability !== 'messages') return request(owner, id, capability, input, signal);
    assert.equal(id, agent.id);
    if (input.action === 'submission-status') {
      queries++;
      assert.deepEqual(input, { action: 'submission-status', ...known });
      return { status: adapter === 'unconfirmed' ? 'unknown' : 'accepted' };
    }
    assert.equal(input.action, 'send');
    const address = { streamId: input.streamId, id: input.id };
    if (adapter === 'retry') {
      assert.deepEqual(address, known, 'a lost response reuses the exact delivery identity');
      throw Error('Already submitted; reconcile history before retry');
    }
    known = address;
    if (adapter === 'refused') return { refused: 'busy' };
    if (adapter === 'wrong-id') return { accepted: true, id: 'foreign' };
    return adapter === 'hermes' ? { accepted: true, messageId: 'native-row' } : {};
  };
  const pi = await deliver(1);
  assert.deepEqual(pi.json, { status: 'accepted', streamId: known.streamId, messageId: known.id });
  adapter = 'retry';
  assert.deepEqual((await deliver(1)).json, pi.json);
  adapter = 'hermes';
  assert.equal((await deliver(2)).status, 200);
  adapter = 'unconfirmed';
  assert.equal((await deliver(3)).status, 502);
  adapter = 'wrong-id';
  assert.equal((await deliver(4)).status, 502);
  adapter = 'refused';
  assert.equal((await deliver(5)).status, 502);
  assert.equal(queries, 4, 'only ambiguous or ID-less receipts query the target');
});

test('v2 permits only bounded counts, typed causes and secret-free direct receipts',()=>{
  const state={version:2,counts:{running:0,ready:0,blocked:0,paused:0,cancelled:0,completed:0},questions:0,held:0,assessments:0,answered:0,reasons:[],direct:{state:'unavailable',effects:'clear',capability:'wrong_account',recovered:true}};
  assert.deepEqual(assignmentProjection({...state,private:'x',direct:{...state.direct,token:'private'}}),state);
  assert.equal(assignmentProjection({...state,reasons:['secret']}),undefined);
  assert.equal(assignmentProjection({...state,direct:{state:'interrupted'}}),undefined);
});
