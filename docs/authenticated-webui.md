# Explicit authenticated HTTPS WebUI (development)

The optional `identity/` backend owns single-operator authentication independently
of WebUI. The WebUI owns TLS/HTTP projection, the login form and the secure cookie.
It does not store passwords, password hashes or bearer tokens in browser storage,
project state or transcripts. Neither package changes live networking automatically.
This separately installed overlay requires Core's foreground-work contract and
version-1 service registry. It checks those capabilities on activation; no exact
Core or overlay revision pin or inclusion in Core's release assets is required.

## Bootstrap locally, not through an agent conversation

In an operator terminal (password entry is hidden):

```sh
node /opt/hayate-plugins/identity/setup.mjs /absolute/agent-home admin
```

This creates a private `identity.json` with a salted scrypt password verifier.
The setup refuses to overwrite existing configuration. Never paste the password
into a chat, model tool, command argument, Git remote or shell history. The identity
plugin requires a mode-0600, operator-owned regular file, refusing symlinks and
hard links. Private host filesystem custody remains necessary; this is not an
isolation boundary against unrestricted tools running as the same OS user.

Load identity before the WebUI gateway starts:

```yaml
plugins:
  - /opt/hayate-plugins/identity/index.mjs
  # other headless backend plugins as needed
```

The current principal is deliberately `operator`: this is authenticated remote
access to an existing single-operator agent, **not multiuser hosting**. Login names
do not introduce separate permissions or identities. Legacy conversations, project
commands and secret entries retain their existing operator ownership.

## Configure TLS only after explicit operator approval

An operator must supply DNS, a valid certificate/private key, firewall/port routing
and an explicit network configuration. Development and installation do none of these.
Example `<home>/webui-network.json`:

```json
{
  "host": "0.0.0.0",
  "origin": "https://agent.example.org:3210",
  "keyFile": "/absolute/private/tls/key.pem",
  "certFile": "/absolute/tls/fullchain.pem"
}
```

The listener still uses `HAYATE_WEBUI_PORT` (default 3210). The bind host must be a
literal IP. `origin` must be a canonical HTTPS origin with no userinfo/path/query.
Use a certificate valid for that hostname and an operator-owned mode-0600 regular
private key. Symlink TLS files are refused: copy/atomically replace renewed PEMs
at the configured regular-file paths and restart through normal host admission.
TLS configuration is validated before presentation modules acquire resources.
No runtime ACME client, DNS changes, reverse-proxy trust or certificate-reload loop
is installed. An absent network file preserves the existing unauthenticated exact
`127.0.0.1` local-only listener. An invalid file, missing identity service or unsafe
TLS key **fails startup**, never falls back to anonymous network access.

Direct TLS is required; the application does not infer authentication, TLS, authority
or client IP from `Forwarded` / `X-Forwarded-*` headers. Keep public exposure disabled
until overlay compatibility, operator configuration and deployment checks have been reviewed.
Do not put a public HTTP-terminating proxy in front of legacy loopback mode.

## Security behavior

- Every API and SSE route is authenticated in network mode, including capability,
  directory, project, credential and agent endpoints. Only static login assets and
  `/api/auth` are public. Login/logout mutations still require exact Origin and
  the WebUI custom header. No CORS grants exist.
- Authority must exactly match the configured canonical origin. Cross-site fetch
  metadata is refused; arbitrary forwarded-user/proto headers have no authority.
- Password checks use scrypt and constant-time verifier comparison, with bounded
  concurrent derivations and bounded per-socket-IP rate-limit state. The supplied
  username has no effect on client rate limiting. Passwords are never logged.
- Sessions use random 256-bit opaque tokens, stored only as hashes server-side.
  Cookies are `__Host-` scoped with `Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`
  and expiry. They are audience-bound to the canonical HTTPS origin. The browser
  cannot retrieve tokens through JavaScript or a JSON authentication response.
- Default idle lifetime is 30 days; `sessionLifetimeMs` in `identity.json` can be
  explicitly configured between one second and 90 days. `POST /api/auth/renew`
  extends a valid session and refreshes its secure cookie. The compatible WebUI
  renews on trusted, visible user interaction at most once a minute; polling and
  SSE do not extend idle time. Very short configured lifetimes below that cadence
  can still expire during use.
