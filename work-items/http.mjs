export class WorkError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
export const fail = (code, message) => { throw new WorkError(code, message); };
export const unsupported = (operation) => fail('unsupported', `${operation} is not available on this connection`);
export const enc = (value) => encodeURIComponent(value);
export const query = (params) => new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined)).toString();
export const has = (object, key) => Object.hasOwn(object, key);
export const patch = (input, map) => Object.fromEntries(Object.entries(map).filter(([key]) => has(input, key)).map(([key, target]) => [target, input[key]]));

export function client({ base, secret, authorization = token => `Bearer ${token}`, fetchImpl = fetch }) {
  const root = new URL(base);
  if (root.protocol !== 'https:' || root.username || root.password || root.search || root.hash || !root.pathname.endsWith('/')) throw Error('Invalid Work Items API base');
  return async (route, { method = 'GET', body, headers = {}, signal } = {}) => {
    const url = new URL(route, root);
    if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname) || url.username || url.password) fail('provider_error', 'Unexpected API route');
    const write = !['GET', 'HEAD'].includes(method);
    return secret(async token => {
      let res;
      try {
        res = await fetchImpl(url, { method, redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000), headers: { Accept: 'application/json', Authorization: authorization(token), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      } catch { fail(write ? 'uncertain' : 'unavailable', write ? 'Write outcome unknown. Read the source before retrying.' : 'Provider request failed'); }
      if (!res.ok) {
        const code = ({ 400: 'rejected', 401: 'authentication_required', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 412: 'conflict', 422: 'rejected', 429: 'rate_limited' })[res.status];
        fail(code ?? (write ? 'uncertain' : 'provider_error'), `Provider HTTP ${res.status}${!code && write ? '; verify the source before retrying' : ''}`);
      }
      try { const text = await res.text(); return text ? JSON.parse(text) : null; }
      catch { fail(write ? 'uncertain' : 'provider_error', 'Provider response unreadable'); }
    });
  };
}

/** Bound the work; never announce a baseline from an incomplete result. */
export async function collect(first, fetchPage) {
  const rows = [], seen = new Set();
  let cursor = first;
  for (let i = 0; cursor != null && i < 80; i++) {
    if (seen.has(cursor)) fail('provider_error', 'Provider repeated its pagination cursor');
    seen.add(cursor);
    const page = await fetchPage(cursor);
    if (!Array.isArray(page.rows)) fail('provider_error', 'Invalid provider page');
    rows.push(...page.rows);
    cursor = page.next ?? null;
  }
  if (cursor != null) fail('limit_reached', 'Provider pagination limit reached; narrow the query');
  return rows;
}
