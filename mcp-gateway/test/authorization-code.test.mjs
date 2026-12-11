import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AuthorizationCodes, publicClients } from '../authorization-code.mjs';

const redirect = 'http://127.0.0.1:8080/callback';
const resource = 'https://mcp.example.test/mcp';
const verifier = 'x'.repeat(43);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const request = changes => new URLSearchParams({ client_id: 'browser', redirect_uri: redirect, response_type: 'code',
  code_challenge_method: 'S256', code_challenge: challenge, state: 'test-state', resource, ...changes });
const token = (code, changes) => new URLSearchParams({ client_id: 'browser', redirect_uri: redirect, grant_type: 'authorization_code',
  code_verifier: verifier, code, resource, ...changes });
const setup = now => new AuthorizationCodes({ clients: publicClients([{ id: 'browser', redirectUris: [redirect] },
  { id: 'other', redirectUris: [redirect] }], new Map()), resource, scopes: ['hayate:orders'], now });

test('requires a registered exact redirect, S256 and matching resource', () => {
  const flow = setup();
  for (const changes of [{ redirect_uri: `${redirect}/` }, { client_id: 'unknown' }, { state: '' },
    { code_challenge_method: 'plain' }, { resource: resource + '/other' }, { scope: 'unknown' }]) {
    assert.equal(flow.begin(request(changes)), null);
  }
  const duplicate = request(); duplicate.append('redirect_uri', redirect);
  assert.equal(flow.begin(duplicate), null);
  assert.throws(() => publicClients([{ id: 'browser', redirectUris: [redirect] }], new Map([['browser', true]])));
});

test('approved code binds client, redirect, resource and verifier and is usable once', () => {
  const flow = setup();
  const transaction = flow.begin(request());
  assert.equal(flow.exchange(token(transaction)), null);
  const target = flow.approve(transaction, 'person:1');
  assert.equal(target.searchParams.get('state'), 'test-state');
  assert.equal(flow.approve(transaction, 'person:1'), null);
  const code = target.searchParams.get('code');
  for (const changes of [{ client_id: 'other' }, { redirect_uri: `${redirect}/` },
    { code_verifier: 'y'.repeat(43) }, { resource: `${resource}/` }, { client_secret: '' }]) {
    assert.equal(flow.exchange(token(code, changes)), null);
  }
  assert.deepEqual(flow.exchange(token(code)), { clientId: 'browser', subject: 'person:1', scope: 'hayate:orders' });
  assert.equal(flow.exchange(token(code)), null);
});

test('pending requests and codes expire; revocation discards both', () => {
  let now = 0;
  const flow = setup(() => now);
  const expired = flow.begin(request());
  now += 300_000;
  assert.equal(flow.approve(expired, 'person:1'), null);
  const code = flow.approve(flow.begin(request()), 'person:1').searchParams.get('code');
  now += 60_000;
  assert.equal(flow.exchange(token(code)), null);
  const pending = flow.begin(request());
  const revoked = flow.approve(flow.begin(request()), 'person:1').searchParams.get('code');
  flow.clear();
  assert.equal(flow.approve(pending, 'person:1'), null);
  assert.equal(flow.exchange(token(revoked)), null);
});
