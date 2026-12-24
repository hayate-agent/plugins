import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { WebUIChannel } from '../index.mjs';
import { applyPatch, defaults, THEMES, Preferences } from '../preferences.mjs';

const post = (channel, body, headers = {}) => fetch(channel.url + '/api/preferences', { method: 'POST', headers: { Origin: channel.url, 'X-Hayate-WebUI': '1', 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
async function start(t, prepare) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'prefs-')); if (prepare) await prepare(home);
  const channel = new WebUIChannel({ home, port: 0 }); await channel.start(async () => {});
  t.after(async () => { await channel.stop(); await rm(home, { recursive: true, force: true }); });
  return { home, channel };
}

test('defaults keep the existing look: green theme, system mode, empty titles, nothing hidden', async t => {
  const { channel } = await start(t);
  const response = await fetch(channel.url + '/api/preferences');
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), defaults); assert.deepEqual(defaults.pinned, []);
  assert.equal(defaults.theme, 'green'); assert.deepEqual(THEMES.slice(0, 4), ['green', 'blue', 'gray', 'red']);
});

test('a change is stored on the server, survives a restart and is the same for every client', async t => {
  const { home, channel } = await start(t);
  const saved = await (await post(channel, { theme: 'blue', mode: 'dark', pageTitle: 'Work', headerTitle: 'karsten', hide: ['akira', 'chat:akira:7'] })).json();
  assert.deepEqual({ ...saved, revision: undefined }, { theme: 'blue', mode: 'dark', pageTitle: 'Work', headerTitle: 'karsten', hidden: ['akira', 'chat:akira:7'], pinned: [], sort: {}, order: {}, dormant: { hours: 24, agents: {} }, sessionDefaults: { model: null, thinking: null, agents: {} }, revision: undefined });
  assert.equal(saved.revision, 1);
  const second = await (await fetch(channel.url + '/api/preferences')).json(); assert.deepEqual(second, saved);
  await channel.stop();
  const again = new WebUIChannel({ home, port: 0 }); await again.start(async () => {});
  t.after(() => again.stop());
  assert.deepEqual(await (await fetch(again.url + '/api/preferences')).json(), saved);
  const file = path.join(home, 'webui', 'preferences.json');
  assert.equal(((await stat(file)).mode & 0o777), 0o600);
  assert.deepEqual((await readdir(path.dirname(file))).filter(name => name.endsWith('.tmp')), []);
});

test('hide and show change single items so two browsers never overwrite each other', async t => {
  const { channel } = await start(t);
  await post(channel, { hide: ['project:a:1'] }); await post(channel, { hide: ['chat:a:2', 'project:a:1'] });
  assert.deepEqual((await (await post(channel, { show: ['project:a:1'] })).json()).hidden, ['chat:a:2']);
  const both = await Promise.all(Array.from({ length: 12 }, (_, i) => post(channel, { hide: [`chat:b:${i}`] })));
  assert.ok(both.every(response => response.status === 200));
  const final = await (await fetch(channel.url + '/api/preferences')).json();
  assert.equal(final.hidden.length, 13); assert.equal(final.revision, 3 + 12);
});

test('hiding and showing the same item in one patch leaves it hidden; the list is bounded in total', async t => {
  const { channel } = await start(t);
  assert.deepEqual((await (await post(channel, { hide: ['chat:a:1'], show: ['chat:a:1'] })).json()).hidden, ['chat:a:1']);
  const first = Array.from({ length: 1999 }, (_, i) => `chat:a:${i + 2}`);
  assert.equal((await post(channel, { hide: first })).status, 200);
  assert.equal((await post(channel, { hide: ['chat:a:x'] })).status, 400, 'the 2001st item is refused');
  assert.equal((await (await fetch(channel.url + '/api/preferences')).json()).hidden.length, 2000);
});

