import { scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const SUBJECT = /^[a-zA-Z0-9._-]{1,128}$/;
const escapeHtml = value => value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export const validUsername = value => typeof value === 'string' && /^[^\s\p{C}]{1,128}$/u.test(value);

export function browserAccount(value) {
  const { id, username, salt, hash } = value ?? {};
  if (typeof id !== 'string' || !SUBJECT.test(id) || !validUsername(username) || typeof salt !== 'string' || !/^[a-f0-9]{32}$/.test(salt)
    || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw Error('Invalid bundled OAuth browser account');
  return { subject: `user:${id}`, username, salt: Buffer.from(salt, 'hex'), hash: Buffer.from(hash, 'hex') };
}

export class BrowserSignIn {
  #codes; #origin; #path; #account; #now; #cookie; #suffix; #busy = false; #failures = 0; #retryAt = 0;
  constructor({ codes, origin, path, account, now }) {
    this.#codes = codes; this.#origin = origin; this.#path = path; this.#account = account; this.#now = now;
    const secure = origin.startsWith('https:');
    this.#cookie = secure ? '__Host-hayate-mcp-login' : 'hayate-mcp-login';
    this.#suffix = `; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
  }
  #headers = {
    // A strict Origin check needs same-origin POSTs to retain their browser Origin.
    'cache-control': 'no-store', 'referrer-policy': 'same-origin', 'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' http://127.0.0.1:* http://[::1]:* https:",
  };
  #page(res, status, text, headers = {}) {
    res.writeHead(status, { ...this.#headers, 'content-type': 'text/html; charset=utf-8', ...headers });
    res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>MCP sign-in</title><main><h1>MCP sign-in</h1>${text}</main></html>`);
  }
  #prompt(res, transaction, request, status = 200) {
    this.#page(res, status, `${status === 401 ? '<p>Sign-in failed.</p>' : ''}<p>Allow <strong>${escapeHtml(request.clientId)}</strong> to access this MCP server${request.scope ? ` with scope <strong>${escapeHtml(request.scope)}</strong>` : ''}?</p><form method="post" action="${this.#path}"><input type="hidden" name="transaction" value="${transaction}"><p><label>Username <input name="username" autocomplete="username" required maxlength="128"></label></p><p><label>Password <input type="password" name="password" autocomplete="current-password" required maxlength="1024"></label></p><button name="approve" value="yes">Sign in and authorize</button></form>`,
      status === 200 ? { 'set-cookie': `${this.#cookie}=${transaction}; Max-Age=300${this.#suffix}` } : {});
  }
  async handle(req, res, url, readForm) {
    const account = this.#account();
    if (!account) return this.#page(res, 503, '<p>Browser sign-in has not been configured by the gateway owner.</p>');
    if (req.method === 'GET') {
      const transaction = this.#codes.begin(url.searchParams);
      const request = this.#codes.pending(transaction);
      if (!request) return this.#page(res, 400, '<p>Invalid authorization request. Restart sign-in from your MCP client.</p>');
      return this.#prompt(res, transaction, request);
    }
    if (req.method !== 'POST') return this.#page(res, 405, '<p>Method not allowed.</p>', { allow: 'GET, POST' });
    if (req.headers.origin !== this.#origin) return this.#page(res, 403, '<p>Invalid sign-in origin.</p>');
    const form = await readForm(req, (status, _body, headers) => this.#page(res, status, '<p>Invalid sign-in form.</p>', headers));
    if (!form) return;
    const transaction = form.get('transaction'), password = form.get('password'), username = form.get('username');
    const cookies = String(req.headers.cookie ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith(`${this.#cookie}=`));
    const pending = this.#codes.pending(transaction);
    if (!pending || !TOKEN.test(transaction ?? '') || cookies.length !== 1 || cookies[0] !== `${this.#cookie}=${transaction}`
      || form.get('approve') !== 'yes' || !username || username.length > 128 || !password || Buffer.byteLength(password) > 1024) {
      return this.#page(res, 400, '<p>Invalid sign-in form. Restart sign-in from your MCP client.</p>');
    }
    const now = this.#now();
    if (this.#busy || now < this.#retryAt) return this.#page(res, 429, '<p>Too many attempts. Try again shortly.</p>', { 'retry-after': String(Math.max(1, Math.ceil((this.#retryAt - now) / 1000))) });
    this.#busy = true;
    try {
      const result = await derive(password, account.salt, 32);
      if (account !== this.#account()) return this.#page(res, 400, '<p>Account changed. Restart sign-in from your MCP client.</p>');
      if (!timingSafeEqual(result, account.hash) || username !== account.username) {
        this.#failures = Math.min(7, this.#failures + 1);
        this.#retryAt = this.#now() + Math.min(60_000, 500 * 2 ** this.#failures);
        return this.#prompt(res, transaction, pending, 401);
      }
      this.#failures = 0; this.#retryAt = 0;
      const target = this.#codes.approve(transaction, account.subject, account.revision);
      if (!target) return this.#page(res, 400, '<p>Sign-in expired. Restart it from your MCP client.</p>');
      res.writeHead(303, { ...this.#headers, location: target.href, 'set-cookie': `${this.#cookie}=; Max-Age=0${this.#suffix}` });
      res.end();
    } finally { this.#busy = false; }
  }
}
