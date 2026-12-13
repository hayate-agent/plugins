import path from 'node:path';
import { Store } from '../shared/store.mjs';
import { HayateAdapter, canonicalOrigin } from '../agent-link/transport.mjs';
import { centralAdapter } from './central.mjs';
import { ops } from './contract.mjs';

const connectionPattern = /^webui-[0-9a-f]{16}$/;
const enrollPath = '/api/work-items/v1/enroll', mcpPath = '/api/work-items/v1/mcp';
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

/** Each paired WebUI is one native Work Items provider. Credentials stay in the local vault. */
export async function centralLinkEnrollment({ home, items, credentials }) {
  const state = new Store(path.join(home, 'work-items/central-links.json'), { version: 1, links: {} });
  await state.load();
  const inFlight = new Set();
  const names = Object.fromEntries(Object.keys(ops).map(op => [op, op]));
  const register = (id, origin, caFile) => {
    if (items.connections().some(c => c.id === id)) return;
    const transport = new HayateAdapter([{ origin, ...(caFile ? { caFile } : {}) }]);
    const mcpTools = { async call(op, args, { signal } = {}) {
      const record = state.read().links[id];
      if (!record) throw Error('Work Items connection unavailable');
      const mcp = await credentials.withSecret('operator', record.credential, token => transport.call(origin, mcpPath,
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: op, arguments: args } }, token, signal));
      if (mcp?.jsonrpc !== '2.0' || mcp.id !== 1) throw Error('Invalid Work Items result');
      if (mcp.result?.structuredContent) return mcp.result.structuredContent;
      return JSON.parse(mcp.result?.content?.find(c => c.type === 'text')?.text ?? 'null');
    } };
    items.register({ id, provider: 'webui', label: `WebUI (${new URL(origin).host})`, adapter: centralAdapter(mcpTools, { id, names }) });
  };
  for (const [id, record] of Object.entries(state.read().links)) if (connectionPattern.test(id)) register(id, record.origin, record.caFile);
  return {
    stop: () => state.stop(),
    async connect(input, { origin, caFile } = {}) {
      const { connection: id, endpoint, code } = input;
      origin = canonicalOrigin(origin);
      if (input.operation !== 'connect' || typeof id !== 'string' || !connectionPattern.test(id) || endpoint !== origin + enrollPath || typeof code !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(code)) throw Error('Invalid Work Items enrollment');
      if (inFlight.has(id)) throw Error('Work Items enrollment already running');
      inFlight.add(id);
      try {
        const existing = state.read().links[id];
        if (existing && existing.origin !== origin || !existing && items.connections().some(c => c.id === id)) throw Error('Work Items connection conflicts with an existing provider');
        const transport = new HayateAdapter([{ origin, ...(caFile ? { caFile } : {}) }]);
        const grant = await transport.call(origin, enrollPath, { code }, undefined, AbortSignal.timeout(10000));
        if (grant.connection !== id || grant.mcpUrl !== origin + mcpPath || typeof grant.token !== 'string' || !tokenPattern.test(grant.token) || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now()) throw Error('Invalid Work Items enrollment response');
        const credential = await credentials.put('operator', { kind: 'token', label: `Work Items ${id}`, value: grant.token, ...(existing ? { id: existing.credential } : {}) });
        try { await state.change(s => { s.links[id] = { origin, credential: credential.id, ...(caFile ? { caFile } : {}) }; }); }
        catch (error) { if (!existing) await credentials.remove('operator', credential.id); throw error; }
        register(id, origin, caFile);
        return { connected: true, connection: id };
      } finally { inFlight.delete(id); }
    },
  };
}
