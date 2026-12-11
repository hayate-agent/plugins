import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const CLIENT_ID = /^[A-Za-z0-9._-]{1,128}$/;
const unique = form => [...new Set(form.keys())].every(key => form.getAll(key).length === 1);
const digest = value => createHash('sha256').update(value, 'utf8').digest('base64url');

export function publicClients(entries, confidentialClients) {
  if (!Array.isArray(entries) || !entries.length || entries.length > 100) throw Error('Expected bundled OAuth public clients');
  const clients = new Map();
  for (const { id, redirectUris } of entries.map(entry => entry ?? {})) {
    if (typeof id !== 'string' || !CLIENT_ID.test(id) || clients.has(id) || confidentialClients.has(id)
      || !Array.isArray(redirectUris) || !redirectUris.length || redirectUris.length > 20) {
      throw Error('Invalid bundled OAuth public client');
    }
    for (const uri of redirectUris) {
      const url = typeof uri === 'string' && uri.length <= 2048 ? URL.parse(uri) : null;
      if (!url || url.href !== uri || url.username || url.password || uri.includes('#')
        || !(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))
        || ['code', 'state', 'error'].some(key => url.searchParams.has(key))) {
        throw Error('Invalid bundled OAuth redirect URI');
      }
    }
    clients.set(id, new Set(redirectUris));
  }
  return clients;
}

/** Single-process OAuth authorization transactions. Only trusted issuer code calls approve,
 * after a confirmed login and explicit approval. The browser never supplies the subject. */
export class AuthorizationCodes {
  #pending = new Map(); #codes = new Map(); #clients; #resource; #scopes; #now;
  constructor({ clients, resource, scopes, now = Date.now }) {
    this.#clients = clients; this.#resource = resource; this.#scopes = scopes; this.#now = now;
  }
  #store(map, fields, ttl) {
    const now = this.#now();
    for (const [id, value] of map) if (value.expires <= now) map.delete(id);
    if (map.size >= 256) return null;
    const id = randomBytes(32).toString('base64url');
    map.set(id, { ...fields, expires: now + ttl });
    return id;
  }
  begin(params) {
    const clientId = params.get('client_id'), redirect = params.get('redirect_uri');
    const challenge = params.get('code_challenge'), state = params.get('state');
    const scope = params.get('scope') ?? this.#scopes.join(' ');
    if (!unique(params) || !this.#clients.get(clientId)?.has(redirect)
      || params.get('response_type') !== 'code' || params.get('code_challenge_method') !== 'S256'
      || !CHALLENGE.test(challenge ?? '') || !state || state.length > 1024
      || (params.get('resource') ?? this.#resource) !== this.#resource
      || (scope && scope.split(' ').some(item => !this.#scopes.includes(item)))) return null;
    return this.#store(this.#pending, { clientId, redirect, challenge, state, scope }, 300_000);
  }
  pending(transaction) {
    const request = this.#pending.get(transaction);
    if (!request || request.expires <= this.#now()) return null;
    return { clientId: request.clientId, scope: request.scope };
  }
  approve(transaction, subject, revision) {
    const request = this.#pending.get(transaction);
    this.#pending.delete(transaction);
    if (!request || request.expires <= this.#now() || typeof subject !== 'string' || !subject) return null;
    const code = this.#store(this.#codes, { ...request, subject, revision }, 60_000);
    if (!code) return null;
    const target = new URL(request.redirect);
    target.searchParams.set('code', code);
    target.searchParams.set('state', request.state);
    return target;
  }
  exchange(form, revision) {
    if (!unique(form) || form.has('client_secret') || form.get('grant_type') !== 'authorization_code') return null;
    const code = form.get('code'), verifier = form.get('code_verifier');
    const grant = this.#codes.get(code);
    if (!grant || grant.revision !== revision || grant.expires <= this.#now() || grant.clientId !== form.get('client_id')
      || grant.redirect !== form.get('redirect_uri') || !VERIFIER.test(verifier ?? '')
      || (form.get('resource') ?? this.#resource) !== this.#resource
      || !timingSafeEqual(Buffer.from(grant.challenge), Buffer.from(digest(verifier)))) return null;
    this.#codes.delete(code);
    return { clientId: grant.clientId, subject: grant.subject, scope: grant.scope };
  }
  clear() { this.#pending.clear(); this.#codes.clear(); }
}
