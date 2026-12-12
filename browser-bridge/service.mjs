// @ts-check
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { mkdir, readFile, open, lstat } from 'node:fs/promises';
import { readFileSync, lstatSync } from 'node:fs';
import { Store } from '../shared/store.mjs';

export const PROTOCOL_VERSION = 1;
export const SUBPROTOCOL = 'hayate.browser.v1';
/** Operations that change page or tab state. Never dispatched twice by the agent. */
export const MUTATING = new Set(['open', 'navigate', 'click', 'fill', 'select', 'press', 'scroll', 'back', 'forward', 'close', 'stop']);
export const READ_ONLY = new Set(['snapshot', 'wait', 'screenshot']);
const CAPABILITIES = ['dom', 'cdp', 'screenshot'];
const RECEIPT_LIMIT = 500;
const TERMINAL = new Set(['completed', 'failed', 'unknown']);
const digest = value => createHash('sha256').update(value).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
const sameHash = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const short = (value, max = 200) => typeof value === 'string' ? value.slice(0, max) : undefined;
const id = prefix => `${prefix}_${randomUUID()}`;
const stable = value => JSON.stringify(value, (key, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : 1)) : v);

function publicHttpsOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw Error('publicOrigin must be a plain https origin');
  return url.origin;
}

export class BridgeError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

/**
 * Native browser bridge. The extension connects outbound over HTTPS/WSS; the
 * agent never dials the browser. Owner = host session key of the tool call.
 */
