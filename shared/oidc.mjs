import { constants, createHash, createPublicKey, randomBytes, verify as verifySignature } from 'node:crypto';

/** Provider-neutral OpenID Connect / OAuth 2 helpers (Keycloak, Authentik, Entra, Google, ...).
 * Only standard discovery, JWKS and JWT validation; no provider-specific code paths. */
const ALGORITHMS = new Map([
  ['RS256', { hash: 'sha256' }], ['RS384', { hash: 'sha384' }], ['RS512', { hash: 'sha512' }],
  ['PS256', { hash: 'sha256', pss: true }], ['PS384', { hash: 'sha384', pss: true }], ['PS512', { hash: 'sha512', pss: true }],
  ['ES256', { hash: 'sha256', ec: true }], ['ES384', { hash: 'sha384', ec: true }], ['ES512', { hash: 'sha512', ec: true }],
]);
const deny = (message = 'Invalid token') => Object.assign(Error(message), { status: 401 });
const b64json = part => { try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); } catch { throw deny(); } };
export const randomToken = () => randomBytes(32).toString('base64url');
export const pkceChallenge = verifier => createHash('sha256').update(verifier).digest('base64url');

export function validIssuer(issuer) {
  let url; try { url = new URL(issuer); } catch { return false; }
  // Plain HTTP only for a loopback development provider.
  return !url.username && !url.password && !url.search && !url.hash &&
    (url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
}

/** One issuer: discovery document and its signing keys, cached and refreshed on an unknown key id (bounded). */
export class OidcProvider {
  #fetch; #now; #oauth; #discovery; #discoveredAt = 0; #keys = new Map(); #keysAt = 0; #lastRefresh = 0; #pending;
  constructor({ issuer, fetch: fetcher = globalThis.fetch, now = Date.now, oauth = false }) {
    if (!validIssuer(issuer)) throw Error('OIDC issuer must be an https URL');
    this.issuer = issuer.replace(/\/$/, ''); this.#fetch = fetcher; this.#now = now; this.#oauth = oauth;
  }
  async #json(url) {
    const response = await this.#fetch(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(10000) });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(Error(`OIDC provider request failed (${response.status})`), { status: response.status });
    }
    const text = await response.text(); if (text.length > 1_000_000) throw Error('OIDC provider response too large');
    return JSON.parse(text);
  }
  async discovery() {
    if (this.#discovery && this.#now() - this.#discoveredAt < 3600000) return this.#discovery;
    const oidcUrl = this.issuer + '/.well-known/openid-configuration';
    let document;
    if (this.#oauth) {
      const { origin, pathname } = new URL(this.issuer);
      try { document = await this.#json(`${origin}/.well-known/oauth-authorization-server${pathname === '/' ? '' : pathname}`); }
      catch (error) { if (error.status !== 404) throw error; document = await this.#json(oidcUrl); }
    } else document = await this.#json(oidcUrl);
    // RFC 8414 / OIDC Discovery: the document must name the configured issuer.
    if (typeof document?.issuer !== 'string' || document.issuer.replace(/\/$/, '') !== this.issuer || typeof document.jwks_uri !== 'string') throw Error('OIDC discovery does not match the configured issuer');
    for (const key of ['jwks_uri', 'authorization_endpoint', 'token_endpoint']) {
      if (document[key] !== undefined && (typeof document[key] !== 'string' || !validIssuer(document[key]) ||
        this.#oauth && this.issuer.startsWith('https:') && new URL(document[key]).protocol !== 'https:')) throw Error('OIDC endpoint must be https');
    }
    this.#discovery = document; this.#discoveredAt = this.#now(); return document;
  }
  async #refreshKeys(force) {
    if (!force && this.#keys.size && this.#now() - this.#keysAt < 600000) return;
    if (force && this.#now() - this.#lastRefresh < 30000) return;
    this.#pending ??= (async () => {
      try {
        this.#lastRefresh = this.#now();
        const { jwks_uri } = await this.discovery(); const set = await this.#json(jwks_uri);
        const keys = new Map();
        for (const jwk of Array.isArray(set?.keys) ? set.keys.slice(0, 50) : []) {
          if (jwk?.use && jwk.use !== 'sig') continue;
          try { keys.set(jwk.kid ?? '', { jwk, key: createPublicKey({ key: jwk, format: 'jwk' }) }); } catch { /* unsupported key type */ }
        }
        this.#keys = keys; this.#keysAt = this.#now();
      } finally { this.#pending = undefined; }
    })();
    await this.#pending;
  }
  /** Verifies signature, issuer, lifetime and audience; returns the claims. */
  async verify(token, { audience, clockSkewSeconds = 60 } = {}) {
    if (typeof token !== 'string' || token.length > 16384) throw deny();
    const parts = token.split('.'); if (parts.length !== 3) throw deny();
    const header = b64json(parts[0]); const claims = b64json(parts[1]);
    const algorithm = ALGORITHMS.get(header?.alg);
    if (!algorithm || header.crit !== undefined) throw deny('Unsupported token algorithm');
    await this.#refreshKeys(false);
    let entry = this.#keys.get(header.kid ?? '');
    if (!entry) { await this.#refreshKeys(true); entry = this.#keys.get(header.kid ?? ''); }
    if (!entry) throw deny('Unknown token signing key');
    if (entry.jwk.alg && entry.jwk.alg !== header.alg) throw deny();
    if (!!algorithm.ec !== (entry.key.asymmetricKeyType === 'ec')) throw deny();
    const signature = Buffer.from(parts[2], 'base64url');
    const options = { key: entry.key, ...(algorithm.ec ? { dsaEncoding: 'ieee-p1363' } : {}),
      ...(algorithm.pss ? { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: { sha256: 32, sha384: 48, sha512: 64 }[algorithm.hash] } : {}) };
    if (!verifySignature(algorithm.hash, Buffer.from(parts[0] + '.' + parts[1]), options, signature)) throw deny();
    const now = Math.floor(this.#now() / 1000);
    if (typeof claims?.iss !== 'string' || claims.iss.replace(/\/$/, '') !== this.issuer) throw deny('Token issuer mismatch');
    if (!Number.isFinite(claims.exp) || claims.exp + clockSkewSeconds <= now) throw deny('Token expired');
    if (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf - clockSkewSeconds > now)) throw deny('Token not yet valid');
    if (audience !== undefined) {
      const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (!audiences.includes(audience)) throw deny('Token audience mismatch');
    }
    return claims;
  }
}

/** Operator rule: any listed subject, verified e-mail or group admits the principal. Empty rule admits nobody. */
export function matchesPrincipal(claims, rule = {}) {
  const list = value => Array.isArray(value) ? value.filter(item => typeof item === 'string' && item) : [];
  if (list(rule.subjects).includes(claims.sub)) return true;
  if (claims.email_verified === true && typeof claims.email === 'string' && list(rule.emails).map(v => v.toLowerCase()).includes(claims.email.toLowerCase())) return true;
  const groups = [...list(claims.groups), ...list(claims.realm_access?.roles)];
  return list(rule.groups).some(group => groups.includes(group));
}
