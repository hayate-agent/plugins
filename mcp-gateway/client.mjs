#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { OpenBaoSession } from '../shared/openbao.mjs';
import { OidcProvider, validIssuer } from '../shared/oidc.mjs';

/**
 * Client-side credential bridge for the MCP gateway. Codex, Claude Code or Hermes start it as a
 * stdio MCP server; it forwards each JSON-RPC message to the gateway with a short-lived OAuth
 * access token. The token comes from the client-credentials grant; the client secret is read from
 * OpenBao (renewing short-lived OpenBao token) at every token request, so it is never stored on
 * the client host and rotation needs no restart.
 */
export class GatewayClient {
  #access; #accessExpiresAt = 0; #pending; #provider;
  constructor({ gateway, clientId, secret, issuer, scope = 'hayate:orders', secrets, fetch: request = fetch, now = Date.now }) {
    let url; try { url = new URL(gateway); } catch { url = undefined; }
    if (!url || !(url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) || url.username || url.password) throw Error('Gateway must be https (or loopback http)');
    if (!validIssuer(issuer)) throw Error('Invalid issuer');
    if (typeof clientId !== 'string' || !clientId || typeof secret !== 'string' || !secret.startsWith('openbao:') || typeof secrets?.secret !== 'function') throw Error('clientId and an openbao: secret reference are required');
    this.gateway = url.href; this.clientId = clientId; this.secret = secret; this.scope = scope; this.secrets = secrets; this.fetch = request; this.now = now;
    this.#provider = new OidcProvider({ issuer, fetch: request, now, oauth: true });
  }
  async #token() {
    if (this.#access && this.#accessExpiresAt - this.now() > 30000) return this.#access;
    this.#pending ??= (async () => {
      const { token_endpoint, token_endpoint_auth_methods_supported: methods = ['client_secret_basic'] } = await this.#provider.discovery();
      if (!token_endpoint || !Array.isArray(methods)) throw Error('Issuer does not advertise a usable OAuth token endpoint');
      const form = new URLSearchParams({ grant_type: 'client_credentials' });
      if (this.scope) form.set('scope', this.scope);
      const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
      if (methods.includes('client_secret_basic')) {
        const encode = value => new URLSearchParams({ v: value }).toString().slice(2);
        const credentials = `${encode(this.clientId)}:${encode(await this.secrets.secret(this.secret))}`;
        headers.authorization = 'Basic ' + Buffer.from(credentials).toString('base64');
      } else if (methods.includes('client_secret_post')) {
        form.set('client_id', this.clientId);
        form.set('client_secret', await this.secrets.secret(this.secret));
      } else throw Error('Issuer does not support OAuth client secret authentication');
      const response = await this.fetch(token_endpoint, { method: 'POST', headers, body: form, redirect: 'error', signal: AbortSignal.timeout(15000) });
      if (!response.ok) { await response.body?.cancel?.(); throw Error(`Token request failed (${response.status})`); }
      const body = await response.json();
      if (typeof body.access_token !== 'string' || !Number.isFinite(body.expires_in)) throw Error('Token response without access token');
      this.#access = body.access_token; this.#accessExpiresAt = this.now() + body.expires_in * 1000;
      return this.#access;
    })().finally(() => { this.#pending = undefined; });
    return this.#pending;
  }
  /** Forwards one JSON-RPC message; returns the reply text, or undefined for notifications. */
  async forward(message) {
    const send = async token => this.fetch(this.gateway, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' }, body: message, redirect: 'error', signal: AbortSignal.timeout(60000) });
    let response = await send(await this.#token());
    if (response.status === 401) { await response.body?.cancel?.(); this.#access = undefined; response = await send(await this.#token()); }
    if (response.status === 202) { await response.body?.cancel?.(); return undefined; }
    const text = await response.text();
    // Only a JSON-RPC response is passed through; HTTP-level refusals (401/403/4xx/5xx with
    // {"error": ...}) become an error that serve() correlates with the request id.
    let reply; try { reply = response.headers.get('content-type')?.startsWith('application/json') ? JSON.parse(text) : undefined; } catch { reply = undefined; }
    if (reply?.jsonrpc === '2.0' && ('result' in reply || 'error' in reply)) return text;
    const detail = typeof reply?.error === 'string' ? `: ${reply.error.slice(0, 200)}` : '';
    throw Object.assign(Error(`Gateway answered ${response.status}${detail}`), { status: response.status });
  }
}

/** stdio loop: one JSON-RPC message per line in, one reply per line out. */
export async function serve({ client, input = process.stdin, output = process.stdout }) {
  const lines = createInterface({ input, crlfDelay: Infinity }); const work = new Set();
  for await (const line of lines) {
    if (!line.trim()) continue;
    const task = (async () => {
      let id = null; try { id = JSON.parse(line)?.id ?? null; } catch { /* the gateway answers parse errors */ }
      try { const reply = await client.forward(line); if (reply !== undefined) output.write(reply.trim() + '\n'); }
      catch (error) { if (id !== null) output.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: error.message } }) + '\n'); }
    })();
    work.add(task); void task.finally(() => work.delete(task));
  }
  await Promise.allSettled([...work]);
}

// Real paths: started through a symlink (e.g. macOS /tmp, a `current` release link) it must still run.
const isMain = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (process.argv[1] && isMain()) {
  // Config file (operator-owned): { gateway, issuer, clientId, secret: "openbao:...", scope?, openbao: { address, auth } }
  const file = process.env.HAYATE_MCP_CLIENT_CONFIG ?? process.argv[2];
  if (!file) { console.error('Usage: client.mjs <config.json> (or HAYATE_MCP_CLIENT_CONFIG)'); process.exit(2); }
  const config = JSON.parse(await readFile(file, 'utf8'));
  const session = new OpenBaoSession({ ...config.openbao, log: message => console.error(`[openbao] ${message}`) });
  const client = new GatewayClient({ ...config, secrets: session });
  try { await serve({ client }); } finally { await session.stop(); }
}
