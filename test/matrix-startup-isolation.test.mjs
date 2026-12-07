import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const { MatrixChannel, matrixOptionsFromEnv } = await import(pathToFileURL(path.join(process.env.HARNESS_CORE_ROOT, 'src/builtin-plugins/matrix-channel.ts')).href);
const user_id = '@agent:example.org';
const to = { channel: 'matrix', target: '!home:example.org' };
const waitForAbort = signal => new Promise((_, reject) => {
  if (signal.aborted) reject(signal.reason);
  else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});
async function fixture(t, fetch, env = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hayate-matrix-startup-'));
  const logs = [];
  const options = matrixOptionsFromEnv({ MATRIX_HOMESERVER: 'https://matrix.test', MATRIX_ACCESS_TOKEN: 'dummy', MATRIX_E2EE: 'false', ...env }, dir);
  const ch = new MatrixChannel({ ...options, fetch, log: message => logs.push(message) });
  t.after(async () => { await ch.stop(500); await rm(dir, { recursive: true, force: true }); });
  return { ch, dir, logs };
}
async function until(predicate) {
  const stop = Date.now() + 4000;
  while (!predicate()) {
    assert.ok(Date.now() < stop, 'timed out waiting for Matrix');
    await sleep(10);
  }
}

test('cold boot survives hung login and failed first sync; Matrix reconnects without a Core restart', { timeout: 8000 }, async t => {
  let releaseLogin;
  let initialSyncs = 0;
  let writes = 0;
  const { ch, dir, logs } = await fixture(t, async (url, { signal }) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/account/whoami')) {
      if (!releaseLogin) return new Promise((_, reject) => { releaseLogin = () => reject(new TypeError('network down')); });
      return Response.json({ user_id });
    }
    if (u.searchParams.get('timeout') === '0') {
      if (++initialSyncs === 1) return Response.json({}, { status: 503 });
      return Response.json({ next_batch: 'first-complete-sync' });
    }
    if (u.pathname.endsWith('/sync')) return waitForAbort(signal);
    if (u.pathname.endsWith('/state/m.room.encryption')) return new Response(null, { status: 404 });
    writes++;
    return Response.json({ event_id: '$sent' });
  });
  await ch.startAtBoot(async () => {});
  assert.ok(releaseLogin, 'boot returned while Matrix login was still pending');
  await assert.rejects(() => ch.send(to, 'not yet safe'), /not ready/);
  assert.equal(writes, 0);
  releaseLogin();
  await until(() => logs.some(message => message.startsWith('connected as')));
  assert.equal(initialSyncs, 2);
  assert.match(logs.join('\n'), /transport failed; retry in 1s/);
  assert.match(logs.join('\n'), /HTTP 503; retry in 2s/);
  await ch.send(to, 'ready');
  assert.equal(writes, 1);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'matrix-sync.json'), 'utf8')).since, 'first-complete-sync');
});

test('stop aborts startup and no late connection or sync can escape it', { timeout: 3000 }, async t => {
  let loggedIn = 0;
  let initialSyncs = 0;
  let aborted = false;
  const { ch, logs } = await fixture(t, async (url, { signal }) => {
    if (!url.endsWith('/account/whoami')) { initialSyncs++; return Response.json({ next_batch: 'unexpected' }); }
    loggedIn++;
    await waitForAbort(signal).catch(() => { aborted = true; });
    return Response.json({ user_id }); // even a result racing cancellation must not start sync
  });
  await ch.startAtBoot(async () => {});
  await ch.stop(500);
  assert.equal(loggedIn, 1);
  assert.equal(aborted, true);
  assert.equal(initialSyncs, 0);
  assert.doesNotMatch(logs.join('\n'), /connected|retry/);
});

test('configured identity mismatch stays offline; explicit activation still fails closed', { timeout: 3000 }, async t => {
  const { ch, logs } = await fixture(t, async url => {
    assert.ok(url.endsWith('/account/whoami'));
    return Response.json({ user_id });
  }, { MATRIX_USER_ID: '@other:example.org' });
  await ch.startAtBoot(async () => {});
  await until(() => logs.some(message => message.includes('remains offline')));
  await assert.rejects(() => ch.send(to, 'wrong identity'), /not ready/);
  await ch.stop();
  await assert.rejects(() => ch.start(async () => {}), /does not match authenticated user/);
});
