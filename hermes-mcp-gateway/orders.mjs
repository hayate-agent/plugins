import { createHash, randomUUID } from 'node:crypto';
import { boundedExternalText } from '../mcp-gateway/service.mjs';

const active = new Set(['queued', 'running']);
const nativeId = /^run_[0-9a-f]{32}$/;
const fail = (status, message) => Object.assign(new Error(message), { status });
const statuses = new Map([
  ['queued', 'queued'], ['running', 'running'], ['stopping', 'running'], ['waiting_for_approval', 'running'],
  ['completed', 'done'], ['failed', 'failed'], ['interrupted', 'failed'], ['cancelled', 'cancelled'],
]);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function nativeGateway({ url, key, fetcher = fetch }) {
  const base = new URL(url);
  if (!['http:', 'https:'].includes(base.protocol) || !['127.0.0.1', '[::1]'].includes(base.hostname) ||
      base.username || base.password || base.search || base.hash || !/^\/p\/[a-zA-Z0-9_-]+\/?$/.test(base.pathname) ||
      typeof key !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(key)) throw Error('Expected a loopback, profile-scoped Hermes API URL and a private API_SERVER_KEY');
  return async (method, route, body, requestKey) => {
    try {
      const response = await fetcher(base.href.replace(/\/$/, '') + route, {
        method, redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { authorization: `Bearer ${key}`, ...(body && { 'content-type': 'application/json' }),
          ...(requestKey && { 'idempotency-key': requestKey }) }, ...(body && { body: JSON.stringify(body) }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw fail(response.status, 'Hermes gateway refused or could not resolve the request');
      }
      if (route === '/v1/runs' && response.status !== 202) throw fail(502, 'Invalid Hermes admission receipt');
      return await response.json();
    } catch (error) {
      if (typeof error.status === 'number') throw error;
      throw fail(502, 'Hermes gateway unavailable');
    }
  };
}

export class HermesOrders {
  #serial = new Map();
  constructor(store, native) { this.store = store; this.native = native; }
  #owned(owner, id) {
    const order = this.store.read().orders.find(row => row.owner === owner && row.id === id);
    if (!order) throw fail(404, 'No such order');
    return order;
  }
  #update(owner, id, fields) {
    return this.store.change(({ orders }) => Object.assign(orders.find(row => row.owner === owner && row.id === id), fields));
  }
  #view(row, detail) {
    const { id, title, createdAt, status, result, outcomeUnknown, stopRequested } = row;
    return { id, title, createdAt, status, ...(outcomeUnknown && { outcomeUnknown: true }), ...(stopRequested && { stopRequested: true }),
      ...(detail && { resultStatus: result ? 'released' : active.has(status) ? 'pending' : 'unavailable', ...(result && { result }) }) };
  }
  #lock(id, fn) {
    const work = (this.#serial.get(id) ?? Promise.resolve()).then(fn);
    const tail = work.catch(() => {});
    this.#serial.set(id, tail);
    void tail.then(() => { if (this.#serial.get(id) === tail) this.#serial.delete(id); });
    return work;
  }
  async recover() {
    const rows = this.store.read().orders;
    if (!rows.some(row => row.admitting)) return;
    await this.store.change(({ orders }) => {
      for (const row of orders) if (row.admitting) Object.assign(row, { status: 'failed', admitting: false, outcomeUnknown: true });
    });
  }
  async #submit(owner, { text, title = '', idempotencyKey }) {
    if (typeof text !== 'string' || !text.trim() || text.length > 20000 || typeof title !== 'string' || title.length > 200 ||
        (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(idempotencyKey)))) throw fail(400, 'Invalid order input');
    const fingerprint = hash([text, title]);
    const key = idempotencyKey === undefined ? undefined : hash([owner, idempotencyKey]);
    const id = randomUUID();
    const order = await this.store.change(({ orders }) => {
      const existing = key && orders.find(row => row.owner === owner && row.key === key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw fail(409, 'Idempotency key already used with different content');
        return existing;
      }
      // Do not prune replay fences: reaching the cap must never re-admit an old key.
      if (orders.length >= 10000) throw fail(503, 'Hermes order ledger is full');
      const row = { id, owner, key, fingerprint, title, status: 'queued', admitting: true, createdAt: Date.now() };
      orders.push(row);
      return row;
    });
    if (order.id !== id) return this.#view(order, false);
    let receipt;
    try {
      // This is a fresh API run with literal input; no client-supplied native session/model/tool overrides.
      receipt = await this.native('POST', '/v1/runs', { input: text }, `mcp-${id}`);
      if (!nativeId.test(receipt?.run_id)) throw fail(502, 'Invalid Hermes run receipt');
    } catch (error) {
      return this.#view(await this.#update(owner, id, {
        admitting: false, status: 'failed', outcomeUnknown: ![400, 401, 403, 429].includes(error.status),
      }), false);
    }
    await this.#update(owner, id, { runId: receipt.run_id, admitting: false });
    return this.#view({ ...order, status: 'queued' }, false);
  }
  async #poll(owner, row, stop = false) {
    if (!active.has(row.status)) return row;
    if (!row.runId) {
      if (stop) throw fail(409, 'Hermes admission is still pending; retry stop after admission settles');
      return row;
    }
    let observed;
    try { observed = await this.native(stop ? 'POST' : 'GET', `/v1/runs/${row.runId}${stop ? '/stop' : ''}`); }
    catch (error) {
      if (error.status !== 404 || stop) throw fail(stop ? 409 : 502, stop ? 'Stop not confirmed; check order status' : 'Could not refresh order');
      return this.#update(owner, row.id, { status: 'failed', outcomeUnknown: true });
    }
    const status = statuses.get(observed?.status);
    if (observed?.run_id !== row.runId || !status) throw fail(502, 'Invalid Hermes run status');
    const result = status === 'done' && typeof observed.output === 'string' ? boundedExternalText(observed.output) : undefined;
    return this.#update(owner, row.id, { status, ...(result && { result }),
      ...(observed.status === 'stopping' && { stopRequested: true }) });
  }
  async call({ owner }, tool, args) {
    if (!/^[0-9a-f]{64}$/.test(owner ?? '')) throw fail(403, 'An authenticated principal is required');
    const allowed = { hermes_submit: ['text', 'title', 'idempotencyKey'], hermes_get: ['id'], hermes_list: ['active'], hermes_stop: ['id'] }[tool];
    if (!allowed || Object.keys(args).some(key => !allowed.includes(key))) throw fail(400, 'Invalid arguments');
    if (tool === 'hermes_submit') return this.#submit(owner, args);
    if (tool === 'hermes_list') {
      if (args.active !== undefined && typeof args.active !== 'boolean') throw fail(400, 'Invalid active filter');
      // Listing does not fan out to the gateway. GET refreshes the selected run.
      const orders = this.store.read().orders.filter(row => row.owner === owner && (!args.active || active.has(row.status))).reverse().slice(0, 200);
      return { orders: orders.map(row => this.#view(row, false)),
        statusSource: 'last_observed' };
    }
    if (typeof args.id !== 'string' || args.id.length > 64) throw fail(400, 'Invalid order id');
    this.#owned(owner, args.id);
    return this.#lock(args.id, async () => this.#view(await this.#poll(owner, this.#owned(owner, args.id), tool === 'hermes_stop'), true));
  }
}