export class BrowserBridge {
  #devices = new Map(); // deviceId -> { socket, epoch, alive }
  #tickets = new Map(); // ticketHash -> { deviceId, expiresAt }
  #pending = new Map(); // requestId -> { deviceId, epoch, finish }
  #inflight = new Map(); // requestId -> Promise<receipt>
  #queues = new Map(); // tabHandle -> Promise (mutating serialization)
  #tabs = new Map(); // tabHandle -> { owner, deviceId, browserSessionId, closed }
  #sessions = new Map(); // browserSessionId -> { owner, deviceId, stopped }
  #rates = new Map(); #timer; #closing; #work = new Set();
  /** @param {{ home: string, origin?: string, publicOrigin?: string, pairingLifetimeMs?: number, ticketLifetimeMs?: number, commandTimeoutMs?: number, heartbeatMs?: number, WebSocketServer?: any, now?: () => number, foregroundWork?: <T>(work: () => Promise<T>) => Promise<T> }} options */
  constructor({ home, origin, publicOrigin, pairingLifetimeMs = 600_000, ticketLifetimeMs = 30_000, commandTimeoutMs = 30_000, heartbeatMs = 20_000, WebSocketServer, now = () => Date.now(), foregroundWork = work => work() }) {
    this.foregroundWork = foregroundWork;
    this.origin = origin ? new URL(origin).origin : undefined;
    // Display-only address for operators (e.g. the proxied WebUI origin without port). Never used for Host/Origin checks.
    this.publicOrigin = publicOrigin ? publicHttpsOrigin(publicOrigin) : undefined;
    this.pairingLifetimeMs = pairingLifetimeMs; this.ticketLifetimeMs = ticketLifetimeMs;
    this.commandTimeoutMs = commandTimeoutMs; this.heartbeatMs = heartbeatMs; this.now = now;
    this.receiptArchive = path.join(home, 'browser-bridge/receipts');
    this.store = new Store(path.join(home, 'browser-bridge/state.json'), { version: 1, pairings: [], devices: [], receipts: [] });
    this.wss = WebSocketServer ? new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024, handleProtocols: protocols => protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false }) : undefined;
  }

  async start() {
    await this.store.load();
    await mkdir(this.receiptArchive, { recursive: true, mode: 0o700 });
    const archive = await lstat(this.receiptArchive);
    if (!archive.isDirectory() || archive.isSymbolicLink() || archive.uid !== process.getuid?.() || archive.mode & 0o077) throw Error('Receipt archive must be private and user-owned');
    // After an agent restart nothing in flight is trusted: dispatched work is
    // unknown, undispatched work was never sent. No command is resumed.
    await this.store.change(data => {
      for (const r of data.receipts) {
        if (r.status === 'created') Object.assign(r, { status: 'failed', error: { code: 'NOT_DISPATCHED', message: 'Agent restarted before dispatch; not executed' } });
        else if (!TERMINAL.has(r.status)) Object.assign(r, { status: 'unknown', error: { code: 'AGENT_RESTART', message: 'Agent restarted after dispatch; outcome unknown. No automatic retry' } });
      }
    });
    this.#timer = setInterval(() => {
      for (const [deviceId, connection] of this.#devices) {
        if (!connection.alive || !this.#activeDevice(deviceId)) { connection.socket.terminate(); this.#disconnect(deviceId, connection); }
        else { connection.alive = false; connection.socket.ping(); }
      }
      for (const [hash, ticket] of this.#tickets) if (ticket.expiresAt <= this.now()) this.#tickets.delete(hash);
    }, this.heartbeatMs);
    this.#timer.unref?.();
  }

  #owned(work) {
    const unavailable = () => new BridgeError('UNAVAILABLE', 'Browser bridge unavailable during shutdown or update; retry later', 503);
    if (this.#closing) return Promise.reject(unavailable());
    let entered = false;
    const task = this.foregroundWork(async () => { entered = true; return work(); }).catch(error => { throw entered ? error : unavailable(); });
    this.#work.add(task);
    void task.then(() => this.#work.delete(task), () => this.#work.delete(task));
    return task;
  }

  stop() { return this.#closing ??= this.#stop(); }
  async #stop() {
    clearInterval(this.#timer);
    // Unblock dispatched commands and persist their unknown outcome before closing the store.
    for (const [deviceId, connection] of this.#devices) this.#disconnect(deviceId, connection);
    if (this.wss) {
      // Also terminate sockets that were replaced or revoked and are still closing.
      for (const socket of this.wss.clients) socket.terminate();
      await new Promise(resolve => this.wss.close(resolve));
    }
    await Promise.allSettled([...this.#work]);
    await this.store.stop();
  }

  // ---- Pairing (operator issues + approves, device claims) ----
  issuePairing(owner) { return this.#owned(() => this.#issuePairing(owner)); }
  async #issuePairing(owner) {
    const code = randomBytes(5).toString('hex').toUpperCase().replace(/(.{5})(.{5})/, '$1-$2');
    const pairing = { id: id('p'), owner, codeHash: digest(code), expiresAt: this.now() + this.pairingLifetimeMs, status: 'issued' };
    await this.store.change(data => { data.pairings = data.pairings.filter(p => p.expiresAt > this.now() || p.status === 'approved'); data.pairings.push(pairing); });
    return { pairingId: pairing.id, code, expiresAt: new Date(pairing.expiresAt).toISOString() };
  }

  /** Code possession only creates a pending request; it grants no control. */
  claim(input, address = 'unknown') { return this.claimFrom(() => input, address); }
  claimFrom(readInput, address) { return this.#owned(() => this.#claim(readInput, address)); }
  async #claim(readInput, address) {
    this.#rate(address);
    const input = await readInput();
    const code = typeof input?.code === 'string' ? input.code.trim().toUpperCase() : '';
    const device = input?.device ?? {};
    const name = short(device.name, 80), browser = short(device.browser, 40), version = short(device.version, 40);
    if (!code || !name || !['chromium', 'firefox'].includes(browser)) throw new BridgeError('INVALID', 'Invalid pairing claim');
    const capabilities = Array.isArray(device.capabilities) ? CAPABILITIES.filter(c => device.capabilities.includes(c)) : ['dom'];
    const credential = secret();
    const pairingId = await this.store.change(data => {
      const pairing = data.pairings.find(p => p.status === 'issued' && p.expiresAt > this.now() && sameHash(p.codeHash, digest(code)));
      if (!pairing) throw new BridgeError('REFUSED', 'Pairing refused', 403);
      Object.assign(pairing, { status: 'claimed', credentialHash: digest(credential), device: { name, browser, version, capabilities } });
      return pairing.id;
    });
    return { pairingId, credential, status: 'pending-approval' };
  }

  approve(owner, pairingId) { return this.#owned(() => this.#approve(owner, pairingId)); }
  async #approve(owner, pairingId) {
    return this.store.change(data => {
      const pairing = data.pairings.find(p => p.id === pairingId && p.owner === owner);
      if (!pairing || pairing.status !== 'claimed' || pairing.expiresAt <= this.now()) throw new BridgeError('NOT_FOUND', 'No claimed pairing with this ID', 404);
      const device = { id: id('dev'), owner, ...pairing.device, credentialHash: pairing.credentialHash, createdAt: new Date(this.now()).toISOString() };
      data.devices.push(device);
      Object.assign(pairing, { status: 'approved', deviceId: device.id }); delete pairing.credentialHash; delete pairing.codeHash;
      return this.#publicDevice(device);
    });
  }

  reject(owner, pairingId) { return this.#owned(() => this.#reject(owner, pairingId)); }
  async #reject(owner, pairingId) {
    return this.store.change(data => {
      const before = data.pairings.length;
      data.pairings = data.pairings.filter(p => !(p.id === pairingId && p.owner === owner && p.status !== 'approved'));
      if (data.pairings.length === before) throw new BridgeError('NOT_FOUND', 'No open pairing with this ID', 404);
      return { rejected: pairingId };
    });
  }

  pairings(owner) {
    return this.store.read().pairings.filter(p => p.owner === owner && p.status === 'claimed' && p.expiresAt > this.now())
      .map(p => ({ pairingId: p.id, device: p.device, expiresAt: new Date(p.expiresAt).toISOString() }));
  }

  devices(owner) { return this.store.read().devices.filter(d => d.owner === owner && !d.revokedAt).map(d => this.#publicDevice(d)); }

  revoke(owner, deviceId) { return this.#owned(() => this.#revoke(owner, deviceId)); }
  async #revoke(owner, deviceId) {
    await this.store.change(data => {
      const device = data.devices.find(d => d.id === deviceId && d.owner === owner && !d.revokedAt);
      if (!device) throw new BridgeError('NOT_FOUND', 'Unknown device', 404);
      device.revokedAt = new Date(this.now()).toISOString(); delete device.credentialHash;
    });
    const connection = this.#devices.get(deviceId);
    if (connection) { connection.socket.close(4001, 'revoked'); this.#disconnect(deviceId, connection); }
    for (const [handle, tab] of this.#tabs) if (tab.deviceId === deviceId) tab.closed = true;
    return { revoked: deviceId };
  }

  #publicDevice(d) {
    const connection = this.#devices.get(d.id);
    return { deviceId: d.id, name: d.name, browser: d.browser, version: d.version, capabilities: connection?.capabilities ?? d.capabilities, connected: !!connection, createdAt: d.createdAt };
  }
  #activeDevice(deviceId) { return this.store.read().devices.find(d => d.id === deviceId && !d.revokedAt); }

  // ---- Tickets + socket ----
  /** Device credential -> short-lived single-use socket ticket. */
  ticket(credential, address = 'unknown') { return this.#owned(() => this.#ticket(credential, address)); }
  #ticket(credential, address) {
    this.#rate(address);
    const hash = typeof credential === 'string' && credential ? digest(credential) : '';
    const data = this.store.read();
    const device = data.devices.find(d => !d.revokedAt && sameHash(d.credentialHash, hash));
    if (!device) {
      if (data.pairings.some(p => p.status === 'claimed' && sameHash(p.credentialHash, hash))) throw new BridgeError('PENDING', 'Pairing awaits operator approval', 409);
      throw new BridgeError('REFUSED', 'Device credential refused', 403);
    }
    const ticket = secret();
    this.#tickets.set(digest(ticket), { deviceId: device.id, expiresAt: this.now() + this.ticketLifetimeMs });
    return { ticket, deviceId: device.id, expiresInMs: this.ticketLifetimeMs };
  }

  #redeem(ticket) {
    const hash = digest(ticket); const entry = this.#tickets.get(hash);
    this.#tickets.delete(hash); // single use, even on failure
    if (!entry || entry.expiresAt <= this.now() || !this.#activeDevice(entry.deviceId)) return undefined;
    return entry.deviceId;
  }

  /** Accepts only extension origins (or none for native clients). Ticket travels in the subprotocol list, never the URL. */
  handleUpgrade(req, socket, head) {
    const refuse = (status = '403 Forbidden') => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); };
    void this.#owned(() => {
      if (!this.wss) return refuse();
      if (this.origin && req.headers.host !== new URL(this.origin).host) return refuse();
      const origin = req.headers.origin;
      if (origin && !/^(chrome-extension|moz-extension):\/\/[a-z0-9-]+$/i.test(origin)) return refuse();
      const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map(s => s.trim());
      const ticket = offered.find(p => p.startsWith('ticket.'))?.slice(7);
      if (!offered.includes(SUBPROTOCOL) || !ticket) return refuse();
      const deviceId = this.#redeem(ticket);
      if (!deviceId) return refuse();
      this.wss.handleUpgrade(req, socket, head, ws => this.#attach(deviceId, ws));
    }).catch(error => refuse(error.status === 503 ? '503 Service Unavailable' : undefined));
  }

  #attach(deviceId, ws) {
    const previous = this.#devices.get(deviceId);
    if (previous) { previous.socket.close(4000, 'replaced'); this.#disconnect(deviceId, previous); }
    const connection = { socket: ws, epoch: id('c'), alive: true, ready: false, capabilities: undefined };
    this.#devices.set(deviceId, connection);
    ws.on('pong', () => { connection.alive = true; });
    ws.on('close', () => this.#disconnect(deviceId, connection));
    ws.on('error', () => {});
    ws.on('message', (bytes, binary) => {
      let frame; try { frame = binary ? undefined : JSON.parse(bytes.toString('utf8')); } catch { /* invalid */ }
      if (!frame || typeof frame !== 'object') return;
      connection.alive = true;
      void this.#frame(deviceId, connection, frame).catch(() => {});
    });
  }

  async #frame(deviceId, connection, frame) {
    if (frame.type === 'hello') {
      if (connection.ready || connection.handshaking) return;
      try { await this.#owned(() => this.#hello(deviceId, connection, frame)); }
      catch { connection.socket.close(1013, 'retry later'); this.#disconnect(deviceId, connection); }
      return;
    }
    // Results belong to work already admitted; never fence its completion.
    const pending = this.#pending.get(frame.requestId);
    if (!pending || pending.deviceId !== deviceId || pending.epoch !== connection.epoch) return;
    if (frame.type === 'accepted') return pending.accept();
    if (frame.type === 'result' && ['completed', 'failed'].includes(frame.status)) pending.finish(frame.status, frame);
  }

  async #hello(deviceId, connection, frame) {
    if (frame.v !== PROTOCOL_VERSION) { connection.socket.close(4002, 'protocol'); return; }
    connection.handshaking = true;
    connection.capabilities = Array.isArray(frame.capabilities) ? CAPABILITIES.filter(c => frame.capabilities.includes(c)) : ['dom'];
    // Reconcile browser-side receipts of earlier epochs: only unknown agent
    // receipts may be resolved from device evidence. Nothing is re-sent.
    const reported = Array.isArray(frame.receipts) ? frame.receipts.slice(0, 200) : [];
    if (reported.length) await this.store.change(data => {
      for (const entry of reported) {
        const r = data.receipts.find(x => x.requestId === entry?.requestId && x.deviceId === deviceId);
        if (r?.status === 'unknown' && ['completed', 'failed'].includes(entry.status)) Object.assign(r, { status: entry.status, reconciled: true, ...this.#compact(entry) });
      }
    });
    if (this.#devices.get(deviceId) !== connection) return;
    connection.ready = true;
    connection.socket.send(JSON.stringify({ type: 'welcome', v: PROTOCOL_VERSION, deviceId, connectionEpoch: connection.epoch }));
  }

  #disconnect(deviceId, connection) {
    if (this.#devices.get(deviceId) !== connection) return;
    this.#devices.delete(deviceId);
    for (const pending of [...this.#pending.values()]) if (pending.deviceId === deviceId && pending.epoch === connection.epoch)
      pending.finish('unknown', { error: { code: 'DISCONNECTED', message: 'Browser disconnected after dispatch; outcome unknown. No automatic retry' } });
  }

  #rate(address) {
    const rate = this.#rates.get(address) ?? { at: this.now(), n: 0 };
    if (this.now() - rate.at > 60_000) { rate.at = this.now(); rate.n = 0; }
    if (++rate.n > 20) throw new BridgeError('RATE_LIMITED', 'Too many requests', 429);
    if (this.#rates.size >= 1024 && !this.#rates.has(address)) this.#rates.delete(this.#rates.keys().next().value);
    this.#rates.set(address, rate);
  }

  // ---- Commands ----
  #compact(frame) {
    const r = frame.result ?? {};
    return { result: { url: short(r.url, 2000), title: short(r.title), documentId: short(r.documentId, 80) }, ...(frame.error ? { error: { code: short(frame.error.code, 60) ?? 'ERROR', message: short(frame.error.message, 500) } } : {}) };
  }

  #device(owner, deviceId) {
    const devices = this.store.read().devices.filter(d => d.owner === owner && !d.revokedAt);
    if (deviceId) { const d = devices.find(x => x.id === deviceId); if (!d) throw new BridgeError('NOT_FOUND', 'Unknown device', 404); return d.id; }
    const connected = devices.filter(d => this.#devices.get(d.id)?.ready);
    if (connected.length === 1) return connected[0].id;
    throw new BridgeError(connected.length ? 'AMBIGUOUS_DEVICE' : 'NO_DEVICE', connected.length ? 'Several browsers connected; pass deviceId' : 'No paired browser connected', 409);
  }

  /** Creates a task-bound tab. The host session key is the binding, never model input. */
  /** @param {string} sessionKey @param {string} owner @param {{ url: string, deviceId?: string, requestId?: string, timeoutMs?: number, signal?: AbortSignal }} input */
  open(sessionKey, owner, input) { return this.#owned(() => this.#open(sessionKey, owner, input)); }
  async #open(sessionKey, owner, { url, deviceId, requestId, timeoutMs, signal }) {
    let parsed; try { parsed = new URL(url); } catch { throw new BridgeError('INVALID', 'Invalid URL'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new BridgeError('INVALID', 'Only http(s) URLs');
    const device = this.#device(owner, deviceId);
    let browserSessionId = [...this.#sessions].find(([, s]) => s.binding === sessionKey && s.deviceId === device && !s.stopped)?.[0];
    if (!browserSessionId) { browserSessionId = id('b'); this.#sessions.set(browserSessionId, { binding: sessionKey, owner, deviceId: device, stopped: false }); }
    const tabHandle = id('t');
    this.#tabs.set(tabHandle, { binding: sessionKey, deviceId: device, browserSessionId, closed: false });
    const receipt = await this.#run(sessionKey, { deviceId: device, browserSessionId, tabHandle, operation: 'open', args: { url: parsed.href }, requestId, timeoutMs, signal });
    if (receipt.status === 'failed') this.#tabs.get(tabHandle).closed = true;
    return { browserSessionId, tabHandle, ...receipt };
  }

  /** @param {string} sessionKey @param {{ tabHandle: string, operation: string, args?: object, requestId?: string, timeoutMs?: number, signal?: AbortSignal }} input */
  command(sessionKey, input) { return this.#owned(() => this.#command(sessionKey, input)); }
  async #command(sessionKey, { tabHandle, operation, args = {}, requestId, timeoutMs, signal }) {
    if (!MUTATING.has(operation) && !READ_ONLY.has(operation)) throw new BridgeError('INVALID', 'Unsupported operation');
    if (operation === 'open' || operation === 'stop') throw new BridgeError('INVALID', 'Use open/stop');
    const tab = this.#tabs.get(tabHandle);
    if (!tab || tab.binding !== sessionKey) throw new BridgeError('NOT_FOUND', 'Unknown tab for this task', 404);
    if (tab.closed) throw new BridgeError('CLOSED', 'Tab closed', 409);
    const receipt = await this.#run(sessionKey, { deviceId: tab.deviceId, browserSessionId: tab.browserSessionId, tabHandle, operation, args, requestId, timeoutMs, signal });
    if (operation === 'close' && receipt.status === 'completed') tab.closed = true;
    return receipt;
  }

  /** Ends the binding: undispatched commands are dropped, tabs closed on the device. */
  stopSession(sessionKey, browserSessionId, signal) { return this.#owned(() => this.#stopSession(sessionKey, browserSessionId, signal)); }
  async #stopSession(sessionKey, browserSessionId, signal) {
    const session = this.#sessions.get(browserSessionId);
    if (!session || session.binding !== sessionKey) throw new BridgeError('NOT_FOUND', 'Unknown browser session for this task', 404);
    session.stopped = true;
    for (const tab of this.#tabs.values()) if (tab.browserSessionId === browserSessionId) tab.closed = true;
    return this.#run(sessionKey, { deviceId: session.deviceId, browserSessionId, operation: 'stop', args: {}, signal, force: true, requestId: undefined, tabHandle: undefined });
  }

  async archivedReceipt(requestId) {
    try {
      const file = path.join(this.receiptArchive, digest(requestId) + '.json');
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.mode & 0o077) throw Error('Unsafe receipt archive');
      const receipt = JSON.parse(await readFile(file, 'utf8'));
      if (receipt.requestId !== requestId || !TERMINAL.has(receipt.status)) throw Error('Invalid receipt archive');
      return receipt;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  async #archiveReceipt(receipt) {
    const file = path.join(this.receiptArchive, digest(receipt.requestId) + '.json');
    let handle;
    try {
      handle = await open(file, 'wx', 0o600); await handle.writeFile(JSON.stringify(receipt)); await handle.sync();
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const prior = await this.archivedReceipt(receipt.requestId);
      if (prior?.fingerprint !== receipt.fingerprint || prior?.binding !== receipt.binding || prior?.status !== receipt.status) throw Error('Receipt archive conflict');
    } finally { await handle?.close(); }
    const directory = await open(this.receiptArchive, 'r'); try { await directory.sync(); } finally { await directory.close(); }
  }

  status(sessionKey, requestId) {
    let r = this.store.read().receipts.find(x => x.requestId === requestId && x.binding === sessionKey);
    if (!r && typeof requestId === 'string') {
      try {
        const file = path.join(this.receiptArchive, digest(requestId) + '.json');
        const info = lstatSync(file);
        if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.mode & 0o077) throw Error('Unsafe receipt archive');
        const archived = JSON.parse(readFileSync(file, 'utf8'));
        if (archived.requestId === requestId && archived.binding === sessionKey) r = archived;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (!r) throw new BridgeError('NOT_FOUND', 'Unknown request for this task', 404);
    return this.#publicReceipt(r);
  }

  #publicReceipt(r, result) {
    const { fingerprint, binding, ...rest } = r;
    return result === undefined ? rest : { ...rest, result };
  }

  /** @param {string} sessionKey @param {{ deviceId: string, browserSessionId: string, tabHandle?: string, operation: string, args: object, requestId?: string, timeoutMs?: number, signal?: AbortSignal, force?: boolean }} input */
  async #run(sessionKey, { deviceId, browserSessionId, tabHandle, operation, args, requestId, timeoutMs = this.commandTimeoutMs, signal, force = false }) {
    const fingerprint = digest(stable({ deviceId, tabHandle: tabHandle ?? null, operation, args }));
    if (requestId !== undefined) {
      if (typeof requestId !== 'string' || !/^[A-Za-z0-9_.:-]{1,100}$/.test(requestId)) throw new BridgeError('INVALID', 'Invalid requestId');
      const archived = await this.archivedReceipt(requestId);
      const inflight = this.#inflight.get(requestId);
      const existing = inflight ?? this.store.read().receipts.find(r => r.requestId === requestId) ?? archived;
      if (existing) {
        if (existing.binding !== sessionKey || existing.fingerprint !== fingerprint) throw new BridgeError('CONFLICT', 'requestId already used with different content', 409);
        // Same request again: join or return the retained receipt, never dispatch twice.
        return inflight ? { ...(await inflight.task), duplicate: true } : { ...this.#publicReceipt(existing), duplicate: true };
      }
    }
    requestId ??= id('r');
    const mutating = MUTATING.has(operation);
    const receipt = { requestId, binding: sessionKey, deviceId, browserSessionId, ...(tabHandle ? { tabHandle } : {}), operation, mutating, fingerprint, status: 'created', createdAt: new Date(this.now()).toISOString() };
    // Reserve synchronously: a concurrent duplicate joins this promise.
    let release; const gate = new Promise(resolve => { release = resolve; });
    const work = async () => {
      if (!await gate) throw new BridgeError('STORE_FAILED', 'Receipt not persisted; not executed', 500);
      const update = patch => this.store.change(data => { const r = data.receipts.find(x => x.requestId === requestId); if (r) Object.assign(r, patch); return r ? structuredClone(r) : undefined; });
      const notSent = async (code, message) => this.#publicReceipt(await update({ status: 'failed', error: { code, message: `${message}; not executed` } }));
      const session = this.#sessions.get(browserSessionId);
      if (!force && session?.stopped) return notSent('STOPPED', 'Browser session stopped');
      if (signal?.aborted) return notSent('CANCELLED', 'Cancelled before dispatch');
      const connection = this.#devices.get(deviceId);
      if (!connection?.ready || !this.#activeDevice(deviceId)) return notSent('DEVICE_OFFLINE', 'Browser not connected');
      const deadline = new Date(this.now() + timeoutMs).toISOString();
      const envelope = { type: 'command', v: PROTOCOL_VERSION, requestId, connectionEpoch: connection.epoch, browserSessionId, ...(tabHandle ? { tabHandle } : {}), operation, args, deadline };
      await update({ status: 'dispatched', connectionEpoch: connection.epoch, dispatchedAt: new Date(this.now()).toISOString(), deadline });
      // Persistence yields: stop/cancel/disconnect may have happened meanwhile.
      // Recheck immediately before the synchronous pending-registration/send path.
      if (!force && session?.stopped) return notSent('STOPPED', 'Browser session stopped before send');
      if (signal?.aborted) return notSent('CANCELLED', 'Cancelled before send');
      if (this.#devices.get(deviceId) !== connection || !connection.ready || !this.#activeDevice(deviceId)) return notSent('DEVICE_OFFLINE', 'Browser disconnected before send');
      const outcome = await new Promise(resolve => {
        let done = false;
        const finish = (status, frame = {}) => {
          if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); this.#pending.delete(requestId);
          resolve({ status, frame });
        };
        const onAbort = () => finish('unknown', { error: { code: 'CANCELLED', message: 'Cancelled after dispatch; outcome unknown. No automatic retry' } });
        const timer = setTimeout(() => finish('unknown', { error: { code: 'TIMEOUT', message: 'No result before deadline; outcome unknown. No automatic retry' } }), timeoutMs);
        signal?.addEventListener('abort', onAbort, { once: true });
        this.#pending.set(requestId, { deviceId, epoch: connection.epoch, finish, accept: () => { if (!done) void update({ status: 'accepted' }).catch(() => {}); } });
        connection.socket.send(JSON.stringify(envelope), error => { if (error) finish('unknown', { error: { code: 'SEND_FAILED', message: 'Send failed; outcome unknown. No automatic retry' } }); });
      });
      const stored = await update({ status: outcome.status, finishedAt: new Date(this.now()).toISOString(), ...this.#compact(outcome.frame) });
      if (outcome.status === 'unknown' && mutating) stored.retry = 'Do not repeat blindly: take a fresh snapshot and verify the page state first.';
      return this.#publicReceipt(stored, outcome.status === 'completed' ? outcome.frame.result : undefined);
    };
    // Mutating commands on one tab are serialized; reads run alongside.
    const key = mutating ? tabHandle ?? browserSessionId : undefined;
    const prior = key ? this.#queues.get(key) ?? Promise.resolve() : Promise.resolve();
    const task = prior.then(work, work);
    this.#inflight.set(requestId, { task, binding: sessionKey, fingerprint });
    if (key) { const tail = task.catch(() => {}); this.#queues.set(key, tail); void tail.then(() => { if (this.#queues.get(key) === tail) this.#queues.delete(key); }); }
    try { await this.store.change(async data => {
      // Recheck the archive inside serialized admission: another admission may
      // have retired this ID while our initial lookup was awaiting filesystem IO.
      if (await this.archivedReceipt(requestId)) throw new BridgeError('CONFLICT', 'Receipt archived during admission; inspect retained status, not executed', 409);
      // Persist terminal fences before removing them from the hot state. Store
      // serializes admission; crashes leave a fence in the archive, state or both.
      while (data.receipts.length >= RECEIPT_LIMIT) {
        const index = data.receipts.findIndex(r => TERMINAL.has(r.status) && !this.#inflight.has(r.requestId));
        if (index < 0) throw new BridgeError('RECEIPT_CAPACITY', 'All receipt slots are active; not executed. Wait for in-flight work to settle', 409);
        await this.#archiveReceipt(data.receipts[index]);
        data.receipts.splice(index, 1);
      }
      data.receipts.push(receipt);
    }); }
    catch (error) { release(false); this.#inflight.delete(requestId); task.catch(() => {}); throw error; }
    release(true);
    try { return await task; } finally { this.#inflight.delete(requestId); }
  }
}
