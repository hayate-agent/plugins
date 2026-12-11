import { createServer } from 'node:http';
import { chmod, lstat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Store } from '../shared/store.mjs';

// The launcher holds the exclusive profile lock. The private directory, not
// the network listener or an OAuth access token, is the local owner boundary.
export async function createControl(dir, gateway, state) {
  const info = await lstat(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw Error('Private profile directory required');
  const socket = path.join(dir, 'owner.sock');
  const prior = await lstat(socket).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (prior) {
    if (!prior.isSocket() || prior.uid !== process.getuid()) throw Error('Invalid owner socket');
    await unlink(socket);
  }
  const server = createServer(async (req, res) => {
    const reply = (code, value) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(value));
    };
    if (req.headers.origin !== undefined) return reply(403, { error: 'owner socket only' });
    try {
      if (req.method === 'POST' && req.url === '/setup') {
        if (!gateway.hasAccountSetup) return reply(409, { error: 'bundled account setup not configured' });
        const url = gateway.issueAccountSetup();
        return url ? reply(201, { url }) : reply(429, { error: 'too many pending setup sessions' });
      }
      if (req.method === 'POST' && ['/enable', '/disable'].includes(req.url)) {
        await state.change(data => { data.enabled = req.url === '/enable'; });
      } else if (req.method !== 'GET' || req.url !== '/status') return reply(404, { error: 'unknown operation' });
      return reply(200, { enabled: state.read().enabled, accountSetup: gateway.hasAccountSetup });
    } catch { reply(503, { error: 'MCP owner operation unavailable' }); }
  });
  server.headersTimeout = 5_000;
  server.requestTimeout = 5_000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  const close = async () => {
    await new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); });
    await unlink(socket).catch(error => { if (error.code !== 'ENOENT') throw error; });
  };
  try { await chmod(socket, 0o600); } catch (error) { await close(); throw error; }
  return { close };
}

// Preserve availability of already provisioned installations on first upgrade.
export const controlState = dir => new Store(path.join(dir, 'control.json'), { version: 1, enabled: true });