test('invalid input is refused without changing anything', async t => {
  const { channel } = await start(t);
  const cases = [{ theme: 'neon' }, { mode: 'sepia' }, { pageTitle: 'x'.repeat(61) }, { headerTitle: 'bad\u0000' }, { pageTitle: 5 }, { hide: 'agent:x' }, { hide: ['has space'] }, { hide: ['a:b'] }, { hide: ['other:a:b'] }, { hide: ['chat:a'] }, { hide: ['chat::x'] }, { hide: [5] },
    { hide: Array.from({ length: 2001 }, (_, i) => `chat:a:${i}`) }, { surprise: 1 }, { hide: ['x'.repeat(401)] }];
  for (const body of cases) assert.equal((await post(channel, body)).status, 400, JSON.stringify(body).slice(0, 60));
  assert.deepEqual(await (await fetch(channel.url + '/api/preferences')).json(), defaults);
  assert.equal((await fetch(channel.url + '/api/preferences', { method: 'POST', headers: { Origin: channel.url, 'X-Hayate-WebUI': '1', 'Content-Type': 'application/json' }, body: '[1]' })).status, 400);
  assert.equal((await fetch(channel.url + '/api/preferences', { method: 'PUT', headers: { Origin: channel.url, 'X-Hayate-WebUI': '1' } })).status, 405);
});

test('writes keep the same-origin protections of every other API route', async t => {
  const { channel } = await start(t);
  assert.equal((await post(channel, { theme: 'red' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(channel.url + '/api/preferences', { method: 'POST', headers: { Origin: channel.url, 'Content-Type': 'application/json' }, body: '{"theme":"red"}' })).status, 403);
  assert.equal((await fetch(channel.url + '/api/preferences', { method: 'POST', headers: { Origin: channel.url, 'X-Hayate-WebUI': '1', 'Content-Type': 'text/plain' }, body: '{"theme":"red"}' })).status, 415);
  assert.equal((await (await fetch(channel.url + '/api/preferences')).json()).theme, 'green');
});

test('a damaged or hostile stored file is not trusted', async t => {
  const { channel, home } = await start(t, async dir => {
    await mkdir(path.join(dir, 'webui'), { recursive: true });
    await writeFile(path.join(dir, 'webui', 'preferences.json'), JSON.stringify({ theme: 'neon', hidden: ['chat:1:2'], revision: 4 }));
  });
  assert.deepEqual(await (await fetch(channel.url + '/api/preferences')).json(), defaults);
  assert.equal((await (await post(channel, { theme: 'gray' })).json()).theme, 'gray');
  await channel.stop(); await writeFile(path.join(home, 'webui', 'preferences.json'), '{not json');
  const again = new WebUIChannel({ home, port: 0 }); await again.start(async () => {}); t.after(() => again.stop());
  assert.deepEqual(await (await fetch(again.url + '/api/preferences')).json(), defaults);
});

test('a failed write leaves memory and file untouched and later writes still work', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'prefs-')); t.after(() => rm(home, { recursive: true, force: true }));
  const blocked = path.join(home, 'blocked'); await writeFile(blocked, 'file, not directory');
  const store = new Preferences(path.join(blocked, 'preferences.json')); await store.load();
  await assert.rejects(store.patch({ theme: 'red' })); assert.equal(store.value.theme, 'green'); assert.equal(store.value.revision, 0);
  const good = new Preferences(path.join(home, 'ok', 'preferences.json')); await good.load();
  await assert.rejects(good.patch({ theme: 'nope' })); assert.equal((await good.patch({ theme: 'red' })).theme, 'red');
  assert.equal(JSON.parse(await readFile(path.join(home, 'ok', 'preferences.json'), 'utf8')).theme, 'red');
});

test('a write that fails after staging leaves the old state in memory and on disk', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'prefs-')); t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, 'preferences.json');
  const store = new Preferences(file); await store.load(); await store.patch({ theme: 'blue' });
  await rm(file); await mkdir(path.join(file, 'in-the-way'), { recursive: true });  // the final rename cannot replace a non-empty directory
  await assert.rejects(store.patch({ theme: 'red' }));
  assert.equal(store.value.theme, 'blue'); assert.equal(store.value.revision, 1);
  assert.deepEqual((await readdir(home)).filter(name => name.endsWith('.tmp')), [], 'the staged temp file of the failed write is removed');
});

