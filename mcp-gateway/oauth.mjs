import { createHash, generateKeyPairSync, randomUUID, sign, timingSafeEqual } from 'node:crypto';
import { AuthorizationCodes, publicClients } from './authorization-code.mjs';
import { BrowserSignIn, browserAccount } from './browser-sign-in.mjs';
import { ACCOUNT_SETUP_PATH, browserAccountSetup } from './browser-account-setup.mjs';

const ISSUER_PATH = '/hayate-oauth';
const METADATA_PATH = `/.well-known/oauth-authorization-server${ISSUER_PATH}`;
const TOKEN_PATH = `${ISSUER_PATH}/token`;
const JWKS_PATH = `${ISSUER_PATH}/jwks`;
const AUTHORIZE_PATH = `${ISSUER_PATH}/authorize`;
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
  let interactive;
  if (config.interactive !== undefined) {
    if (!config.interactive || resource.pathname === AUTHORIZE_PATH) throw Error('Invalid bundled interactive OAuth settings');
    const { accountId, account, ownerSetupKeySha256, clients: entries } = config.interactive;
    if (accountId !== undefined && (typeof accountId !== 'string' || !CLIENT_ID.test(accountId) || account !== undefined)) throw Error('Invalid managed browser account');
    if (ownerSetupKeySha256 !== undefined && (!accountId || resource.pathname === ACCOUNT_SETUP_PATH || typeof ownerSetupKeySha256 !== 'string'
      || !/^[a-f0-9]{64}$/.test(ownerSetupKeySha256) || digests.has(ownerSetupKeySha256))) throw Error('Account setup requires its own gateway owner key digest');
    interactive = { clients: publicClients(entries, clients), account: accountId === undefined ? browserAccount(account) : undefined, accountId, ownerSetupKeySha256 };
  }
  return { issuer: resource.origin + ISSUER_PATH, resource: resource.href, clients, interactive };
}

async function readForm(req, error) {
  if (String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') { error(400, { error: 'invalid_request' }); return; }
  const chunks = []; let size = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > MAX_FORM_BYTES) { error(413, { error: 'invalid_request' }, { connection: 'close' }); return; }
      chunks.push(chunk);
    }
  } catch { error(400, { error: 'invalid_request' }); return; }
  const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  if ([...new Set(form.keys())].some(key => form.getAll(key).length !== 1)) { error(400, { error: 'invalid_request' }); return; }
  return form;
}

/** Bundled OAuth 2 issuer; authorization code + S256 is explicitly enabled per installation.
 * Signing keys and authorization transactions live only in memory. */
export class BundledOAuth {
  #issuer; #resource; #audience; #scopes; #clients; #now; #privateKey; #kid = randomUUID(); #jwks; #metadata;
  #codes; #browser; #account; #setup; #machineGrant;
  constructor({ issuer, resource, audience, scopes, clients, interactive, now, browserAccounts, machineGrant }) {
    this.#machineGrant = machineGrant;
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
    if (interactive) {
      this.#codes = new AuthorizationCodes({ clients: interactive.clients, resource, scopes, now });
      if (interactive.accountId && !browserAccounts) throw Error('Managed browser account store is required');
      this.#account = interactive.accountId ? () => browserAccounts.current() : () => interactive.account;
      this.#browser = new BrowserSignIn({ codes: this.#codes, origin, path: AUTHORIZE_PATH, account: this.#account, now });
      if (interactive.ownerSetupKeySha256) {
        this.#setup = browserAccountSetup({ accounts: browserAccounts, origin, ownerKeyDigest: Buffer.from(interactive.ownerSetupKeySha256, 'hex'), now });
        this.#metadata.hayate_account_setup_endpoint = origin + ACCOUNT_SETUP_PATH;
        this.#metadata.hayate_account_setup_ticket_supported = true;
      }
      Object.assign(this.#metadata, {
        authorization_endpoint: origin + AUTHORIZE_PATH, response_types_supported: ['code'],
        grant_types_supported: ['client_credentials', 'authorization_code'], code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
      });
    }
  }

  // Share the public discovery and key material with the normal verifier without hairpinning through
  // the public ingress or making the verifier trust any extra issuer for bundled tokens.
  discoveryFetch = async url => {
    const { origin } = new URL(this.#issuer);
    if (url === origin + METADATA_PATH) return Response.json(this.#metadata);
    if (url === origin + JWKS_PATH) return Response.json(this.#jwks);
    return new Response(null, { status: 404 });
  };

  get hasAccountSetup() { return this.#setup !== undefined; }
  issueAccountSetup() { return this.#setup?.issue(); }

  async handle(req, url, json, res) {
    switch (url.pathname) {
      case ACCOUNT_SETUP_PATH:
        if (!this.#setup) return false;
        await this.#setup(req, res, readForm, url);
        return true;
      case AUTHORIZE_PATH:
        if (!this.#browser) return false;
        await this.#browser.handle(req, res, url, readForm);
        return true;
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
    const form = await readForm(req, json);
    if (!form) return;
    if (form.get('grant_type') === 'authorization_code' && this.#codes) {
      if (req.headers.authorization !== undefined) return json(400, { error: 'invalid_request' });
      const account = this.#account();
      const grant = account && this.#codes.exchange(form, account.revision);
      if (!grant) return json(400, { error: 'invalid_grant' });
      return this.#issue(grant.subject, grant.clientId, grant.scope, json, account.revision);
    }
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
    const grant = await this.#machineGrant?.(id);
    if (this.#machineGrant && !grant) return json(401, { error: 'invalid_client' });
    return this.#issue(id, id, scope, json, undefined, grant?.revision);
  }

  permits(claims) {
    if (typeof claims.sub !== 'string') return false;
    if (!claims.sub.startsWith('user:')) return true;
    const account = this.#account?.();
    return account?.subject === claims.sub && account.revision === claims.hayate_account_revision;
  }

  async machinePermissions(claims) {
    if (!this.#machineGrant || claims.sub.startsWith('user:')) return undefined;
    const grant = claims.sub === claims.client_id && await this.#machineGrant(claims.sub);
    return grant && grant.revision === claims.hayate_machine_revision ? grant.tools : null;
  }

  #issue(subject, clientId, scope, json, revision, machineRevision) {
    const iat = Math.floor(this.#now() / 1000);
    const header = b64json({ alg: 'ES256', kid: this.#kid, typ: 'at+jwt' });
    const payload = b64json({ iss: this.#issuer, aud: this.#audience, sub: subject, client_id: clientId, scope, ...(revision && { hayate_account_revision: revision }), ...(machineRevision && { hayate_machine_revision: machineRevision }), iat, exp: iat + TTL_SECONDS, jti: randomUUID() });
    const unsigned = `${header}.${payload}`;
    const signature = sign('sha256', Buffer.from(unsigned), { key: this.#privateKey, dsaEncoding: 'ieee-p1363' });
    return json(200, { access_token: `${unsigned}.${signature.toString('base64url')}`, token_type: 'Bearer', expires_in: TTL_SECONDS, scope }, { pragma: 'no-cache' });
  }
}
