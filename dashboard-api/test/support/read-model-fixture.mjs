// Browser-free fixtures for the workspace read model: a scriptable agent that answers
// the allowlisted read actions with the real workspace event log, a hub with
// principal-scoped registrations and a relay that delivers roster/changed/event.
import { createEventLog } from '../../../workspace/event-log.mjs';

export function fakeAgent({ name = 'agent' } = {}) {
  const log = createEventLog({ epoch: name });
  const streams = new Map(); const projects = new Map();
  const calls = []; let mode = 'online'; let clock = Date.parse('2026-12-01T00:00:00Z');
  const tick = () => (clock += 1000);
  const listed = stream => { const { messages, ...rest } = stream; return { ...rest, unread: 0, activity: stream.busy ? { busy: true } : null }; };
  const agent = {
    name, calls, log,
    set mode(value) { mode = value; }, get mode() { return mode; },
    project(id, title) { projects.set(id, { id, title, createdAt: tick(), updatedAt: clock }); return projects.get(id); },
    stream(id, { title = id, projectId = null } = {}) { const at = tick(); streams.set(id, { id, title, projectId, createdAt: at, updatedAt: at, messages: [] }); log.append(id, 'stream.created', {}); return streams.get(id); },
    /** Appends durably and emits entry.appended exactly like the workspace service. */
    append(streamId, role, text, { emit = true } = {}) {
      const stream = streams.get(streamId), at = tick();
      const message = { id: `${streamId}-m${stream.messages.length + 1}-${at}`, role, text, at };
      stream.messages.push(message); stream.updatedAt = at;
      const envelope = emit ? log.append(streamId, 'entry.appended', { message }) : (log.append(streamId, 'entry.appended', { message }), undefined);
      return { message, envelope };
    },
    rewind(streamId, keep) { const stream = streams.get(streamId); stream.messages = stream.messages.slice(0, keep); stream.updatedAt = tick(); return log.append(streamId, 'history.reset', { reason: 'rewind' }); },
    /** In-place message change (delivery status, reaction) that does not touch the chat's updatedAt. */
    mark(streamId, index, patch) { const stream = streams.get(streamId); Object.assign(stream.messages[index], patch); return log.append(streamId, 'message.status', { messageId: stream.messages[index].id, ...patch }); },
    rename(streamId, title) { const stream = streams.get(streamId); stream.title = title; stream.updatedAt = tick(); },
    remove(streamId) { streams.delete(streamId); },
    async request(capability, input, signal) {
      calls.push({ capability, action: input?.action, streamId: input?.streamId });
      if (mode === 'offline') throw Error('Agent disconnected; outcome unknown. No automatic retry');
      if (mode === 'slow') await new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
      if (capability === 'streams' && input.action === 'list') return { features: ['stream-delta-v1'], streams: [...streams.values()].map(listed) };
      if (capability === 'projects' && input.action === 'list') return { projects: [...projects.values()] };
      if (capability === 'messages' && input.action === 'read') {
        const stream = streams.get(input.streamId); if (!stream) throw Error('Workspace stream not found');
        const { messages, ...rest } = stream;
        return { ...listed(rest), messages: messages.slice(-40), before: messages.length > 40 ? messages.at(-40).id : null, historyTruncated: messages.length > 40, stream: log.head(stream.id) };
      }
      throw Object.assign(Error(`not allowed in this fixture: ${capability} ${input?.action}`), { status: 403 });
    },
  };
  return agent;
}

export function fakeHub() {
  const entries = []; const agents = new Map();
  return {
    entries, agents,
    register(owner, id, agent, { capabilities = ['projects', 'streams', 'messages'], relayId = id + '-relay' } = {}) {
      entries.push({ id, owner, name: agent.name, adapter: 'hayate-wss', endpoint: `wss://relay.test/agents/${relayId}`, capabilities, color: 'blue', createdAt: 1 });
      agents.set(id, agent);
    },
    revoke(id) { entries.find(entry => entry.id === id).authorizationRevoked = true; },
    owners() { return [...new Set(entries.map(entry => entry.owner))]; },
    list(owner) { if (!owner) throw Error('Agent principal required'); return entries.filter(entry => entry.owner === owner).map(({ owner, ...rest }) => structuredClone(rest)); },
    async remove(owner, id) { const index = entries.findIndex(entry => entry.owner === owner && entry.id === id); if (index < 0) throw Error('Agent not found'); entries.splice(index, 1); agents.delete(id); },
    adapters() { return ['hayate-wss']; },
    request(owner, id, capability, input, signal) {
      const entry = entries.find(item => item.owner === owner && item.id === id);
      if (entry?.authorizationRevoked) return Promise.reject(Error('Agent removal is in progress or target authorization was revoked'));
      if (!entry || !entry.capabilities.includes(capability)) return Promise.reject(Error('Agent/capability unavailable'));
      return agents.get(id).request(capability, input, signal);
    },
  };
}

export function fakeRelay(hub) {
  const listeners = new Set(); const offline = new Set();
  const relayOf = endpoint => endpoint.slice(endpoint.lastIndexOf('/') + 1);
  return {
    subscribe(owner, listener) { const entry = { owner, listener }; listeners.add(entry); return () => listeners.delete(entry); },
    rosterStatus(owner, endpoint) { return { connected: !offline.has(relayOf(endpoint)), features: [] }; },
    rosterFeatures() { return []; },
    emit(owner, event) { for (const entry of listeners) if (entry.owner === owner) entry.listener(event); },
    /** Delivers an agent's envelope like websocket-relay.mjs (owner of the relay record, relay agent id). */
    event(hubId, envelope) { const entry = hub.entries.find(item => item.id === hubId); this.emit(entry.owner, { type: 'event', relayAgent: relayOf(entry.endpoint), envelope }); },
    disconnect(hubId) { const entry = hub.entries.find(item => item.id === hubId); offline.add(relayOf(entry.endpoint)); this.emit(entry.owner, { type: 'changed', revision: String(Math.random()) }); this.emit(entry.owner, { type: 'roster' }); },
    reconnect(hubId) { const entry = hub.entries.find(item => item.id === hubId); offline.delete(relayOf(entry.endpoint)); this.emit(entry.owner, { type: 'roster' }); },
    get listeners() { return listeners.size; },
  };
}

export const servicesFor = (hub, relay, extra = {}) => ({ get: name => name === 'agent-hub' ? { version: 1, implementation: hub } : name === 'agent-link-relay' && relay ? { version: 1, implementation: relay } : extra[name] });

export async function until(check, { timeoutMs = 5000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs; let last;
  while (Date.now() < deadline) { try { last = await check(); if (last) return last; } catch (error) { last = error; } await new Promise(resolve => setTimeout(resolve, 10)); }
  throw Error(`Timed out waiting for ${label}${last instanceof Error ? `: ${last.message}` : ''}`);
}