test('applyPatch never mutates its input and trims titles', () => {
  const current = { ...defaults, hidden: ['chat:a:b'] }; const before = JSON.stringify(current);
  const next = applyPatch(current, { pageTitle: '  Mine  ', hide: ['project:c:d'] });
  assert.equal(JSON.stringify(current), before); assert.equal(next.pageTitle, 'Mine'); assert.deepEqual(next.hidden, ['chat:a:b', 'project:c:d']);
});

test('pinned chats keep the operator order, change one item at a time and survive a restart', async t => {
  const { home, channel } = await start(t);
  const get = async () => (await (await fetch(channel.url + '/api/preferences')).json()).pinned;
  assert.deepEqual(await get(), [], 'nothing is pinned by default');
  assert.deepEqual((await (await post(channel, { pin: ['chat:a:1', 'chat:b:2'] })).json()).pinned, ['chat:a:1', 'chat:b:2']);
  assert.deepEqual((await (await post(channel, { pin: ['chat:a:1', 'chat:c:3'] })).json()).pinned, ['chat:a:1', 'chat:b:2', 'chat:c:3'], 'pinning again keeps the place; new ones go last');
  assert.deepEqual((await (await post(channel, { move: { key: 'chat:c:3', before: 'chat:a:1' } })).json()).pinned, ['chat:c:3', 'chat:a:1', 'chat:b:2'], 'move in front of another');
  assert.deepEqual((await (await post(channel, { move: { key: 'chat:c:3', before: null } })).json()).pinned, ['chat:a:1', 'chat:b:2', 'chat:c:3'], 'before null = last');
  assert.deepEqual((await (await post(channel, { move: { key: 'chat:b:2', before: 'chat:b:2' } })).json()).pinned, ['chat:a:1', 'chat:b:2', 'chat:c:3'], 'in front of itself changes nothing');
  assert.deepEqual((await (await post(channel, { move: { key: 'chat:a:1', before: 'chat:a:1' } })).json()).pinned, ['chat:a:1', 'chat:b:2', 'chat:c:3'], 'the first one in front of itself stays first');
  assert.deepEqual((await (await post(channel, { move: { key: 'chat:c:3', before: 'chat:c:3' } })).json()).pinned, ['chat:a:1', 'chat:b:2', 'chat:c:3'], 'the last one in front of itself stays last');
  assert.deepEqual((await (await post(channel, { unpin: ['chat:a:1'] })).json()).pinned, ['chat:b:2', 'chat:c:3']);
  assert.deepEqual((await (await post(channel, { unpin: ['chat:zzz:9'] })).json()).pinned, ['chat:b:2', 'chat:c:3'], 'unpinning what is not pinned is fine');
  // Two browsers pinning at the same moment never lose each other's chat.
  await Promise.all(Array.from({ length: 12 }, (_, i) => post(channel, { pin: [`chat:p:${i}`] })));
  assert.equal((await get()).length, 14);
  await channel.stop();
  const again = new WebUIChannel({ home, port: 0 }); await again.start(async () => {}); t.after(() => again.stop());
  assert.deepEqual((await (await fetch(again.url + '/api/preferences')).json()).pinned.slice(0, 2), ['chat:b:2', 'chat:c:3'], 'the order survives a restart');
});

test('pinned chats are validated: only chats, only pinned ones can be moved, bounded, nothing changes on refusal', async t => {
  const { channel } = await start(t);
  await post(channel, { pin: ['chat:a:1', 'chat:a:2'] });
  const cases = [{ pin: ['project:a:1'] }, { pin: ['agentonly'] }, { pin: 'chat:a:3' }, { pin: ['has space'] }, { pin: ['chat:a:' + 'x'.repeat(201)] }, { unpin: [5] },
    { move: 'chat:a:1' }, { move: { key: 'chat:a:1' , extra: 1 } }, { move: { key: 'chat:a:9', before: null } }, { move: { key: 'chat:a:1', before: 'chat:a:9' } }, { move: { key: 'chat:a:1', before: 5 } }, { move: [] },
    { pin: Array.from({ length: 201 }, (_, i) => `chat:q:${i}`) }];
  for (const body of cases) assert.equal((await post(channel, body)).status, 400, JSON.stringify(body).slice(0, 70));
  assert.deepEqual((await (await fetch(channel.url + '/api/preferences')).json()).pinned, ['chat:a:1', 'chat:a:2']);
  assert.equal((await post(channel, { pin: Array.from({ length: 198 }, (_, i) => `chat:q:${i}`) })).status, 200, 'up to 200 are fine');
  assert.equal((await post(channel, { pin: ['chat:q:last'] })).status, 400, 'the 201st is refused');
});

