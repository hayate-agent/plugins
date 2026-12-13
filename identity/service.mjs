import { randomBytes, scrypt as derive, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { OidcProvider, matchesPrincipal, pkceChallenge, randomToken, validIssuer } from '../shared/oidc.mjs';
const scrypt = promisify(derive);
const digest = value => createHash('sha256').update(value).digest('hex');
const deny = (status = 401) => Object.assign(Error(status === 429 ? 'Login temporarily rate limited' : 'Authentication required'), { status });
export async function passwordRecord(password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 1024) throw Error('Use a password of 12–1024 characters');
  const salt = randomBytes(32).toString('hex');
  return { algorithm: 'scrypt-v1', salt, hash: (await scrypt(password, salt, 64)).toString('hex') };
}

/** Single-operator authentication, reusable by trusted transports. No HTTP or UI dependencies.
 * Only token hashes are persisted; raw tokens remain in transport credential custody.
 * Principal is intentionally fixed until all
 * legacy transports/data have multiuser ownership contracts. */
// Idle lifetime, renewed on every real interaction: an operator who leaves the dashboard open and comes back
// later must not have to sign in again. One hour was far too short for that.
export const DEFAULT_SESSION_LIFETIME_MS = 30 * 86400000;
/** Lifetime of the single-use return grant a native app redeems after the system-browser sign-in. */
export const NATIVE_GRANT_LIFETIME_MS = 60000;
const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const APP_STATE = /^[\x21-\x7e]{8,512}$/;
/** Exact app return URIs (RFC 8252): a claimed https URI, a fixed loopback http URI, or a private-use
 * reverse-domain scheme. No query, fragment or credentials; matching is exact string equality. */
