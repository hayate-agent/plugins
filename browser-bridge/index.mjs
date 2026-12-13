// @ts-check
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { BrowserBridge, BridgeError } from './service.mjs';
import { handleDeviceRequest } from './http.mjs';
export { BrowserBridge, BridgeError };

const OPERATIONS = ['click', 'fill', 'select', 'press', 'scroll', 'navigate', 'back', 'forward'];
const requestId = { type: 'string', description: 'Optional idempotency key. Reusing it returns the retained receipt instead of executing again.' };

/** Tools for one model call. The binding is the host session key, never a model-supplied task ID. */
export function browserTools(bridge, owner = 'operator') {
  const run = fn => async (input, { sessionKey, signal }) => {
    if (signal?.aborted) throw Error('Browser operation cancelled');
    try { return JSON.stringify(await fn(input, sessionKey, signal)); }
    catch (error) { if (error instanceof BridgeError) return JSON.stringify({ status: 'failed', error: { code: error.code, message: error.message } }); throw error; }
  };
  const tool = (name, description, properties, required, fn) => ({ name, description, parameters: { type: 'object', additionalProperties: false, properties, required }, execute: run(fn) });
  const screenshot = tool('plugin_browser_screenshot', 'Capture a task-owned Chromium tab as a native image. Requires an installed Chromium extension with the debugger permission granted. Chromium does not support requesting debugger as an optional permission. Firefox is unsupported. Retried request IDs never capture again; retained receipts do not retain image bytes.',
    { tabHandle: { type: 'string' }, requestId, timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000 } }, ['tabHandle'], () => {});
  const screenshotExecute = async (input, { sessionKey, signal }) => {
    if (signal?.aborted) throw Error('Browser operation cancelled');
    try {
      const receipt = await bridge.command(sessionKey, { tabHandle: input.tabHandle, operation: 'screenshot', args: {}, requestId: input.requestId, timeoutMs: input.timeoutMs, signal });
      if (receipt.status !== 'completed') return JSON.stringify(receipt);
      const { result, ...metadata } = receipt;
      if (receipt.duplicate && !result?.base64) return JSON.stringify({ ...metadata, imageAvailable: false, note: 'Image bytes are not retained; no new capture was performed.' });
      const data = result?.base64;
      // Below the bridge's 4 MiB WebSocket envelope ceiling and Core image limit.
      if (result?.mime !== 'image/png' || typeof data !== 'string' || !data.length || data.length > 3 * 1024 * 1024 || data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || !Buffer.from(data, 'base64').subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
        return JSON.stringify({ ...metadata, status: 'failed', error: { code: 'INVALID_SCREENSHOT', message: 'Expected PNG screenshot up to 3 MiB base64; capture was not repeated.' } });
      }
      return { content: [{ type: 'text', text: JSON.stringify(metadata) }, { type: 'image', data, mimeType: 'image/png' }] };
    } catch (error) {
      if (error instanceof BridgeError) return JSON.stringify({ status: 'failed', error: { code: error.code, message: error.message } });
      throw error;
    }
  };
  return [
    { ...screenshot, execute: screenshotExecute },
    tool('plugin_browser_devices', 'List paired browsers (name, browser, capabilities, connected).', {}, [], () => ({ devices: bridge.devices(owner) })),
    tool('plugin_browser_open', 'Open a URL in a new task-owned tab on a paired browser. Returns tabHandle, browserSessionId, receipt and the initial snapshot.',
      { url: { type: 'string' }, deviceId: { type: 'string' }, requestId, timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000 } }, ['url'],
      (i, s, signal) => bridge.open(s, owner, { url: i.url, deviceId: i.deviceId, requestId: i.requestId, timeoutMs: i.timeoutMs, signal })),
    tool('plugin_browser_snapshot', 'Read the current page of a task tab: text, structured elements with refs, tables, URL, documentId, snapshotId. Read-only.',
      { tabHandle: { type: 'string' }, cursor: { type: 'integer', minimum: 0 }, include: { type: 'array', items: { type: 'string', enum: ['text', 'elements', 'tables', 'links'] } } }, ['tabHandle'],
      (i, s, signal) => bridge.command(s, { tabHandle: i.tabHandle, operation: 'snapshot', args: { cursor: i.cursor, include: i.include }, signal })),
    tool('plugin_browser_act', 'Perform one page action on an element ref from a snapshot. Mutating: an unknown outcome is never retried automatically; take a fresh snapshot first.',
      { tabHandle: { type: 'string' }, snapshotId: { type: 'string' }, operation: { type: 'string', enum: OPERATIONS }, elementRef: { type: 'string' }, value: { type: 'string' }, url: { type: 'string' }, requestId, timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000 } },
      ['tabHandle', 'operation'],
      (i, s, signal) => bridge.command(s, { tabHandle: i.tabHandle, operation: i.operation, requestId: i.requestId, timeoutMs: i.timeoutMs, signal,
        args: Object.fromEntries(Object.entries({ snapshotId: i.snapshotId, elementRef: i.elementRef, value: i.value, url: i.url }).filter(([, v]) => v !== undefined)) })),
    tool('plugin_browser_wait', 'Wait for a condition in a task tab (urlIncludes, text, selectorVisible, selectorGone). No arbitrary JavaScript.',
      { tabHandle: { type: 'string' }, condition: { type: 'object', additionalProperties: false, properties: { urlIncludes: { type: 'string' }, text: { type: 'string' }, elementRef: { type: 'string' }, state: { type: 'string', enum: ['visible', 'gone'] } } }, timeoutMs: { type: 'integer', minimum: 100, maximum: 60000 } },
      ['tabHandle', 'condition'],
      (i, s, signal) => bridge.command(s, { tabHandle: i.tabHandle, operation: 'wait', args: { condition: i.condition, timeoutMs: i.timeoutMs ?? 10000 }, timeoutMs: (i.timeoutMs ?? 10000) + 5000, signal })),
    tool('plugin_browser_status', 'Retained receipt of an earlier browser request (after timeout, cancellation or disconnect).', { requestId: { type: 'string' } }, ['requestId'],
      (i, s) => bridge.status(s, i.requestId)),
    tool('plugin_browser_close', 'Close a task tab.', { tabHandle: { type: 'string' }, requestId }, ['tabHandle'],
      (i, s, signal) => bridge.command(s, { tabHandle: i.tabHandle, operation: 'close', requestId: i.requestId, signal })),
    tool('plugin_browser_stop', 'End a browser session: drop queued commands and close its task tabs.', { browserSessionId: { type: 'string' } }, ['browserSessionId'],
      (i, s, signal) => bridge.stopSession(s, i.browserSessionId, signal)),
  ];
}