test('a stored file keeps only valid pinned chats', async t => {
  const { channel } = await start(t, async dir => {
    await mkdir(path.join(dir, 'webui'), { recursive: true });
    await writeFile(path.join(dir, 'webui', 'preferences.json'), JSON.stringify({ pinned: ['chat:a:1', 'project:a:2', 7, 'chat:b:2'], revision: 2 }));
  });
  assert.deepEqual((await (await fetch(channel.url + '/api/preferences')).json()).pinned, ['chat:a:1', 'chat:b:2']);
});

test('chat order: sort per agent, own order, dormant interval (central default + per agent) are validated and stored', async t => {
  const { channel } = await start(t);
  const saved = await (await post(channel, { sort: { agent: 'akira', mode: 'oldest' } })).json();
  assert.deepEqual(saved.sort, { akira: 'oldest' }); assert.deepEqual(saved.dormant, { hours: 24, agents: {} });
  assert.deepEqual((await (await post(channel, { sort: { agent: 'akira', mode: 'activity' } })).json()).sort, {}, 'the default is not stored');
  const order = ['chat:akira:2', 'chat:akira:1'];
  assert.deepEqual((await (await post(channel, { order: { agent: 'akira', keys: order } })).json()).order, { akira: order });
  const dormant = await (await post(channel, { dormant: { agent: null, hours: 48 } })).json(); assert.equal(dormant.dormant.hours, 48);
  assert.deepEqual((await (await post(channel, { dormant: { agent: 'akira', hours: 0 } })).json()).dormant, { hours: 48, agents: { akira: 0 } });
  assert.deepEqual((await (await post(channel, { dormant: { agent: 'akira', hours: null } })).json()).dormant, { hours: 48, agents: {} }, 'null = back to the central default');
  assert.deepEqual((await (await post(channel, { order: { agent: 'akira', keys: [] } })).json()).order, {});
});

test('chat order: refused shapes', async t => {
  const { channel } = await start(t);
  for (const patch of [
    { sort: { agent: '__proto__', mode: 'oldest' } }, { dormant: { agent: 'constructor', hours: 1 } }, { order: { agent: '__proto__', keys: [] } },
    { sort: { agent: 'akira', mode: 'random' } }, { sort: { agent: 'a:b', mode: 'oldest' } }, { sort: 'oldest' }, { sort: { agent: 'akira', mode: 'oldest', extra: 1 } },
    { order: { agent: 'akira', keys: ['chat:other:1'] } }, { order: { agent: 'akira', keys: ['chat:akira:1', 'chat:akira:1'] } }, { order: { agent: 'akira', keys: ['project:akira:1'] } },
    { dormant: { agent: null, hours: -1 } }, { dormant: { agent: null, hours: 1.5 } }, { dormant: { agent: null, hours: null } }, { dormant: { agent: 'akira', hours: 'x' } }, { dormant: { agent: 'akira', hours: 24 * 365 + 1 } },
  ]) assert.equal((await post(channel, patch)).status, 400, JSON.stringify(patch));
});

test('chat order survives a restart; a damaged entry in the file costs only itself', async t => {
  const { home, channel } = await start(t);
  await post(channel, { theme: 'blue', sort: { agent: 'akira', mode: 'newest' }, order: { agent: 'akira', keys: ['chat:akira:1'] }, dormant: { agent: 'akira', hours: 6 } });
  await channel.stop();
  const file = path.join(home, 'webui', 'preferences.json'), stored = JSON.parse(await readFile(file, 'utf8'));
  stored.sort.bad = 'sideways'; stored.order.other = ['chat:akira:9']; stored.dormant.agents.worse = -5;
  await writeFile(file, JSON.stringify(stored));
  const again = new WebUIChannel({ home, port: 0 }); await again.start(async () => {}); t.after(() => again.stop());
  const value = await (await fetch(again.url + '/api/preferences')).json();
  assert.equal(value.theme, 'blue');
  assert.deepEqual(value.sort, { akira: 'newest' }); assert.deepEqual(value.order, { akira: ['chat:akira:1'] }); assert.deepEqual(value.dormant, { hours: 24, agents: { akira: 6 } });
});

