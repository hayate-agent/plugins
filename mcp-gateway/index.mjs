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
    const store = new Store(path.join(api.home, 'mcp-gateway/orders.json'), { version: 1, orders: [], submissions: {} }); await store.load();
    // Orders that were active when the agent stopped stay addressable; the host replays or fails their inputs.
    const gateway = new McpGateway({ config, store });
    api.registerChannel(gateway.channel());
    api.registerService?.('mcp-gateway', 1, { list: () => gateway.operatorList(), stop: id => gateway.operatorStop(id), port: () => gateway.port });
    api.registerCommand({ name: 'mcp-clients', admin: true, help: 'Orders of external MCP clients: list | stop <order id>', async run(args) {
      const [action, id] = args.trim().split(/\s+/);
      if (!action || action === 'list') {
        const orders = gateway.operatorList();
        if (!orders.length) return 'No MCP client orders.';
        return orders.slice(0, 30).map(order => `${order.id}  ${order.client}  ${order.status}${order.stopping ? ' (stopping)' : ''}  ${order.title}`).join('\n');
      }
      if (action === 'stop' && id) { const order = await gateway.operatorStop(id); return `${order.id}: ${order.status}${order.stopping ? ' (stopping)' : ''}`; }
      return 'Usage: /mcp-clients list | stop <order id>';
    } });
    api.onStop(async () => { await gateway.close(); await store.stop(); });
  },
};
