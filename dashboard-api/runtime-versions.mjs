import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { activeDashboardPlugins, sourceRevision, releaseLines } from '../shared/runtime-release-info.mjs';

const cursor = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const uuid = value => typeof value === 'string' && cursor.test(value);
const MAX_CURSOR_COUNT = 512;
const seq = value => Number.isSafeInteger(value) && value >= 0;
const keys = value => value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [];
async function read(file) {
  const fd = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.size > 128 * 1024) throw Error('Invalid version state');
    const { bytesRead, buffer } = await fd.read(Buffer.alloc(128 * 1024 + 1), 0, 128 * 1024 + 1, 0);
    if (bytesRead > 128 * 1024) throw Error('Oversized version state');
    return JSON.parse(buffer.toString('utf8', 0, bytesRead));
  } finally { await fd.close(); }
}
async function save(file, value) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + randomUUID();
  try {
    const fd = await open(temporary, 'wx', 0o600);
    try { await fd.writeFile(JSON.stringify(value)); await fd.sync(); } finally { await fd.close(); }
    await rename(temporary, file);
    const directory = await open(path.dirname(file), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await rm(temporary, { force: true }); }
}
const clean = value => value?.component === 'plugins-gateway' && sourceRevision(value.revision) ? {
  component: 'plugins-gateway', revision: value.revision,
  ...(typeof value.variant === 'string' && /^[a-f0-9]{64}$/.test(value.variant) ? { variant: value.variant } : {}),
  ...(releaseLines(value.notes) ? { notes: value.notes } : {}),
  ...(sourceRevision(value.fromRevision) ? { fromRevision: value.fromRevision } : {}),
} : undefined;

/** Keeps gateway activations and acknowledgements outside the browser cache. The
 * caller must authenticate every read and write and use the session principal. */
export function dashboardRuntimeVersions(home, { installed = activeDashboardPlugins, clock = Date.now } = {}) {
  const file = path.join(home, 'webui', 'gateway-version-history.json');
  let gateway, writing = Promise.resolve();
  const scopeKey = randomBytes(32);
  const scope = principal => createHmac('sha256', scopeKey).update(principal).digest('hex');
  const serialize = fn => { const task = writing.then(fn); writing = task.catch(() => {}); return task; };
  const ackFile = principal => path.join(home, 'webui', 'update-ack', createHash('sha256').update(principal).digest('hex') + '.json');
  async function acknowledgements(principal) {
    const value = await read(ackFile(principal)).catch(() => undefined);
    return Object.fromEntries(keys(value).filter(([id, n]) => cursor.test(id) && seq(n)).slice(-MAX_CURSOR_COUNT));
  }
  return {
    read: () => gateway && structuredClone(gateway),
    acknowledgements, scope,
    acknowledge(principal, patch) {
      const entries = keys(patch?.cursors);
      const baseline = patch?.mode === 'baseline';
      if (!baseline && patch?.mode !== 'dismiss') throw Object.assign(Error('Invalid update acknowledgement mode'), { status: 400 });
      if (Object.keys(patch).length !== 2 || !entries.length || entries.length > 32 || entries.some(([id, n]) => !cursor.test(id) || !seq(n))) throw Object.assign(Error('Invalid update acknowledgement'), { status: 400 });
      return serialize(async () => {
        const last = await acknowledgements(principal);
        for (const [id, n] of entries) { const high = baseline ? last[id] ?? n : Math.max(last[id] ?? 0, n); delete last[id]; last[id] = high; }
        const next = Object.fromEntries(Object.entries(last).slice(-MAX_CURSOR_COUNT));
        await save(ackFile(principal), next); return next;
      });
    },
    activate() {
      return serialize(async () => {
        const active = clean(await installed());
        if (!active) return;
        let last = await read(file).catch(() => undefined);
        if (!uuid(last?.installation) || !seq(last.sequence) || !clean(last.active?.[0])) last = undefined;
        const before = clean(last?.active?.[0]);
        const events = (Array.isArray(last?.events) ? last.events : []).slice(-12).flatMap(event => {
          const change = event?.changes?.[0], after = clean(change?.after), before = clean(change?.before);
          return seq(event?.sequence) && Number.isFinite(event.at) && after && before ? [{ sequence: event.sequence, at: event.at, changes: [{ before, after, ...(change.rollback === true ? { rollback: true } : {}) }] }] : [];
        });
        const sequence = (last?.sequence ?? 0) + (before && (before.revision !== active.revision || before.variant !== active.variant) ? 1 : 0);
        if (sequence !== (last?.sequence ?? 0)) events.push({ sequence, at: clock(), changes: [{ before: { ...before, notes: undefined }, after: active, ...(before.revision !== active.revision && !before.variant && !active.variant && before.fromRevision === active.revision ? { rollback: true } : {}) }] });
        const next = { schema: 1, installation: last?.installation ?? randomUUID(), sequence, active: [active], events: events.slice(-12) };
        if (JSON.stringify(last) !== JSON.stringify(next)) await save(file, next);
        gateway = next;
      });
    },
  };
}