export function validNativeRedirect(value) {
  if (typeof value !== 'string' || value.length > 512) return false;
  let url; try { url = new URL(value); } catch { return false; }
  if (url.username || url.password || url.search || url.hash || value.includes('#') || value.includes('?')) return false;
  if (url.protocol === 'https:') return !!url.hostname;
  if (url.protocol === 'http:') return ['127.0.0.1', '[::1]'].includes(url.hostname) && !!url.port;
  // Private-use scheme: reverse domain name with at least one dot (RFC 8252 7.1); never a web or script scheme.
  return /^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+:$/.test(url.protocol);
}
export const MAX_SESSION_LIFETIME_MS = 90 * 86400000;
export class Identity {
  #oidc; #provider; #pending = new Map(); #grants = new Map(); #fetch; #secrets;
  #sessions = new Map(); #limits = new Map(); #inflight = 0; #closed = false; #changes = Promise.resolve(); #sessionChanges = Promise.resolve(); #persist; #persistSessions;
  constructor({ username, password, sessionLifetimeMs = DEFAULT_SESSION_LIFETIME_MS, now = Date.now, persist, sessions = [], persistSessions, oidc, fetch: fetcher = globalThis.fetch, secrets }) {
    // A password account is optional once an OpenID Connect provider is configured.
    const passwordAccount = password !== undefined || !oidc;
    if (passwordAccount && (typeof username !== 'string' || !username || username.length > 100 || password?.algorithm !== 'scrypt-v1' || !/^[a-f0-9]{64}$/.test(password.salt) || !/^[a-f0-9]{128}$/.test(password.hash)) || !Number.isSafeInteger(sessionLifetimeMs) || sessionLifetimeMs < 1000 || sessionLifetimeMs > MAX_SESSION_LIFETIME_MS) throw Error('Invalid identity configuration');
    if (oidc !== undefined) {
      if (!oidc || typeof oidc !== 'object' || !validIssuer(oidc.issuer) || typeof oidc.clientId !== 'string' || !oidc.clientId || (oidc.clientSecret !== undefined && (typeof oidc.clientSecret !== 'string' || oidc.clientSecret.startsWith('openbao:') && typeof secrets?.secret !== 'function')) ||
          !oidc.operators || typeof oidc.operators !== 'object' || Array.isArray(oidc.operators) ||
          Object.entries(oidc.operators).some(([key, value]) => !['subjects', 'emails', 'groups'].includes(key) || !Array.isArray(value) || value.some(item => typeof item !== 'string' || !item)) ||
          (oidc.scopes !== undefined && (!Array.isArray(oidc.scopes) || oidc.scopes.some(v => typeof v !== 'string' || !/^[\x21\x23-\x5b\x5d-\x7e]{1,100}$/.test(v)))))
        throw Error('Invalid OIDC configuration: issuer, clientId and operators (subjects, emails, groups lists) are required');
      // Native app sign-in is opt-in: only these exact app return URIs can receive a return grant.
      if (oidc.nativeRedirectUris !== undefined && (!Array.isArray(oidc.nativeRedirectUris) || oidc.nativeRedirectUris.length > 20 || !oidc.nativeRedirectUris.every(validNativeRedirect)))
        throw Error('Invalid OIDC configuration: nativeRedirectUris must list up to 20 exact https, loopback http or reverse-domain app URIs without query or fragment');
      // Behind a separate WebUI frontend the callback runs on the frontend's public origin: configure it explicitly.
      if (oidc.redirectUri !== undefined) {
        let url; try { url = new URL(oidc.redirectUri); } catch { url = undefined; }
        if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/api/auth/oidc/callback') throw Error('Invalid OIDC configuration: redirectUri must be https://<WebUI origin>/api/auth/oidc/callback');
      }
      this.#oidc = { issuer: oidc.issuer, clientId: oidc.clientId, clientSecret: oidc.clientSecret, operators: structuredClone(oidc.operators), redirectUri: oidc.redirectUri,
        nativeRedirectUris: [...new Set(oidc.nativeRedirectUris ?? [])],
        scopes: oidc.scopes ? [...new Set(['openid', ...oidc.scopes])].slice(0, 20) : ['openid', 'email', 'profile'] };
      this.#provider = new OidcProvider({ issuer: oidc.issuer, fetch: fetcher, now });
      this.#fetch = fetcher;
      // An `openbao:` reference is resolved at every token exchange: a rotated secret applies without a restart.
      this.#secrets = oidc.clientSecret?.startsWith('openbao:') ? secrets : undefined;
    }
    this.username = passwordAccount ? username : undefined; this.password = passwordAccount ? { ...password } : undefined; this.lifetime = sessionLifetimeMs; this.now = now; this.#persist = persist; this.#persistSessions = persistSessions;
    if (!Array.isArray(sessions)) throw Error('Invalid persisted sessions');
    const seen = new Set();
    for (const entry of sessions) {
      if (seen.has(entry?.hash)) throw Error('Duplicate persisted session');
      seen.add(entry?.hash);
      if (!/^[a-f0-9]{64}$/.test(entry?.hash) || entry.principal !== 'operator' || typeof entry.audience !== 'string' || !entry.audience.startsWith('https://') || !Number.isSafeInteger(entry.expiresAt)) throw Error('Invalid persisted session');
      const { hash, ...session } = entry; this.#sessions.set(hash, session);
    }
  }
  #changeSessions(mutator, { pruneOnly = false } = {}) {
    const work = this.#sessionChanges.then(async () => {
      if (this.#closed) throw deny(503);
      const now = this.now();
      if (pruneOnly && ![...this.#sessions.values()].some(session => session.expiresAt <= now)) return;
      const account = { username: this.username, password: this.password };
      const sessions = new Map([...this.#sessions].filter(([, session]) => session.expiresAt > now).map(([hash, session]) => [hash, { ...session }]));
      const result = mutator(sessions);
      await this.#persistSessions?.([...sessions].map(([hash, session]) => ({ hash, ...session })), account);
      if (this.#closed || account.password !== this.password || account.username !== this.username) throw deny();
      this.#sessions = sessions;
      return result;
    });
    this.#sessionChanges = work.catch(() => {}); return work;
  }
  #pairings = new Map();
  beginPairing(token, audience) {
    const parent = this.#sessionHash(token, audience);
    if (!parent || this.#sessions.get(parent).device) throw deny();
    const now = this.now();
    for (const [key, entry] of this.#pairings) if (entry.expiresAt <= now || entry.parent === parent) this.#pairings.delete(key);
    if (this.#pairings.size >= 128) throw deny(429);
    const code = randomBytes(24).toString('base64url');
    this.#pairings.set(digest(code), { parent, audience, expiresAt: now + 60000 });
    return { code, expiresAt: now + 60000 };
  }
  redeemPairing(code, audience) {
    if (typeof code !== 'string' || !/^[\w-]{32}$/.test(code)) throw deny();
    const entry = this.#pairings.get(digest(code));
    if (!entry || entry.audience !== audience) throw deny();
    this.#pairings.delete(digest(code));
    return this.#changeSessions(sessions => {
      if (entry.expiresAt <= this.now() || sessions.get(entry.parent)?.audience !== audience) throw deny();
      const session = this.#issueSession(sessions, audience);
      sessions.get(digest(session.token)).device = randomBytes(16).toString('hex');
      return session;
    });
  }
  devices(token, audience) {
    const parent = this.#sessionHash(token, audience);
    if (!parent || this.#sessions.get(parent).device) throw deny();
    return [...this.#sessions.values()].filter(s => s.device && s.audience === audience && s.expiresAt > this.now())
      .map(({ device, expiresAt }) => ({ device, expiresAt }));
  }
  revokeDevice(token, audience, device) {
    return this.#changeSessions(sessions => {
      const parent = sessions.get(this.#sessionHash(token, audience));
      if (!parent || parent.device || typeof device !== 'string' || !device) throw deny();
      for (const [key, s] of sessions) if (s.device === device && s.audience === audience) sessions.delete(key);
    });
  }
  methods() { return [...(this.password ? ['password'] : []), ...(this.#oidc ? ['oidc'] : [])]; }
  /** Native app sign-in through the system browser is available only with configured app return URIs. */
  nativeOidc() { return !!this.#oidc?.nativeRedirectUris.length; }
  pruneExpiredSessions() { return this.#changeSessions(() => {}, { pruneOnly: true }); }
  #sessionHash(token, audience) {
    if (!this.authenticate(token, audience)) return undefined;
    return digest(token);
  }
  #issueSession(sessions, audience, replaces) {
    // Rotate only the session this browser actually holds, in the same commit as the new token.
    if (replaces) {
      if (sessions.get(replaces)?.audience !== audience) throw deny();
      sessions.delete(replaces);
    }
    const token = randomBytes(32).toString('base64url'); const expiresAt = this.now() + this.lifetime;
    sessions.set(digest(token), { principal: 'operator', audience, expiresAt });
    return { token, expiresAt, principal: 'operator' };
  }
  async login(username, password, { audience, client, previousToken }) {
    if (this.#closed) throw deny(503);
    if (!this.password) throw deny();
    if (typeof audience !== 'string' || !audience.startsWith('https://') || typeof client !== 'string' || client.length > 200) throw deny();
    const now = this.now();
    for (const [key, value] of this.#limits) if (value.until <= now) this.#limits.delete(key);
    const key = digest(client); const limit = this.#limits.get(key);
    if ((limit?.attempts ?? 0) >= 5 || this.#inflight >= 4 || this.#limits.size >= 2048 && !limit) throw deny(429);
    this.#limits.set(key, { attempts: (limit?.attempts ?? 0) + 1, until: limit?.until ?? now + 60000 });
    const replaces = this.#sessionHash(previousToken, audience);
    this.#inflight++;
    try {
      const candidate = typeof password === 'string' && password.length <= 1024 ? password : '';
      const accountPassword = this.password;
      const actual = await scrypt(candidate, accountPassword.salt, 64);
      const valid = timingSafeEqual(actual, Buffer.from(accountPassword.hash, 'hex'));
      if (!valid || accountPassword !== this.password || username !== this.username || this.#closed) throw deny();
      // Rate-limit successful logins too: a known password is not a resource quota bypass.
      return await this.#changeSessions(sessions => {
        if (accountPassword !== this.password || username !== this.username) throw deny();
        return this.#issueSession(sessions, audience, replaces);
      });
    } finally { this.#inflight--; }
  }
  authenticate(token, audience) {
    if (this.#closed || typeof token !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(token)) return null;
    const key = digest(token); const session = this.#sessions.get(key);
    if (!session || session.audience !== audience || session.expiresAt <= this.now()) return null;
    return { principal: session.principal, expiresAt: session.expiresAt };
  }
  renew(token, audience) {
    return this.#changeSessions(sessions => {
      if (!this.authenticate(token, audience)) throw deny();
      const session = sessions.get(digest(token));
      session.expiresAt = this.now() + this.lifetime;
      return { principal: session.principal, expiresAt: session.expiresAt };
    });
  }
  account(token, audience) {
    if (!this.authenticate(token, audience)) throw deny();
    return { username: this.username, editable: typeof this.#persist === 'function' && !!this.password };
  }
  changeCredentials(token, { audience, client }, { username, currentPassword, newPassword }) {
    const work = this.#changes.then(async () => {
      if (!this.#persist || !this.password || !this.authenticate(token, audience)) throw deny();
      if (typeof username !== 'string' || !username.trim() || username.trim().length > 100) throw Object.assign(Error('Username must be 1–100 characters'), { status: 400 });
      let confirmation;
      try { confirmation = await this.login(this.username, currentPassword, { audience, client }); }
      catch (error) { if (error.status === 401) throw Object.assign(Error('Current password is incorrect'), { status: 400 }); throw error; }
      await this.revoke(confirmation.token, audience);
      let password = this.password;
      if (newPassword !== undefined && newPassword !== '') {
        try { password = await passwordRecord(newPassword); }
        catch { throw Object.assign(Error('New password must be 12–1024 characters'), { status: 400 }); }
      }
      const commit = this.#sessionChanges.then(async () => {
        if (this.#closed || !this.authenticate(token, audience)) throw deny();
        const config = { username: username.trim(), password, sessionLifetimeMs: this.lifetime };
        await this.#persist(config);
        this.username = config.username; this.password = password; this.#sessions.clear();
        return { changed: true, signInRequired: true };
      });
      this.#sessionChanges = commit.catch(() => {}); return commit;
    });
    this.#changes = work.catch(() => {}); return work;
  }
  revoke(token, audience) {
    return this.#changeSessions(sessions => {
      if (this.authenticate(token, audience)) sessions.delete(digest(token));
    });
  }
  /** OpenID Connect authorization code flow with PKCE, state, nonce and a browser binding.
   * Returns the provider URL and a binding value the transport stores in a short-lived cookie.
   * `native` ({ redirectUri, codeChallenge, codeChallengeMethod, state }) starts a native app sign-in in the
   * system browser: the provider still returns to the configured backend callback, which then hands the app a
   * single-use return grant bound to the app's own S256 PKCE challenge instead of a browser session. */
  async oidcStart({ audience, redirectUri, native, previousToken }) {
    if (this.#closed) throw deny(503);
    redirectUri = this.#oidc?.redirectUri ?? redirectUri;
    if (!this.#oidc || typeof audience !== 'string' || !audience.startsWith('https://') || typeof redirectUri !== 'string' || !this.#oidc.redirectUri && !redirectUri.startsWith(audience + '/')) throw deny();
    if (native !== undefined) {
      if (!this.nativeOidc()) throw Object.assign(Error('Native sign-in is not enabled'), { status: 404 });
      // Exact string match against configuration: no prefix, wildcard or normalisation.
      if (!native || typeof native !== 'object' || !this.#oidc.nativeRedirectUris.includes(native.redirectUri) || native.codeChallengeMethod !== 'S256' ||
          typeof native.codeChallenge !== 'string' || !PKCE_CHALLENGE.test(native.codeChallenge) || typeof native.state !== 'string' || !APP_STATE.test(native.state))
        throw Object.assign(Error('Invalid native sign-in request'), { status: 400 });
      native = { redirectUri: native.redirectUri, codeChallenge: native.codeChallenge, state: native.state };
    }
    const now = this.now();
    for (const [key, value] of this.#pending) if (value.expiresAt <= now) this.#pending.delete(key);
    if (this.#pending.size >= 256) throw deny(429);
    // A SameSite=Strict session cookie may be absent on the callback. Bind replacement
    // to the session proved at start, never to a cookie that appears later on the callback.
    const replaces = native ? undefined : this.#sessionHash(previousToken, audience);
    const { authorization_endpoint: endpoint } = await this.#provider.discovery();
    if (typeof endpoint !== 'string') throw Error('OIDC provider has no authorization endpoint');
    const state = randomToken(), nonce = randomToken(), verifier = randomToken(), binding = randomToken();
    this.#pending.set(state, { nonce, verifier, audience, redirectUri, binding: digest(binding), expiresAt: now + 600000, ...(native ? { native } : {}), replaces });
    const url = new URL(endpoint);
    for (const [key, value] of Object.entries({ response_type: 'code', client_id: this.#oidc.clientId, redirect_uri: redirectUri, scope: this.#oidc.scopes.join(' '),
      state, nonce, code_challenge: pkceChallenge(verifier), code_challenge_method: 'S256' })) url.searchParams.set(key, value);
    return { url: url.href, binding };
  }
  async oidcComplete({ audience, redirectUri, state, code, binding, client }) {
    if (this.#closed) throw deny(503);
    redirectUri = this.#oidc?.redirectUri ?? redirectUri;
    const pending = typeof state === 'string' ? this.#pending.get(state) : undefined;
    // One attempt per state: a replayed or foreign callback finds nothing.
    if (pending) this.#pending.delete(state);
    void client;
    if (!this.#oidc || !pending || pending.expiresAt <= this.now() || pending.audience !== audience || pending.redirectUri !== redirectUri ||
        typeof binding !== 'string' || digest(binding) !== pending.binding) throw deny();
    // From here on this browser provably started the attempt: a native attempt's failure goes back to the app.
    const native = pending.native;
    try { return await this.#completeOidc({ pending, code, redirectUri, audience }); }
    catch (error) {
      if (!native) throw error;
      throw Object.assign(deny([403, 429, 503].includes(error.status) ? error.status : 401), { nativeReturn: { redirectUri: native.redirectUri, state: native.state } });
    }
  }
  async #completeOidc({ pending, code, redirectUri, audience }) {
    if (typeof code !== 'string' || !code || code.length > 4096) throw deny();
    const { token_endpoint: endpoint } = await this.#provider.discovery();
    const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: this.#oidc.clientId, code_verifier: pending.verifier });
    const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
    let clientSecret = this.#oidc.clientSecret;
    if (this.#secrets) { try { clientSecret = await this.#secrets.secret(clientSecret); } catch { throw deny(503); } }
    if (clientSecret) headers.authorization = 'Basic ' + Buffer.from(encodeURIComponent(this.#oidc.clientId) + ':' + encodeURIComponent(clientSecret)).toString('base64');
    const response = await this.#fetch(endpoint, { method: 'POST', headers, body: form, redirect: 'error', signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw deny();
    let tokens; try { tokens = JSON.parse(await response.text()); } catch { throw deny(); }
    const claims = await this.#provider.verify(tokens?.id_token, { audience: this.#oidc.clientId });
    if (claims.nonce !== pending.nonce || Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== this.#oidc.clientId) throw deny();
    if (!matchesPrincipal(claims, this.#oidc.operators)) throw deny(403);
    if (pending.native) {
      // No browser session for a native attempt: only an opaque, short-lived, single-use grant that is
      // useless without the app's PKCE verifier. Provider tokens never leave this method.
      if (this.#closed) throw deny(503);
      const now = this.now();
      for (const [key, value] of this.#grants) if (value.expiresAt <= now) this.#grants.delete(key);
      if (this.#grants.size >= 256) throw deny(429);
      const grant = randomToken();
      this.#grants.set(digest(grant), { audience, redirectUri: pending.native.redirectUri, codeChallenge: pending.native.codeChallenge, expiresAt: now + NATIVE_GRANT_LIFETIME_MS });
      return { native: { redirectUri: pending.native.redirectUri, code: grant, state: pending.native.state } };
    }
    return this.#changeSessions(sessions => this.#issueSession(sessions, audience, pending.replaces));
  }
  /** Redeems a native return grant (single use, even when it fails) with the app's PKCE verifier for a
   * normal audience-bound operator session, exactly like a password or browser SSO sign-in. */
  async nativeExchange({ audience, code, codeVerifier, redirectUri }) {
    if (this.#closed) throw deny(503);
    const key = typeof code === 'string' && /^[A-Za-z0-9_-]{43}$/.test(code) ? digest(code) : undefined;
    const grant = key ? this.#grants.get(key) : undefined;
    if (grant) this.#grants.delete(key);
    // RFC 7636: verifier of 43–128 unreserved characters; the challenge is compared in constant time.
    if (!this.nativeOidc() || !grant || grant.expiresAt <= this.now() || grant.audience !== audience || grant.redirectUri !== redirectUri ||
        typeof codeVerifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier) ||
        !timingSafeEqual(Buffer.from(pkceChallenge(codeVerifier)), Buffer.from(grant.codeChallenge))) throw deny();
    return this.#changeSessions(sessions => this.#issueSession(sessions, audience));
  }
  stop() { this.#closed = true; this.#pairings.clear(); this.#sessions.clear(); this.#limits.clear(); this.#pending.clear(); this.#grants.clear(); }
}
