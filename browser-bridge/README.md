# browser-bridge

Native Hayate API-v1 plugin. Lets the agent drive a paired Chromium/Firefox
browser that may run on another machine. The extension connects **outbound**
over HTTPS/WSS to the agent's existing dashboard listener; the agent never dials
the browser. No model loop of its own.

Requires `agent-link` to be built (`npm run build --prefix agent-link`) for the
vendored `ws` server, and `dashboard-api` with native TLS for the routes below.

## Host APIs used (all present in Core `src/plugins.ts`)

- `api.registerService('browser-bridge', 1, …)` – consumed by `dashboard-api`,
  same delegation pattern as `agent-link-relay` (no `registerRoute`).
- `api.registerTool(...)` – tools receive the host `sessionKey`; it is the task
  binding. Task IDs from model input are never accepted as authority.
- `api.registerCommand({ name: 'browser', admin: true })` – operator pairing.
- `api.foregroundWork` – pairing mutations, ticket/connection admission, receipt
  reconciliation and browser commands reserve host work until they settle. An
  idle socket is not work. During update admission, new work returns 503
  (or a WebSocket retry close); results for already admitted commands are still
  processed. `api.onStop` closes sockets and drains receipt writes before closing
  the store. A disconnected command after dispatch stays `unknown`, not retried.
- `api.onStop`, `api.home`.

## Routes (delegated by dashboard-api, HTTPS only)

| Route | Auth | Purpose |
|---|---|---|
| `POST /api/browser/v1/pairings/claim` | pairing code | pending device request, no control yet |
| `POST /api/browser/v1/tickets` | `Bearer <device credential>` | 30 s single-use socket ticket |
| `GET /api/browser/v1/socket` (WSS) | subprotocols `hayate.browser.v1`, `ticket.<ticket>` | command/result channel |

Only `chrome-extension://` / `moz-extension://` origins (or none) are accepted
on these routes; the dashboard's same-origin rules for the WebUI are unchanged.
Operator actions are command-only: `/browser pair | pending | approve <id> |
reject <id> | revoke <id> | devices`. Credentials and codes are stored as
SHA-256 hashes in `<home>/browser-bridge/state.json`.

Optional `<home>/browser-bridge.json`: `{ "origin": "https://agent.example:8443",
"publicOrigin": "https://agent.example", "commandTimeoutMs": 30000, "pairingLifetimeMs": 600000 }`.

## Tools

`plugin_browser_devices`, `plugin_browser_open`, `plugin_browser_snapshot`,
`plugin_browser_act` (click, fill, select, press, scroll, navigate, back,
forward), `plugin_browser_wait`, `plugin_browser_status`, `plugin_browser_close`,
`plugin_browser_stop`, `plugin_browser_screenshot`.

Screenshots require Chromium and an installed extension with the `debugger`
permission granted. Chromium marks this permission as `kFlagCannotBeOptional`:
it must be declared as required at installation/update, not requested through
an optional-permission button. The Chromium extension declares this permission
as required and displays its status in the options page. Existing installations
may require browser approval of the permission change when updated. Native PNG
capture and debugger-session release have been verified with the real extension
and bridge in a disposable local Brave profile; this is not evidence of remote
installation or activation. Firefox remains DOM-only. The screenshot tool accepts a task-owned `tabHandle`, optional
`requestId` and `timeoutMs`; it returns receipt metadata plus a native PNG image,
not base64 text. It requires the Core plugin result contract supporting
`{ content: [{ type: 'text', text }, { type: 'image', data, mimeType }] }`;
older string-only Core versions must be updated before exposing this tool.
PNG payloads are limited to 3 MiB base64, below the 4 MiB bridge frame limit.
Invalid payloads produce `INVALID_SCREENSHOT`. Image bytes are not retained in
agent receipts: repeating a completed request ID does not capture again and may
return only metadata with `imageAvailable: false`. A new capture needs a new ID.
The Chromium adapter attaches only for capture and detaches afterwards, including
on capture errors. Permission denial leaves normal DOM operations available.

## Protocol (v1)

Device → agent: `{type:'hello', v:1, browser, capabilities, receipts?}`; agent
answers `{type:'welcome', deviceId, connectionEpoch}`.
Agent → device: `{type:'command', v:1, requestId, connectionEpoch,
browserSessionId, tabHandle?, operation, args, deadline}`.
Device → agent: `{type:'accepted', requestId}` then
`{type:'result', requestId, status:'completed'|'failed', result?, error?}`.
Results only count on the socket/epoch the command was sent on.

## Receipts and replay

Receipt states: `created → dispatched → accepted → completed | failed | unknown`.
- Same `requestId` + same content returns the retained receipt (also while in
  flight); different content is a conflict. Nothing is dispatched twice.
- Timeout, cancellation, disconnect or agent restart after dispatch → `unknown`.
  Mutating operations are never retried automatically; the receipt tells the
  model to snapshot and verify first. Not-yet-dispatched commands fail with
  "not executed".
- Hot receipt state is capped at 500 entries. Settled receipts are durably
  archived under `<home>/browser-bridge/receipts/<sha256-requestId>.json` before
  removal from hot state. Duplicate lookup and status include the archive,
  including after restart; active receipts are never retired. If all slots are
  active, NEW requests fail temporarily with `RECEIPT_CAPACITY` before dispatch;
  settled work frees admission capacity. Archive/storage failure fails closed.
  The private archive retains replay fences indefinitely: monitor disk usage,
  never delete receipts/state as cleanup. Safe finite archive retention requires
  a future protocol lifetime/epoch contract, not arbitrary eviction.
- Mutating commands per tab are serialized; `stop` drops queued commands.
- On reconnect the device may report its own receipts; only `unknown` agent
  receipts are reconciled from them. No exactly-once guarantee is claimed.

`publicOrigin` (optional, plain https origin) is the address `/browser pair` shows to the operator, e.g. the
proxied WebUI origin without port. It is display-only; `origin` still drives Host/Origin checks.
