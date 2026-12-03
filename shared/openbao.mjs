import { readFile } from 'node:fs/promises';

const SEGMENT = /^[a-zA-Z0-9_.-]+$/;
const validSegments = value => typeof value === 'string' && value.split('/').every(part => SEGMENT.test(part) && part !== '.' && part !== '..');

/** `openbao:<kv-v2 mount>/<path>#<field>`: a reference that names a secret without containing it. */
export function parseSecretRef(ref) {
  const match = typeof ref === 'string' && ref.length <= 512 ? /^openbao:([a-zA-Z0-9_-]+)\/([^#]+)#([a-zA-Z0-9_.-]+)$/.exec(ref) : null;
  if (!match || !validSegments(match[2])) throw Error('Invalid OpenBao secret reference: use openbao:<mount>/<path>#<field>');
  return { mount: match[1], path: match[2], field: match[3] };
}

export function validOpenBaoAddress(address) {
  let url; try { url = new URL(address); } catch { return false; }
  return !url.username && !url.password && !url.search && !url.hash && url.pathname === '/' &&
    (url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
}

function validateAuth(auth) {
  if (!auth || typeof auth !== 'object') throw Error('OpenBao auth configuration required');
  const mount = auth.mount ?? auth.method;
  if (!validSegments(mount)) throw Error('Invalid OpenBao auth mount');
  if (auth.method === 'kubernetes') {
    if (typeof auth.role !== 'string' || !SEGMENT.test(auth.role)) throw Error('OpenBao Kubernetes auth requires a role');
    return { method: 'kubernetes', mount, role: auth.role, jwtFile: auth.jwtFile ?? '/var/run/secrets/kubernetes.io/serviceaccount/token' };
  }
  if (auth.method === 'approle') {
    if (typeof auth.roleIdFile !== 'string' || typeof auth.secretIdFile !== 'string') throw Error('OpenBao AppRole auth requires roleIdFile and secretIdFile');
    return { method: 'approle', mount, roleIdFile: auth.roleIdFile, secretIdFile: auth.secretIdFile };
  }
  throw Error('OpenBao auth method must be kubernetes or approle');
}

/**
 * Short-lived OpenBao token custody for one process. The token lives only in memory: it is
 * obtained by Kubernetes or AppRole login, renewed at `renewFraction` of its lease, replaced by
 * a fresh login when renewal fails or the lease can no longer be extended (max TTL), and never
 * used after expiry. Reads fail closed; secret values and tokens never appear in errors or logs.
 */
export class OpenBaoSession {
  #token; #expiresAt = 0; #renewable = false; #ttlMs = 0; #timer; #closed = false; #pending; #failures = 0;
  constructor({ address, auth, fetch: request = fetch, now = Date.now, renewFraction = 2 / 3, minimumDelayMs = 1000, retryMs = 15000, log = () => {} }) {
    if (!validOpenBaoAddress(address)) throw Error('OpenBao requires a canonical HTTPS origin');
    if (!(renewFraction > 0 && renewFraction < 1)) throw Error('Invalid OpenBao renew fraction');
    this.address = new URL(address).origin; this.auth = validateAuth(auth);
    this.fetch = request; this.now = now; this.renewFraction = renewFraction; this.minimumDelayMs = minimumDelayMs; this.retryMs = retryMs; this.log = log;
  }
  async #call(method, path, { token, body } = {}) {
    const headers = { accept: 'application/json', 'user-agent': 'hayate-openbao/1' };
    if (token) headers['x-vault-token'] = token;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await this.fetch(`${this.address}/v1/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!response.ok) { await response.body?.cancel?.(); throw Object.assign(Error(`OpenBao ${method} ${path.split('/').slice(0, 2).join('/')} failed (${response.status})`), { status: response.status }); }
    const text = await response.text();
    return text ? JSON.parse(text) : undefined;
  }
  #accept(auth) {
    if (!auth || typeof auth.client_token !== 'string' || !auth.client_token || !Number.isFinite(auth.lease_duration) || auth.lease_duration <= 0) throw Error('OpenBao returned no usable token');
    this.#token = auth.client_token; this.#renewable = auth.renewable === true;
    this.#expiresAt = this.now() + auth.lease_duration * 1000;
    this.#schedule(auth.lease_duration * 1000);
  }
  #schedule(leaseMs) {
    clearTimeout(this.#timer);
    if (this.#closed) return;
    this.#timer = setTimeout(() => { void this.#refresh(); }, Math.max(this.minimumDelayMs, Math.floor(leaseMs * this.renewFraction)));
    this.#timer.unref?.();
  }
  #retry() {
    clearTimeout(this.#timer);
    if (this.#closed) return;
    const delay = Math.min(this.retryMs * 2 ** Math.min(this.#failures, 5), 300000);
    this.#timer = setTimeout(() => { void this.#refresh(); }, delay); this.#timer.unref?.();
  }
  async #login() {
    const { method, mount } = this.auth; let body;
    if (method === 'kubernetes') body = { role: this.auth.role, jwt: (await readFile(this.auth.jwtFile, 'utf8')).trim() };
    else body = { role_id: (await readFile(this.auth.roleIdFile, 'utf8')).trim(), secret_id: (await readFile(this.auth.secretIdFile, 'utf8')).trim() };
    const response = await this.#call('POST', `auth/${mount}/login`, { body });
    if (this.#closed) { await this.#revoke(response?.auth?.client_token); throw Error('OpenBao session stopped'); }
    this.#accept(response?.auth); this.#ttlMs = this.#expiresAt - this.now(); this.#failures = 0;
  }
  async #revoke(token) { if (token) await this.#call('POST', 'auth/token/revoke-self', { token }).catch(() => {}); }
  /** Single-flight: concurrent callers share one login or renewal. */
  #once(work) {
    this.#pending ??= work().finally(() => { this.#pending = undefined; });
    return this.#pending;
  }
  async #refresh() {
    if (this.#closed) return;
    try {
      await this.#once(async () => {
        if (this.#renewable && this.#token && this.#expiresAt > this.now()) {
          try {
            const response = await this.#call('POST', 'auth/token/renew-self', { token: this.#token, body: { increment: `${Math.ceil(this.#ttlMs / 1000)}s` } });
            const lease = response?.auth?.lease_duration;
            // A lease cut short by the max TTL cannot carry the next interval: log in again before it ends.
            if (Number.isFinite(lease) && lease * 1000 >= this.#ttlMs * (1 - this.renewFraction)) { this.#accept(response.auth); this.#failures = 0; return; }
          } catch (error) { this.log(`OpenBao renewal failed; logging in again: ${error.message}`); }
        }
        const previous = this.#token;
        await this.#login();
        if (previous && previous !== this.#token) await this.#revoke(previous);
      });
    } catch (error) {
      this.#failures++;
      if (this.#expiresAt <= this.now()) this.#token = undefined;
      this.log(`OpenBao login failed (attempt ${this.#failures}): ${error.message}`);
      this.#retry();
    }
  }
  /** Current token; logs in on demand. Never returns an expired token. */
  async token() {
    if (this.#closed) throw Error('OpenBao session stopped');
    if (this.#token && this.#expiresAt - this.now() > 1000) return this.#token;
    this.#token = undefined;
    await this.#once(() => this.#login());
    if (!this.#token) throw Error('OpenBao authentication unavailable');
    return this.#token;
  }
  async read({ mount, path }) {
    if (!SEGMENT.test(mount ?? '') || !validSegments(path)) throw Error('Invalid OpenBao path');
    const response = await this.#call('GET', `${mount}/data/${path}`, { token: await this.token() });
    const data = response?.data?.data;
    if (!data || typeof data !== 'object') throw Error('OpenBao secret not found');
    return data;
  }
  /** Resolves `openbao:<mount>/<path>#<field>` to its current value. */
  async secret(ref) {
    const { mount, path, field } = parseSecretRef(ref);
    const value = (await this.read({ mount, path }))[field];
    if (typeof value !== 'string' || !value) throw Error('OpenBao secret field missing');
    return value;
  }
  status() { return { authenticated: !!this.#token && this.#expiresAt > this.now(), expiresAt: this.#token ? this.#expiresAt : undefined, renewable: this.#renewable }; }
  async stop() {
    this.#closed = true; clearTimeout(this.#timer);
    await this.#pending?.catch(() => {});
    const token = this.#token; this.#token = undefined; this.#expiresAt = 0;
    await this.#revoke(token);
  }
}
