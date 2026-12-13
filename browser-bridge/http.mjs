// @ts-check
import { BridgeError } from './service.mjs';

export const PREFIX = '/api/browser/v1/';
const EXTENSION_ORIGIN = /^(chrome-extension|moz-extension):\/\/[a-z0-9-]+$/i;

async function body(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new BridgeError('INVALID', 'JSON required', 415);
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 8192) throw new BridgeError('INVALID', 'Request too large', 413); chunks.push(chunk); }
  try { const value = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (value && typeof value === 'object' && !Array.isArray(value)) return value; } catch { /* below */ }
  throw new BridgeError('INVALID', 'Invalid JSON object');
}

/**
 * Device-side HTTPS endpoints, delegated by the dashboard gateway before its
 * same-origin WebUI checks. Only extension origins (or none) are accepted;
 * operator actions (issue/approve/revoke) are not reachable here.
 */
export async function handleDeviceRequest(bridge, req, res) {
  const send = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); };
  try {
    const origin = req.headers.origin;
    if (origin && !EXTENSION_ORIGIN.test(origin)) throw new BridgeError('REFUSED', 'Origin refused', 403);
    if (origin) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'POST'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.writeHead(204); res.end(); return;
    }
    const address = req.socket?.remoteAddress ?? 'unknown';
    const url = new URL(req.url, 'https://bridge.invalid');
    if (req.method === 'POST' && url.pathname === PREFIX + 'pairings/claim') return send(200, await bridge.claimFrom(() => body(req), address));
    if (req.method === 'POST' && url.pathname === PREFIX + 'tickets') {
      const auth = String(req.headers.authorization ?? '');
      return send(200, await bridge.ticket(auth.startsWith('Bearer ') ? auth.slice(7) : '', address));
    }
    throw new BridgeError('NOT_FOUND', 'Not found', 404);
  } catch (error) {
    if (!req.complete) res.setHeader('Connection', 'close');
    send(error.status ?? 500, { error: error instanceof BridgeError ? error.message : 'Browser bridge request failed', code: error.code ?? 'ERROR' });
  }
}