- Session hashes and expiries persist in private `<home>/identity/account.json`
  and survive regular backend restarts. Existing memory-only sessions need one
  new login after upgrading. There is no fixed count limit on valid sessions.
  A successful browser re-login replaces only the previous session proved by
  that browser. Losing a cookie cannot revoke its server-side token; expired
  records are removed at startup, on session writes, and by hourly maintenance.
  Logout durably revokes the token before expiring the cookie and clearing this
  application's pending browser drafts.
- Revocation/expiry prevents further SSE data immediately at projection time and
  closes idle streams within the two-second server maintenance interval. HTTP
  mutation body parsing rechecks authentication after upload. The UI locks when
  expiry is detected and never automatically retries productive submissions.
- Identity password derivations and session writes reserve host foreground
  admission and are drained on stop. Stopped instances reject authentication;
  unexpired persisted sessions remain valid on the next activation.

For routine changes use **Account settings** in the sidebar: choose login name and
optional new password, confirm the current password and save. Changes persist in
private `<home>/identity/account.json`, take precedence over the installation's
bootstrap `identity.json`, and revoke all existing sessions. The operator principal
and ownership of projects/credentials do not change when the login name changes.
Changes affect this dashboard instance, not accounts on paired targets. No passwords
enter chat, model tools, browser storage or API responses. Write failures retain the
prior credentials and live sessions.

Local recovery after a forgotten password is an operator-controlled maintenance
operation: stop normally, replace private bootstrap configuration, remove/reset the
private account override intentionally and restart. There is no anonymous recovery
API or password reset through a chat command. Kubernetes init must restore private
mode on retained `identity/account.json` if fsGroup broadens it at mount time.

## Single sign-on with Keycloak or any OpenID Connect provider

Add an `oidc` block to the private `identity.json`. The password account becomes optional; keep it for local recovery or omit `username`/`password` for SSO only:

```json
{
  "oidc": {
    "issuer": "https://sso.example.org/realms/hayate",
    "clientId": "hayate-webui",
    "clientSecret": "only for a confidential client",
    "operators": { "groups": ["hayate-operators"], "emails": ["karsten@example.org"], "subjects": [] }
  }
}
```

In the provider (Keycloak: realm → Clients → Create), create a client with the
standard flow (authorization code) and PKCE S256. Set its redirect URI to
`<WebUI origin>/api/auth/oidc/callback`. For group rules, add a "groups" mapper
or use realm roles (`realm_access.roles` is read as well).

- SSO only: remove `username`/`password` from `identity.json`. On the next start the account previously stored in `identity/account.json` (including a password changed in the WebUI) is disabled and all its sessions are revoked. Adding a password back to `identity.json` makes that bootstrap account apply again.
- If the WebUI frontend runs on its own origin in front of the agent API, set `"redirectUri": "https://<WebUI origin>/api/auth/oidc/callback"` and register exactly that URI with the provider.
- The WebUI shows "Sign in with SSO". `/api/auth` lists the `methods`.
- Standard discovery only (`/.well-known/openid-configuration`), no provider-specific code. Entra ID, Authentik, Zitadel, Google and others work the same way.
- The flow uses authorization code + PKCE (S256) with `state` and `nonce`. State is single-use with a 10-minute lifetime and is bound to the starting browser by a short-lived `__Host-hayate_oidc` cookie (`SameSite=Lax`, only for the provider redirect).
- The ID token's signature (JWKS, RS/PS/ES), `iss`, `aud`, `exp`/`nbf` and `nonce` are verified. On key rotation the key set is refetched, at most once per 30 seconds.
- Only principals matching `operators` are admitted: a listed subject, a verified e-mail, or a group/realm role. An empty rule admits nobody. A valid login of anyone else ends with `/?login=forbidden`.
- After sign-in, the same opaque, audience-bound `__Host-hayate_operator` session as with the password applies. Logout, renewal, expiry and revocation are unchanged. Provider tokens are neither stored nor passed on.
- The issuer must be `https`. Plain `http` is allowed only for a provider on loopback (local development).

### Native apps (mobile and desktop) through the system browser

Opt-in. Without `oidc.nativeRedirectUris` the endpoints below answer `404` and nothing else changes. List every app return URI exactly:

