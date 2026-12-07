import { open, constants } from 'node:fs/promises';
import path from 'node:path';
import { McpGateway } from './service.mjs';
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

export default {
  apiVersion: 1,
  async activate(api) {
    const config = await readPrivateJson(path.join(api.home, 'mcp-gateway.json'));
    const store = new Store(path.join(api.home, 'mcp-gateway/orders.json'), { version: 1, orders: [] }); await store.load();
    // Orders that were active when the agent stopped stay addressable; the host replays or fails their inputs.
    const access = new Store(path.join(api.home, 'mcp-gateway/identities.json'), { version: 1, identities: {} }); await access.load();
    const guarded = api.externalMcpToolGuard === 1;
    if (!guarded && Object.values(access.read().identities).some(identity => identity?.tools !== null)) {
      throw Error('MCP tool restrictions are saved, but this Core cannot enforce them. Upgrade Core before starting the gateway.');
    }
    const gateway = new McpGateway({ config, store, access });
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
