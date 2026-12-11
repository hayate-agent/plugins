import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readPrivateJson } from '../mcp-gateway/index.mjs';
import { McpGateway } from '../mcp-gateway/service.mjs';
import { loadBrowserAccounts } from '../mcp-gateway/browser-account-store.mjs';
import { Store } from '../shared/store.mjs';
import { HermesOrders, nativeGateway } from './orders.mjs';

import { readMachineGrant } from './machine-grants.mjs';
import { controlState, createControl } from './control.mjs';

export async function start({ dir, config, key, fetcher, nativeFetcher }) {
  const native = nativeGateway({ url: config.nativeUrl, key, fetcher: nativeFetcher });
  const store = new Store(path.join(dir, 'orders.json'), { version: 1, orders: [] });
  const orders = new HermesOrders(store, native);
  const stateControl = controlState(dir);
  await stateControl.load();
  orders.available = () => stateControl.read().enabled;
  const browserAccounts = await loadBrowserAccounts(path.join(dir, 'browser-account.json'), config);
  if (config.managedMachineGrants !== undefined && typeof config.managedMachineGrants !== 'boolean') throw Error('Invalid managedMachineGrants setting');
  const machineGrant = config.managedMachineGrants ? id => readMachineGrant(dir, id) : undefined;
  const gateway = new McpGateway({ config, browserAccounts, orderBackend: orders, fetch: fetcher, machineGrant });
  await store.load();
  // Bind durable run IDs to this exact upstream; changing destination must not
  // retarget existing orders (even when two gateways use the same profile name).
  const upstream = new URL(config.nativeUrl).href.replace(/\/$/, '');
  const state = store.read();
  if (state.upstream !== undefined && state.upstream !== upstream) throw Error('Hermes MCP ledger belongs to a different upstream');
  if (state.upstream === undefined) {
    if (state.orders.length) throw Error('Hermes MCP ledger has no upstream binding');
    await store.change(data => { data.upstream = upstream; });
  }
  await orders.recover();
  await gateway.listen();
  let control;
  return {
    port: gateway.port,
    async bindOwnerSocket() { control ??= await createControl(dir, gateway, stateControl); },
    async close() { try { await control?.close(); } finally { await gateway.close(); await stateControl.stop(); await store.stop(); } },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    // The launcher takes the profile ledger lock before handing control to Node.
    const dir = process.argv[2];
    const config = await readPrivateJson(path.join(dir, 'config.json'));
    const { apiKey } = await readPrivateJson(path.join(dir, 'native-key.json'));
    const srv = await start({ dir, config, key: apiKey });
    try { await srv.bindOwnerSocket(); } catch (error) { await srv.close(); throw error; }
    let closing = false;
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
      if (closing) return;
      closing = true;
      try { await srv.close(); } catch { process.exitCode = 1; }
    });
  } catch {
    console.error('Hermes MCP could not start: check the profile configuration, private files and listener.');
    process.exitCode = 1;
  }
}
