import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { validUsername } from './browser-sign-in.mjs';
import { BROWSER_ACCOUNT_INPUT_ERROR, MAX_BROWSER_PASSWORD_BYTES, MIN_BROWSER_PASSWORD_LENGTH, validBrowserPassword } from './browser-account-store.mjs';

// Standalone issuer page: no dashboard bundle, remote fonts, scripts or external requests.
const css = `
:root { color-scheme: light dark; --bg: #f3f5f8; --card: #fff; --text: #152034; --muted: #4a5970; --line: #77869b; --accent: #2052ba; --hover: #163d90; --on-accent: #fff; }
@media (prefers-color-scheme: dark) { :root { --bg: #101621; --card: #192333; --text: #edf2fb; --muted: #afbcd0; --line: #8393ac; --accent: #a9c5ff; --hover: #c9daff; --on-accent: #11254e; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: clamp(1rem, 5vw, 3rem); background: var(--bg); color: var(--text); font: 1rem/1.5 system-ui, sans-serif; }
main { width: min(100%, 29rem); padding: clamp(1.25rem, 5vw, 2rem); background: var(--card); border: 1px solid var(--line); border-radius: 1rem; box-shadow: 0 1rem 2.5rem #0002; }
.brand { color: var(--accent); font-weight: 700; font-size: .875rem; margin: 0 0 .5rem; }
h1 { margin: 0; font-size: clamp(1.5rem, 5vw, 2rem); line-height: 1.2; }
p { margin: .75rem 0 0; }
.description, .hint { color: var(--muted); }
form { margin-top: 1.5rem; display: grid; gap: 1rem; }
.field { display: grid; gap: .35rem; }
label { font-weight: 600; }
.hint { margin: 0; font-size: .875rem; }
input:not([type=hidden]), button { font: inherit; width: 100%; min-height: 2.75rem; border-radius: .5rem; padding: .5rem .75rem; }
input:not([type=hidden]) { color: var(--text); background: var(--card); border: 1px solid var(--line); }
button { color: var(--on-accent); background: var(--accent); border: 1px solid transparent; font-weight: 700; cursor: pointer; }
button:hover { background: var(--hover); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
`;
const styleHash = createHash('sha256').update(css).digest('base64');

export const ACCOUNT_SETUP_PATH = '/hayate-oauth/account';
const headers = {
  // Keep the browser's Origin on same-origin form POSTs; never send a referrer cross-origin.
  'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
  'content-security-policy': `default-src 'none'; style-src 'sha256-${styleHash}'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
};

const SETUP_TTL_MS = 5 * 60_000;
const SETUP_LIMIT = 32;
const validToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const digest = value => createHash('sha256').update(value).digest();

export function browserAccountSetup({ accounts, origin, ownerKeyDigest, now = Date.now }) {
  const tickets = new Map();
  const validOwner = key => validToken(key) && timingSafeEqual(digest(key), ownerKeyDigest);
  const issue = () => {
    const time = now();
    for (const [hash, expiry] of tickets) if (expiry <= time) tickets.delete(hash);
    if (tickets.size >= SETUP_LIMIT) return null;
    const ticket = randomBytes(32).toString('base64url');
    tickets.set(digest(ticket).toString('hex'), time + SETUP_TTL_MS);
    return `${origin}${ACCOUNT_SETUP_PATH}?ticket=${ticket}`;
  };
  const handle = async (req, res, readForm, url) => {
    const page = (status, body, extra) => {
      res.writeHead(status, { ...headers, ...extra });
      res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>MCP account setup · Hayate</title><style>${css}</style></head><body><main><p class="brand">Hayate · MCP</p><h1>MCP account setup</h1>${body}</main></body></html>`);
    };
    if (req.method === 'POST' && req.headers.authorization !== undefined) {
      // Server-to-server only. Browser requests must use the same-origin form branch.
      const auth = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization);
      if (req.headers.origin !== undefined || !validOwner(auth?.[1])) return page(403, '<p>Gateway owner authentication failed.</p>');
      const setupUrl = issue();
      if (!setupUrl) return page(429, '<p>Too many pending setup sessions.</p>');
      res.writeHead(201, { ...headers, 'content-type': 'application/json' });
      return res.end(JSON.stringify({ url: setupUrl }));
    }
    if (req.method === 'GET') {
      const ticket = url.searchParams.get('ticket');
      if (ticket !== null && (!validToken(ticket) || !(tickets.get(digest(ticket).toString('hex')) > now()))) return page(403, '<p>Setup link expired or already used.</p>');
      const authorizationField = ticket === null
        ? '<div class="field"><label for="ownerKey">Gateway owner setup key</label><input id="ownerKey" type="password" name="ownerKey" autocomplete="off" required maxlength="43"></div>'
        : `<input type="hidden" name="ticket" value="${ticket}">`;
      return page(200, `<p class="description">Set up browser sign-in for your MCP client. Saving a new password revokes previous access tokens.</p><form method="post" action="${ACCOUNT_SETUP_PATH}">
      ${authorizationField}
      <div class="field"><label for="username">Username</label><input id="username" name="username" autocomplete="username" required maxlength="128"></div>
      <div class="field"><label for="password">New password</label><input type="password" name="password" id="password" autocomplete="new-password" required minlength="${MIN_BROWSER_PASSWORD_LENGTH}" maxlength="${MAX_BROWSER_PASSWORD_BYTES}" aria-describedby="password-hint"><p id="password-hint" class="hint">At least ${MIN_BROWSER_PASSWORD_LENGTH} characters.</p></div>
      <button type="submit">Save account</button></form>`);
    }
    if (req.method !== 'POST') return page(405, '<p>Method not allowed.</p>', { allow: 'GET, POST' });
    // Require the browser's exact Origin on every write; missing, null and cross-origin fail closed.
    if (req.headers.origin !== origin) return page(403, '<p>Invalid setup origin.</p>');
    const form = await readForm(req, (status, _body, extra) => page(status, '<p>Invalid setup form.</p>', extra));
    if (!form) return;
    const ticket = form.get('ticket');
    const ticketHash = validToken(ticket) ? digest(ticket).toString('hex') : undefined;
    const ticketExpiry = ticketHash && tickets.get(ticketHash);
    if (ticket !== null ? !(ticketExpiry && ticketExpiry > now()) : !validOwner(form.get('ownerKey'))) {
      return page(403, '<p>Gateway owner authentication failed.</p>');
    }
    const username = form.get('username'), password = form.get('password');
    if (!validUsername(username) || !validBrowserPassword(password)) {
      return page(400, `<p>${BROWSER_ACCOUNT_INPUT_ERROR}</p>`);
    }
    // Consume before the first await so parallel submissions cannot reuse the ticket.
    if (ticketHash) tickets.delete(ticketHash);
    try { await accounts.set(username, password); }
    catch { return page(503, '<p>Could not save the account. Try again or contact the gateway administrator.</p>'); }
    return page(200, '<p>Account saved. Return to your MCP client and start sign-in.</p>');
  };
  return Object.assign(handle, { issue });
}
