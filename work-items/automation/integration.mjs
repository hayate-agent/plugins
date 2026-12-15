// Run with the matching WebUI checkout. Only temporary files and synthetic data.
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
const host = resolve(process.argv[2], 'server/work-items');
const { loadProjectAddon } = await import(join(host, 'addon.mjs'));
const { startCentralWorkItems } = await import(join(host, 'index.mjs'));
const directory = await mkdtemp(join(tmpdir(), 'project-addon-'));
const runtime = await startCentralWorkItems({ directory, id: 'test-automation-1' });
const { service } = runtime;
let addon;
const previous = global.fetch;
try {
  const operator = { kind: 'operator' };
  service.syncAgents([
    { id: 'lead', name: 'Lead' },
    { id: 'dev', name: 'Dev' },
  ]);
  const project = (await service.run(operator, 'create_project', { title: 'Alpha' })).project.ref;
  const id = Buffer.from(project.split('.')[2], 'base64url').toString();
  const op = (action, args = {}) =>
    service.run(operator, 'invoke_provider_action', { project, action: 'board.' + action, arguments: args });
  await op('configure', {
    version: 0,
    goal: 'Isolation',
    controller: 'lead',
    workers: ['dev'],
    limit: 1,
    paused: false,
  });
  const config = join(directory, 'config.json');
  await writeFile(
    config,
    JSON.stringify({
      secretDirectory: directory,
      bindings: [
        {
          project: id,
          id: 'docs',
          provider: 'feed',
          identity: 'lead',
          origin: 'https://example.test',
          allow: ['import'],
          reader: 'reader',
          webhook: 'hook',
        },
      ],
    }),
  );
  await writeFile(join(directory, 'reader'), 'synthetic');
  const key = 'x'.repeat(48);
  await writeFile(join(directory, 'hook'), key);
  let hits = 0;
  global.fetch = async (url, options) => {
    assert.equal(url.href, 'https://example.test/items');
    assert.equal(options.headers.Authorization, 'Bearer synthetic');
    assert.equal(options.redirect, 'error');
    hits++;
    return Response.json({ items: [{ url: 'https://example.test/file/' + hits, title: 'Test' }] });
  };
  assert.equal(await loadProjectAddon({ service, directory }), undefined);
  addon = await loadProjectAddon({
    service,
    directory,
    config,
    entry: fileURLToPath(new URL('addon.mjs', import.meta.url)),
  });
  assert.equal(hits, 0);
  addon.settings(id, { id: 'docs', rules: ['import'] });
  const bytes = Buffer.from('{"source":"docs"}');
  const headers = { 'x-project-signature': createHmac('sha256', key).update(bytes).digest('hex') };
  assert.equal(await addon.webhook('docs', headers, bytes), 202);
  for (let i = 0; i < 50 && hits < 2; i++) await new Promise((r) => setTimeout(r, 100));
  const board = (await op('read')).result;
  assert.equal(board.cards.length, 2);
  assert.ok(board.cards.every((c) => c.lane === 'backlog'));
  assert.equal(await addon.webhook('docs', headers, bytes), 202);
  service.setAcl(operator, id, [{ principal: 'agent:dev', permissions: ['read'] }]);
  addon.settings(id, { id: 'docs', refresh: true });
  await new Promise((r) => setTimeout(r, 2200));
  assert.equal(hits, 2);
  assert.equal(addon.settings(id)[0].audit[0].outcome, 'retry');
  console.log('Central SQLite + signed feed + duplicate delivery + ACL revocation passed');
} finally {
  global.fetch = previous;
  await addon?.stop();
  runtime.stop();
  await rm(directory, { force: true, recursive: true });
}
