import { createHash, generateKeyPairSync, randomUUID, sign, timingSafeEqual } from 'node:crypto';

const ISSUER_PATH = '/hayate-oauth';
const METADATA_PATH = `/.well-known/oauth-authorization-server${ISSUER_PATH}`;
const TOKEN_PATH = `${ISSUER_PATH}/token`;
const JWKS_PATH = `${ISSUER_PATH}/jwks`;
const TTL_SECONDS = 300;
const MAX_FORM_BYTES = 8192;
const CLIENT_ID = /^[a-zA-Z0-9._-]{1,128}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const digest = value => createHash('sha256').update(value, 'utf8').digest();
const unknownDigest = Buffer.alloc(32);
const formDecode = value => decodeURIComponent(value.replace(/\+/g, ' '));
const b64json = value => Buffer.from(JSON.stringify(value)).toString('base64url');

export function bundledConfig(config, resource) {
  if (!config || typeof config !== 'object' || Array.isArray(config) || !Array.isArray(config.clients) || !config.clients.length) {
    throw Error('Bundled OAuth requires at least one confidential client');
  }
  if ([METADATA_PATH, TOKEN_PATH, JWKS_PATH].includes(resource.pathname)) throw Error('MCP resource path conflicts with bundled OAuth');
  const clients = new Map(), digests = new Set();
  for (const { id, secretSha256 } of config.clients.map(client => client ?? {})) {
    if (typeof id !== 'string' || !CLIENT_ID.test(id) || clients.has(id) || typeof secretSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(secretSha256) || digests.has(secretSha256)) {
      throw Error('Bundled OAuth clients need unique ids and SHA-256 digests of distinct random 32-byte client secrets');
    }
    digests.add(secretSha256);
    clients.set(id, Buffer.from(secretSha256, 'hex'));
  }
  return { issuer: resource.origin + ISSUER_PATH, resource: resource.href, clients };
}

/** Small OAuth 2 authorization server for confidential machine clients only (RFC 6749 §4.4).
 * No users, passwords, browser sessions, dynamic registration or refresh tokens. Signing keys live
 * only in memory. An operator needing interactive login can configure an external issuer instead. */
export class BundledOAuth {
  #issuer; #resource; #audience; #scopes; #clients; #now; #privateKey; #kid = randomUUID(); #jwks; #metadata;
  constructor({ issuer, resource, audience, scopes, clients, now }) {
    this.#issuer = issuer; this.#resource = resource; this.#audience = audience; this.#scopes = scopes; this.#clients = clients; this.#now = now;
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.#privateKey = privateKey;
    this.#jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: this.#kid, use: 'sig', alg: 'ES256' }] };
    const { origin } = new URL(issuer);
    this.#metadata = {
      issuer, token_endpoint: origin + TOKEN_PATH, jwks_uri: origin + JWKS_PATH,
      response_types_supported: [], grant_types_supported: ['client_credentials'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'], scopes_supported: scopes,
    };
  }

  // Share the public discovery and key material with the normal verifier without hairpinning through
  // the public ingress or making the verifier trust any extra issuer for bundled tokens.
  discoveryFetch = async url => {
    const { origin } = new URL(this.#issuer);
    if (url === origin + METADATA_PATH) return Response.json(this.#metadata);
    if (url === origin + JWKS_PATH) return Response.json(this.#jwks);
    return new Response(null, { status: 404 });
  };

  async handle(req, url, json) {
    switch (url.pathname) {
      case METADATA_PATH:
      case JWKS_PATH:
        if (req.method !== 'GET') json(405, { error: 'method_not_allowed' }, { allow: 'GET' });
        else json(200, url.pathname === METADATA_PATH ? this.#metadata : this.#jwks);
        return true;
      case TOKEN_PATH:
        await this.#token(req, json);
        return true;
      default: return false;
    }
  }

  async #token(req, json) {
    if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' }, { allow: 'POST' });
    if (String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') return json(400, { error: 'invalid_request' });
    const chunks = []; let size = 0;
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > MAX_FORM_BYTES) return json(413, { error: 'invalid_request' }, { connection: 'close' });
        chunks.push(chunk);
      }
    } catch { return json(400, { error: 'invalid_request' }); }
    const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    if ([...new Set(form.keys())].some(key => form.getAll(key).length !== 1)) return json(400, { error: 'invalid_request' });
    if (form.get('grant_type') !== 'client_credentials') return json(400, { error: 'unsupported_grant_type' });
    let id = form.get('client_id'), secret = form.get('client_secret');
    const authorization = req.headers.authorization;
    if (authorization !== undefined) {
      if (id !== null || secret !== null) return json(400, { error: 'invalid_request' });
      const basic = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization);
      try {
        const credentials = basic && Buffer.from(basic[1], 'base64').toString('utf8');
        const colon = credentials ? credentials.indexOf(':') : -1;
        if (colon >= 0) { id = formDecode(credentials.slice(0, colon)); secret = formDecode(credentials.slice(colon + 1)); }
      } catch { /* malformed client credentials */ }
    }
    const expected = this.#clients.get(id);
    if (!SECRET.test(secret ?? '') || !timingSafeEqual(digest(secret), expected ?? unknownDigest) || !expected) {
      return json(401, { error: 'invalid_client' }, { 'www-authenticate': 'Basic realm="Hayate MCP OAuth"' });
    }
    if (form.has('resource') && form.get('resource') !== this.#resource) return json(400, { error: 'invalid_target' });
    const scope = form.get('scope') || this.#scopes.join(' ');
    if (scope && scope.split(' ').some(item => !this.#scopes.includes(item))) return json(400, { error: 'invalid_scope' });
    const iat = Math.floor(this.#now() / 1000);
    const header = b64json({ alg: 'ES256', kid: this.#kid, typ: 'at+jwt' });
    const payload = b64json({ iss: this.#issuer, aud: this.#audience, sub: id, client_id: id, scope, iat, exp: iat + TTL_SECONDS, jti: randomUUID() });
    const unsigned = `${header}.${payload}`;
    const signature = sign('sha256', Buffer.from(unsigned), { key: this.#privateKey, dsaEncoding: 'ieee-p1363' });
    return json(200, { access_token: `${unsigned}.${signature.toString('base64url')}`, token_type: 'Bearer', expires_in: TTL_SECONDS, scope }, { pragma: 'no-cache' });
  }
}