/** Human-readable pairing instructions. The single-use code is shown to the operator only, never logged. */
export function formatPairing({ pairingId, code, expiresAt }, address) {
  return [
    'Browser-Erweiterung koppeln',
    '',
    `Adresse: ${address ?? '(nicht konfiguriert – bitte die WebUI-Adresse verwenden)'}`,
    `Kopplungscode: ${code} (einmalig, gültig bis ${expiresAt})`,
    '',
    '1. Hayate-Erweiterung öffnen: Optionen/Einstellungen der Erweiterung.',
    '2. Adresse oben eintragen (ohne Port, ohne Pfad), Code einfügen und einen Gerätenamen vergeben.',
    '3. „Pair“ klicken. Die Erweiterung zeigt danach den Freigabebefehl mit der Kopplungs-ID.',
    '4. Diesen Befehl hier ausführen, um die Kopplung freizugeben: /browser approve <ID>',
    `   (für diese Kopplung: /browser approve ${pairingId})`,
    '',
    'Den Code nur in der Erweiterung eingeben und nicht weitergeben.',
  ].join('\n');
}

export default {
  apiVersion: 1,
  // Bridge operations reserve foreground work even when called outside host tools.
  updateAdmission: 'foreground-owned',
  async activate(api) {
    if (!api.services || !api.registerService || !api.foregroundWork) throw Error('Browser bridge requires host services and foreground-work admission');
    let config = {};
    try { config = JSON.parse(await readFile(path.join(api.home, 'browser-bridge.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const { WebSocketServer } = await import('../agent-link/vendor/websocket.mjs');
    const bridge = new BrowserBridge({ home: api.home, origin: config.origin, publicOrigin: config.publicOrigin, WebSocketServer, commandTimeoutMs: config.commandTimeoutMs, pairingLifetimeMs: config.pairingLifetimeMs, foregroundWork: api.foregroundWork });
    await bridge.start(); api.onStop(() => bridge.stop());
    // Gateway contract consumed by dashboard-api (same pattern as agent-link-relay).
    api.registerService('browser-bridge', 1, {
      bridge,
      handleRequest: (req, res) => handleDeviceRequest(bridge, req, res),
      handleUpgrade: (req, socket, head) => bridge.handleUpgrade(req, socket, head),
    });
    for (const tool of browserTools(bridge)) api.registerTool(tool);
    api.registerCommand({ name: 'browser', admin: true,
      help: 'Browser bridge: devices | pair | pending | approve <pairingId> | reject <pairingId> | revoke <deviceId>. The pairing code is single-use; enter it only in the extension.',
      async run(args) {
        const [action = 'devices', target] = args.trim().split(/\s+/);
        if (action === 'devices') return JSON.stringify(bridge.devices('operator'));
        if (action === 'pair') return formatPairing(await bridge.issuePairing('operator'), bridge.publicOrigin ?? bridge.origin);
        if (action === 'pending') return JSON.stringify(bridge.pairings('operator'));
        if (action === 'approve') return JSON.stringify(await bridge.approve('operator', target));
        if (action === 'reject') return JSON.stringify(await bridge.reject('operator', target));
        if (action === 'revoke') return JSON.stringify(await bridge.revoke('operator', target));
        throw Error('Use: browser devices | pair | pending | approve <id> | reject <id> | revoke <id>');
      } });
  },
};