```json
{ "oidc": { "...": "as above", "nativeRedirectUris": ["org.example.hayate:/oauth/callback", "http://127.0.0.1:53682/callback"] } }
```

Accepted forms (up to 20, without query, fragment or credentials): a reverse-domain private-use scheme (`org.example.hayate:/…`), `https://host/…` (claimed/universal link), or loopback `http://127.0.0.1:<port>/…` / `http://[::1]:<port>/…`. Matching is an exact string comparison, so a desktop loopback listener needs a fixed port. The provider registration does not change: the provider still returns only to `<WebUI origin>/api/auth/oidc/callback`, so Keycloak, the built-in OIDC server and any other provider work unchanged.

Flow (the app creates its own PKCE pair, `code_verifier` 43–128 characters, `code_challenge = BASE64URL(SHA-256(verifier))`):

1. The app opens the system browser (not a web view) at
   `GET /api/auth/native/start?redirect_uri=<exact listed URI>&code_challenge=<S256>&code_challenge_method=S256&state=<8–512 printable ASCII>`.
   The backend sets the usual `__Host-hayate_oidc` binding cookie and answers `302` to the provider. Invalid input → `400`.
2. The provider returns the browser to `/api/auth/oidc/callback`. For a native attempt the backend verifies the ID token and the operator rule exactly as for the browser login but sets **no** session cookie in the browser. It answers `302` with `X-Hayate-Native-Return: 1` to
   `<redirect_uri>?code=<grant>&state=<app state>`. The grant is opaque, single-use and valid for 60 seconds. A refused operator receives `?error=access_denied&state=…`. Other failures receive `error=login_failed` or `error=temporarily_unavailable`. A callback without the starting browser's binding cookie still ends at `/?login=failed`.
3. The app redeems the grant directly (no browser, no cookies, no `Origin`, no `X-Hayate-WebUI`):
   `POST /api/auth/native/token` with `Content-Type: application/json` and `{"code": "…", "code_verifier": "…", "redirect_uri": "<same URI>"}`.
   Success → `200 {"authenticated": true, "principal": "operator", "expiresAt": <ms>}` plus `Set-Cookie: __Host-hayate_operator=…`. This is the same opaque, audience-bound session as after a password or browser SSO login. Renewal, logout, expiry, revocation and the REST/SSE/WebSocket identity are unchanged. Every mutation still requires the same-origin `Origin` plus `X-Hayate-WebUI: 1` contract. A wrong verifier, URI, expired or replayed grant → `401`, and the grant is consumed by the first attempt. A foreign `Origin` or cross-site `Sec-Fetch-Site` → `403`.

The app must accept a return only for its own pending attempt: compare `state` with the value it generated, redeem with that attempt's verifier, and ignore unsolicited returns. This protects against login CSRF through a third-party link to `/api/auth/native/start`. Prefer a claimed `https` URI where the platform supports it. Any app on the device can register a private-use scheme, and PKCE alone binds the grant to the app that started the attempt.

`GET /api/auth` additionally reports `"nativeOidc": true` when native sign-in is configured. Provider tokens are never stored, returned or passed to the app. Browser cookies are never copied into the app: the app receives its own session only through the grant + verifier exchange.

A WebUI gateway in front of this API must forward `GET /api/auth/native/start` and the native callback `302` unchanged, including `Location`, `Set-Cookie` and `X-Hayate-Native-Return`, without converting them into an in-page redirect. It must also pass `POST /api/auth/native/token` through without its browser `Origin`/`X-Hayate-WebUI` requirement, while still refusing a foreign `Origin`, and return its `Set-Cookie`.

## Verification

```sh
node --test identity/test/*.test.mjs
node --import ../core/node_modules/tsx/dist/loader.mjs identity/test/host.mjs ../core
npm test --prefix webui
npm run test:browser --prefix webui
```

Tests generate temporary self-signed certificates bound only to loopback; certificate
verification exceptions are test-only. The Chromium flow checks login, cookie
custody, absence of browser-stored credentials and revoked access after logout.
HTTP tests cover missing authentication across endpoint families, CSRF, rebinding,
forwarded-header spoofing, duplicate cookies, expiry, unsafe TLS configuration and
revocation of both legacy and workspace SSE. No live endpoint is opened or changed.
