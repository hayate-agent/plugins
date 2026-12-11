import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Store } from '../shared/store.mjs';
import { WorkItems, ops, problem } from './contract.mjs';
import { Assignments } from './assignments.mjs';
import { client, fail } from './http.mjs';
import { internal } from './internal.mjs';
import { todoist } from './todoist.mjs';
import { planner } from './planner.mjs';
import { jira } from './jira.mjs';

const tokenUrl = tenant => `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`;
function delegated(credentials, c) {
  if (!/^[\da-f-]{36}$/i.test(c.tenantId) || !/^[\da-f-]{36}$/i.test(c.clientId)) throw Error('Planner refresh requires tenantId and clientId');
  let cached; let pending;
  async function refresh() {
    const refreshToken = await credentials.withSecret('operator', c.credential, token => token);
    const use = async clientSecret => {
      let res;
      try {
        res = await fetch(tokenUrl(c.tenantId), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000), body: new URLSearchParams({ client_id: c.clientId, grant_type: 'refresh_token', refresh_token: refreshToken, ...(clientSecret ? { client_secret: clientSecret } : {}) }) });
      } catch { fail('unavailable', 'Microsoft token refresh was not reachable'); }
      if (!res.ok) fail('authentication_required', `Microsoft token refresh failed (HTTP ${res.status})`);
      const data = await res.json();
      if (!data.access_token || !Number.isFinite(data.expires_in)) fail('authentication_required', 'Microsoft token refresh returned no usable access token');
      if (data.refresh_token && data.refresh_token !== refreshToken) await credentials.put('operator', { id: c.credential, label: `${c.id} delegated refresh`, kind: 'token', value: data.refresh_token });
      cached = { token: data.access_token, expires: Date.now() + data.expires_in * 1000 };
      return cached.token;
    };
    return c.clientSecret ? credentials.withSecret('operator', c.clientSecret, use) : use();
  }
  return async consume => {
    if (!cached || cached.expires < Date.now() + 60_000) {
      pending ??= refresh().finally(() => { pending = undefined; });
      await pending;
    }
    try { return await consume(cached.token); } catch (e) { if (e.code === 'authentication_required') cached = undefined; throw e; }
  };
}
function external(c, credentials) {
  if (!c.credential || !credentials) throw Error(`Work Items connection ${c.id} requires the credentials v1 service and a credential ID`);
  const secret = c.provider === 'planner' && c.tenantId ? delegated(credentials, c) : consume => credentials.withSecret('operator', c.credential, consume);
  if (c.provider === 'todoist') {
    if (c.historyDays !== undefined && (!Number.isInteger(c.historyDays) || c.historyDays < 1 || c.historyDays > 90)) throw Error('Todoist historyDays must be 1–90');
    return todoist(client({ base: 'https://api.todoist.com/api/v1/', secret }), c);
  }
  if (c.provider === 'planner') return planner(client({ base: 'https://graph.microsoft.com/v1.0/', secret }), c);
  if (c.provider === 'jira') {
    const url = new URL(c.site);
    if (url.protocol !== 'https:' || !/^[a-z0-9-]+\.atlassian\.net$/i.test(url.hostname) || url.port || url.href !== `${url.origin}/` || !c.email) throw Error('Configure a Jira Cloud origin and account email');
    const authorization = token => `Basic ${Buffer.from(`${c.email}:${token}`).toString('base64')}`;
    return jira(client({ base: `${url.origin}/rest/api/3/`, secret, authorization }), { ...c, site: url.origin });
  }
  throw Error('Unknown bundled Work Items provider; register external adapters via work-items v1');
}
async function readConfig(home) {
  try { return JSON.parse(await readFile(path.join(home, 'work-items.json'), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
}

export default {
  apiVersion: 1, updateAdmission: 'foreground-owned',
  async activate(api) {
    const config = await readConfig(api.home);
    const users = config.internalUsers ?? [{ id: 'operator', name: 'Operator' }];
    if (!Array.isArray(users) || users.some(u => typeof u?.id !== 'string' || !u.id || typeof u.name !== 'string' || !u.name) || new Set(users.map(u => u.id)).size !== users.length) throw Error('Invalid internalUsers');
    const state = new Store(path.join(api.home, 'work-items/internal.json'), { version: 1, projects: [{ id: 'default', title: 'Inbox' }], tasks: [] });
    const eventState = new Store(path.join(api.home, 'work-items/assignments.json'), { version: 1, baselines: [], events: [], sequence: 0 });
    api.onStop(async () => { await Promise.all([state.stop(), eventState.stop()]); });
    await Promise.all([state.load(), eventState.load()]);
    const events = new Assignments(eventState);
    const items = new WorkItems({ defaultConnection: config.defaultConnection ?? 'internal', events });
    items.register({ id: 'internal', provider: 'internal', label: 'Hayate Internal', adapter: internal(state, users) });
    const credentials = api.services.get('credentials');
    for (const c of config.connections ?? []) {
      if (!c || typeof c.id !== 'string' || !/^[\w-]{1,80}$/.test(c.id) || typeof c.provider !== 'string') throw Error('Invalid Work Items connection');
      if (c.enabled === false) continue;
      items.register({ id: c.id, provider: c.provider, label: c.label, adapter: external(c, credentials?.version === 1 ? credentials.implementation : undefined) });
    }
    const stop = new AbortController(); let pending; let timer;
    const poll = () => {
      if (stop.signal.aborted) return Promise.resolve([]);
      if (!api.foregroundWork) throw Error('Work Items polling requires host foreground-work admission');
      pending ??= Promise.resolve().then(() => api.foregroundWork(() => events.poll(items.connections(), stop.signal))).finally(() => { pending = undefined; });
      return pending;
    };
    const interval = config.assignmentPollSeconds ?? 60;
    if (!Number.isSafeInteger(interval) || interval < 0 || (interval > 0 && interval < 60) || interval > 86400) throw Error('assignmentPollSeconds must be 0 or 60–86400');
    if (interval && !api.foregroundWork) throw Error('Work Items polling requires host foreground-work admission');
    api.onStop(async () => { clearInterval(timer); stop.abort(); await pending?.catch(() => {}); });
    api.registerService('work-items', 1, Object.freeze({ registerConnection: c => items.register(c), pollAssignments: poll }));
    for (const [op, [description, parameters]] of Object.entries(ops)) api.registerTool({
      name: `plugin_work_items_${op}`, description, parameters,
      async execute(input, context) {
        try { return JSON.stringify({ ok: true, ...await items.run(op, input, context?.signal) }); }
        catch (e) { return JSON.stringify({ ok: false, error: problem(e) }); }
      },
    });
    if (interval) {
      const tick = () => {
        if (items.connections().some(c => typeof c.adapter.list_my_assignments === 'function')) void poll().catch(() => {});
      };
      timer = setInterval(tick, interval * 1000); timer.unref();
    }
  },
};
