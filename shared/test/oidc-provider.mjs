import { createServer } from 'node:http';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';

/** Minimal standard OpenID Connect provider on loopback for tests (discovery, JWKS, authorize, token). */
export async function fakeProvider({ claims = {}, kid = 'k1', mcpClient } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const codes = new Map(); const state = { claims, kid, tokenRequests: [], keys: [{ kid, privateKey, publicKey }] };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, issuer);
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/realms/r/.well-known/openid-configuration' || (mcpClient && url.pathname === '/.well-known/oauth-authorization-server/realms/r')) {
      return json(200, state.discovery ?? { issuer, jwks_uri: issuer + '/certs', authorization_endpoint: issuer + '/auth', token_endpoint: issuer + '/token',
        ...(mcpClient && { response_types_supported: ['code'], grant_types_supported: ['authorization_code'],
          token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'] }) });
    }
    if (mcpClient && url.pathname === '/realms/r/auth' && req.method === 'GET') {
      const p = url.searchParams;
      if (p.get('client_id') !== mcpClient.id || p.get('redirect_uri') !== mcpClient.redirectUrl ||
          p.get('response_type') !== 'code' || p.get('resource') !== mcpClient.resource ||
          p.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(p.get('code_challenge') ?? '')) return json(400, {});
      // This fixture represents a user already signed into the external provider.
      const { code, state: nonce, redirect } = state.authorize(url);
      const callback = new URL(redirect);
      callback.searchParams.set('code', code); callback.searchParams.set('state', nonce);
      res.writeHead(303, { location: callback.href }); res.end(); return;
    }
    if (url.pathname === '/realms/r/certs') return json(200, { keys: state.keys.map(k => ({ ...k.publicKey.export({ format: 'jwk' }), kid: k.kid, use: 'sig', alg: 'RS256' })) });
    if (url.pathname === '/realms/r/token' && req.method === 'POST') {
      let body = ''; for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body); state.tokenRequests.push({ form, authorization: req.headers.authorization });
      const pending = codes.get(form.get('code')); codes.delete(form.get('code'));
      if (!pending || form.get('code_verifier') === null || createHash('sha256').update(form.get('code_verifier')).digest('base64url') !== pending.challenge || form.get('redirect_uri') !== pending.redirect) return json(400, { error: 'invalid_grant' });
      if (mcpClient) {
        if (form.get('grant_type') !== 'authorization_code' || form.get('client_id') !== mcpClient.id ||
            form.get('resource') !== mcpClient.resource || form.has('client_secret') || req.headers.authorization) return json(400, { error: 'invalid_client' });
        return json(200, { access_token: state.token({ aud: mcpClient.resource }), token_type: 'Bearer', expires_in: 300 });
      }
      return json(200, { id_token: state.token({ nonce: pending.nonce }), token_type: 'Bearer' });
    }
    json(404, {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${server.address().port}/realms/r`;
  state.issuer = issuer;
  state.token = (extra = {}, { key = state.keys[0], header = {} } = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const head = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: key.kid, ...header })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ iss: issuer, aud: 'hayate', sub: 'user-1', iat: now, exp: now + 300, ...state.claims, ...extra })).toString('base64url');
    return `${head}.${body}.${sign('sha256', Buffer.from(head + '.' + body), key.privateKey).toString('base64url')}`;
  };
  /** What the browser does at the provider: the user signs in, the provider redirects back with a code. */
  state.authorize = authorizeUrl => {
    const url = new URL(authorizeUrl); const code = 'code-' + Math.random().toString(36).slice(2);
    codes.set(code, { challenge: url.searchParams.get('code_challenge'), nonce: url.searchParams.get('nonce'), redirect: url.searchParams.get('redirect_uri') });
    return { code, state: url.searchParams.get('state'), redirect: url.searchParams.get('redirect_uri') };
  };
  state.stop = () => new Promise(resolve => server.close(resolve));
  return state;
}