test('new-chat defaults: central and per agent, each field on its own, null resets, stored across a restart', async t => {
  const { home, channel } = await start(t);
  assert.deepEqual(defaults.sessionDefaults, { model: null, thinking: null, agents: {} });
  let value = await (await post(channel, { sessionDefaults: { agent: null, model: 'anthropic/claude-opus', thinking: 'high' } })).json();
  assert.deepEqual(value.sessionDefaults, { model: 'anthropic/claude-opus', thinking: 'high', agents: {} });
  value = await (await post(channel, { sessionDefaults: { agent: 'akira', thinking: 'low' } })).json();
  assert.deepEqual(value.sessionDefaults.agents, { akira: { thinking: 'low' } }, 'only the given field is overridden; the model is inherited');
  value = await (await post(channel, { sessionDefaults: { agent: 'akira', model: 'homelab/muse' } })).json();
  assert.deepEqual(value.sessionDefaults.agents, { akira: { thinking: 'low', model: 'homelab/muse' } });
  value = await (await post(channel, { sessionDefaults: { agent: 'akira', thinking: null } })).json();
  assert.deepEqual(value.sessionDefaults.agents, { akira: { model: 'homelab/muse' } }, 'null = inherit the central value again');
  value = await (await post(channel, { sessionDefaults: { agent: null, thinking: null } })).json();
  assert.deepEqual(value.sessionDefaults, { model: 'anthropic/claude-opus', thinking: null, agents: { akira: { model: 'homelab/muse' } } });
  await channel.stop();
  const file = path.join(home, 'webui', 'preferences.json'), stored = JSON.parse(await readFile(file, 'utf8'));
  stored.sessionDefaults.agents.bad = { thinking: 'ultra', model: 'has space' }; stored.sessionDefaults.agents.__proto__ = { model: 'x/y' };
  await writeFile(file, JSON.stringify(stored));
  const again = new WebUIChannel({ home, port: 0 }); await again.start(async () => {}); t.after(() => again.stop());
  assert.deepEqual((await (await fetch(again.url + '/api/preferences')).json()).sessionDefaults, { model: 'anthropic/claude-opus', thinking: null, agents: { akira: { model: 'homelab/muse' } } });
  value = await (await post(again, { sessionDefaults: { agent: 'akira', model: null } })).json();
  assert.deepEqual(value.sessionDefaults.agents, {}, 'an agent without own values is forgotten');
});

test('new-chat defaults: refused shapes change nothing', async t => {
  const { channel } = await start(t);
  for (const body of [{ sessionDefaults: {} }, { sessionDefaults: { agent: null } }, { sessionDefaults: { agent: null, thinking: 'ultra' } }, { sessionDefaults: { agent: null, model: 'a b' } },
    { sessionDefaults: { agent: null, model: 5 } }, { sessionDefaults: { agent: '__proto__', model: 'x/y' } }, { sessionDefaults: { agent: 'a:b', model: 'x/y' } },
    { sessionDefaults: { agent: null, model: 'x/y', extra: 1 } }, { sessionDefaults: { agent: null, model: 'x'.repeat(301) } }, { sessionDefaults: 'x' }]) {
    assert.equal((await post(channel, body)).status, 400, JSON.stringify(body));
  }
  assert.deepEqual((await (await fetch(channel.url + '/api/preferences')).json()).sessionDefaults, defaults.sessionDefaults);
  assert.equal(applyPatch(defaults, { sessionDefaults: { agent: 'akira', model: 'x/y' } }).sessionDefaults.agents.akira.model, 'x/y');
  assert.deepEqual(defaults.sessionDefaults.agents, {}, 'applyPatch never mutates its input');
});
