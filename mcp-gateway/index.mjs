import { open, constants } from 'node:fs/promises';
import path from 'node:path';
import { McpGateway } from './service.mjs';
import { loadBrowserAccounts } from './browser-account-store.mjs';
import { Store } from '../shared/store.mjs';

export { McpGateway, validateConfig } from './service.mjs';

/** Reads `<home>/mcp-gateway.json` (private, operator-owned). See mcp-gateway/README.md. */
export async function readPrivateJson(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || stat.mode & 0o077) throw Error(`${path.basename(file)} must be a private operator-owned regular file`);
    return JSON.parse(await handle.readFile('utf8'));
  } finally { await handle.close(); }
}

export async function importOperatorChatHistory(store, history) {
  const rows = history?.orders;
  if (history?.version !== 1 || !Array.isArray(rows) || rows.length > 200 || new Set(rows.map(row => row?.id)).size !== rows.length || rows.some(row =>
    !row || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(row.id) ||
    typeof row.request !== 'string' || !row.request.trim() || row.request.length > 20000 ||
    typeof row.reply !== 'string' || row.reply.length > 200000)) throw Error('Invalid operator MCP chat history');
  const terminal = new Set(['done', 'cancelled', 'failed']);
  const importRows = (data, apply) => {
    let changed = false;
    for (const { id, request, reply } of rows) {
      const order = data.orders.find(value => value.id === id);
      if (!order) continue; // An already pruned ledger entry is never recreated.
      if (!terminal.has(order.status) || (order.request !== undefined && (order.request !== request || order.chatReply !== reply))) throw Error('Conflicting operator MCP chat history');
      if (order.request !== undefined) continue;
      if (apply) Object.assign(order, { request, chatReply: reply });
      changed = true;
    }
    return changed;
  };
  if (importRows(store.read(), false)) await store.change(data => importRows(data, true));
}

export default {
  apiVersion: 1,
  // Track HTTP, operator mutations and stale sweeps before they enter the host channel.
  updateAdmission: 'foreground-owned',
  async activate(api) {
    if (!api.foregroundWork) throw Error('MCP gateway requires host foreground-work admission');
    const config = await readPrivateJson(path.join(api.home, 'mcp-gateway.json'));
    const store = new Store(path.join(api.home, 'mcp-gateway/orders.json'), { version: 1, orders: [] }); await store.load();
    // Optional operator-prepared historical chat import. It changes presentation only: no admission,
    // no status/ownership changes and no release of internal text through hayate_get.
    const history = await readPrivateJson(path.join(api.home, 'mcp-gateway', 'operator-chat-history.json')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (history !== undefined) await importOperatorChatHistory(store, history);
    // Orders that were active when the agent stopped stay addressable; the host replays or fails their inputs.
    const access = new Store(path.join(api.home, 'mcp-gateway/identities.json'), { version: 1, identities: {} }); await access.load();
    const guarded = api.externalMcpToolGuard === 1;
    if (!guarded && Object.values(access.read().identities).some(identity => identity?.tools !== null)) {
      throw Error('MCP tool restrictions are saved, but this Core cannot enforce them. Upgrade Core before starting the gateway.');
    }
    const browserAccounts = await loadBrowserAccounts(path.join(api.home, 'mcp-gateway/browser-account.json'), config);
    const gateway = new McpGateway({ config, store, access, browserAccounts, foregroundWork: api.foregroundWork,
      ...(config.webuiAdmission === true && { admission: input => {
        const service=api.services?.get('webui-admission');
        if (service?.version!==1) throw Error('WebUI intake unavailable');
        return service.implementation.check(input);
      } }),
      workspace: () => { const service = api.services?.get('workspaces'); return service?.version === 1 ? service.implementation : undefined; },
      project: order => {
        const service = api.services?.get('workspaces');
        if (service?.version === 1 && typeof service.implementation.projectMcpOrder === 'function') return service.implementation.projectMcpOrder(order);
      } });
    api.registerChannel(gateway.channel());
    api.registerService?.('mcp-gateway', 1, { list: () => gateway.operatorList(), overview: () => gateway.operatorOverview(), get: id => gateway.operatorGet(id), stop: id => gateway.operatorStop(id),
      ...(guarded ? { identities: () => gateway.operatorIdentities(), setTools: (id, tools) => gateway.operatorSetTools(id, tools),
        allowsTool: (key, tool) => gateway.allowsTool(key, tool) } : {}), port: () => gateway.port });
    const usage = 'Usage: /mcp-clients list | stop <order id> | tools [<identity id> inherit|none|tool1,tool2]';
    api.registerCommand({ name: 'mcp-clients', admin: true, help: 'External MCP orders and per-identity tool access', async run(args, context) {
      const [action, id, ...tail] = args.trim().split(/\s+/);
      if (action === 'tools') {
        if (context?.operatorAuthorized !== true) return 'Operator only.';
        if (!guarded) return 'This Core does not support enforcing MCP tool restrictions.';
        let identity = id, value = tail.join(' ');
        const rows = gateway.operatorIdentities().identities;
        const label = row => `${row.client} · ${row.oauthClientId || row.subject} · ${row.tools === null ? 'inherit' : row.tools.join(', ') || 'none'}`;
        if (!id && context.ui && rows.length) {
          identity = await context.ui.select('MCP tool access: choose an identity', rows.map(row => ({ id: row.id, label: label(row) })));
          const current = rows.find(row => row.id === identity);
          if (!current) return 'No change.';
          value = await context.ui.prompt(`Tools for ${label(current)} — enter inherit, none, or comma-separated tool names`);
          if (!value?.trim()) return 'No change.';
        } else if (!id) return rows.map(row => `${row.id}  ${label(row)}`).join('\n') || 'No authenticated MCP identities yet.';
        if (!value) return usage;
        const tools = value.trim() === 'inherit' ? null : value.trim() === 'none' ? [] : value.split(/[\s,]+/).filter(Boolean);
        await gateway.operatorSetTools(identity, tools);
        return `MCP tool settings saved: ${tools === null ? 'inherit' : tools.join(', ') || 'none'}`;
      }
      if (!action || action === 'list') {
        const orders = gateway.operatorList();
        if (!orders.length) return 'No MCP client orders.';
        return orders.slice(0, 30).map(order => `${order.id}  ${order.client}  ${order.status}${order.stopping ? ' (stopping)' : ''}  ${order.title}`).join('\n');
      }
      if (action === 'stop' && id) { const order = await gateway.operatorStop(id); return `${order.id}: ${order.status}${order.stopping ? ' (stopping)' : ''}`; }
      return usage;
    } });
    api.onStop(async () => { await gateway.close(); await Promise.all([store.stop(), access.stop()]); });
  },
};
