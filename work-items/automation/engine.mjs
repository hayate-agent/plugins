// Optional, single-writer event inbox. No timers or HTTP listeners at module load.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';

const valid = (s) => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(s);
export function automation({ database, bindings, providers, board, now = Date.now }) {
  const routes = new Map();
  for (const b of bindings) {
    const provider = providers.get(b.provider);
    if (
      !provider ||
      !valid(b.id) ||
      !valid(b.project) ||
      !valid(b.identity) ||
      routes.has(b.id) ||
      !Array.isArray(b.allow) ||
      b.allow.some((a) => !Object.hasOwn(provider.rules, a)) ||
      (b.intervalSeconds !== undefined &&
        (!Number.isSafeInteger(b.intervalSeconds) || b.intervalSeconds < 60))
    )
      throw Error('Invalid binding');
    routes.set(b.id, { b, provider });
  }
  const db = new DatabaseSync(database);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, binding TEXT, event TEXT, state TEXT, tries INTEGER, due INTEGER);
    CREATE TABLE IF NOT EXISTS policies (binding TEXT PRIMARY KEY, config TEXT, rules TEXT);
    CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY, binding TEXT, at INTEGER, event TEXT, outcome TEXT);`);
  const sql = (query) => db.prepare(query);
  const log = (id, event, outcome) =>
    sql('INSERT INTO audit(binding,at,event,outcome) VALUES(?,?,?,?)').run(id, now(), event, outcome);
  const hash = (value) => createHash('sha256').update(value).digest('hex');
  for (const { binding } of sql('SELECT binding FROM policies').all())
    if (!routes.has(binding)) {
      sql('DELETE FROM policies WHERE binding=?').run(binding);
      sql('DELETE FROM jobs WHERE binding=?').run(binding);
    }
  for (const [id, { b }] of routes) {
    const digest = hash(JSON.stringify(b));
    if (sql('SELECT config FROM policies WHERE binding=?').get(id)?.config !== digest) {
      sql('DELETE FROM jobs WHERE binding=?').run(id);
      sql('DELETE FROM audit WHERE binding=?').run(id);
      sql('INSERT OR REPLACE INTO policies VALUES(?,?,?)').run(id, digest, '[]');
      log(id, 'config', 'disabled');
    }
  }
  const policy = (id) => JSON.parse(sql('SELECT rules FROM policies WHERE binding=?').get(id).rules);
  let stopped = false,
    running,
    timer;
  function enqueue(id, event, key = randomUUID()) {
    if (stopped || !routes.has(id) || !valid(event)) throw Error('Unavailable');
    const token = hash(JSON.stringify([id, event, key]));
    const added = sql("INSERT OR IGNORE INTO jobs VALUES(?,?,?,'pending',0,?)").run(
      token,
      id,
      event,
      now(),
    ).changes;
    if (added) log(id, event, 'queued');
    return !!added;
  }
  async function webhook(id, headers, bytes) {
    const route = routes.get(id);
    if (!route || stopped || bytes.length > 262144) return 403;
    let event;
    try {
      event = await route.provider.verify(route.b, headers, bytes);
    } catch {
      return 403;
    }
    if (!valid(event) || stopped) return 403;
    if (!policy(id).length) return 409;
    if (sql("SELECT count(*) AS n FROM jobs WHERE binding=? AND state='pending'").get(id).n >= 128)
      return 429;
    // Signatures authenticate the body, not the delivery-id header.
    enqueue(id, event, hash(bytes));
    return 202;
  }
  function settings(project, change) {
    if (change) {
      if (stopped) throw Error('Stopped');
      const route = routes.get(change.id);
      if (!route || route.b.project !== project) throw Error('Wrong binding');
      if (change.refresh === true) enqueue(change.id, 'reconcile');
      else {
        if (!Array.isArray(change.rules) || !change.rules.every((a) => route.b.allow.includes(a)))
          throw Error('Invalid policy');
        sql('UPDATE policies SET rules=? WHERE binding=?').run(
          JSON.stringify([...new Set(change.rules)]),
          change.id,
        );
        sql("UPDATE jobs SET state='cancelled' WHERE binding=? AND state='pending'").run(change.id);
        log(change.id, 'policy', 'changed');
        if (change.rules.length) {
          enqueue(change.id, 'reconcile');
          next.set(change.id, route.b.intervalSeconds ? now() + route.b.intervalSeconds * 1000 : Infinity);
        }
      }
    }
    return [...routes.values()]
      .filter(({ b }) => b.project === project)
      .map(({ b, provider }) => ({
        id: b.id,
        provider: b.provider,
        options: b.allow.map((key) => ({ key, label: provider.rules[key] })),
        rules: policy(b.id),
        audit: sql('SELECT at,event,outcome FROM audit WHERE binding=? ORDER BY seq DESC LIMIT 10').all(b.id),
      }));
  }
  async function drain() {
    const jobs = sql("SELECT * FROM jobs WHERE state='pending' AND due<=? ORDER BY due LIMIT 32").all(now());
    for (const job of jobs) {
      if (stopped) return;
      const id = job.binding,
        route = routes.get(id);
      if (!route) {
        sql('DELETE FROM jobs WHERE id=?').run(job.id);
        continue;
      }
      const { b, provider } = route;
      const active = () =>
        !stopped && sql('SELECT state FROM jobs WHERE id=?').get(job.id)?.state === 'pending';
      if (!active()) continue;
      try {
        const allowed = (key) => active() && policy(id).includes(key);
        const invoke = async (action, args = {}) => {
          if (
            !active() ||
            !(
              action === 'read' ||
              (action === 'ingest' && allowed('import')) ||
              (action === 'evidence' && (allowed('evidence') || allowed('merge')))
            )
          )
            throw Error('Revoked');
          return board(b.project, b.identity, 'board.' + action, args);
        };
        if (policy(id).length) {
          const state = await invoke('read');
          if (state.controller !== b.identity || state.paused || state.archived)
            throw Error('Inactive board');
          await provider.handle({
            binding: b,
            event: job.event,
            allowed,
            invoke,
            state,
            receipt: job.id,
            audit: (outcome) => {
              if (valid(outcome)) log(id, job.event, outcome);
            },
          });
        }
        if (!active()) continue;
        sql("UPDATE jobs SET state='done',due=? WHERE id=?").run(now(), job.id);
        log(id, job.event, 'done');
      } catch {
        if (!active()) continue;
        const tries = job.tries + 1,
          state = tries >= 6 ? 'failed' : 'pending';
        sql('UPDATE jobs SET state=?,tries=?,due=? WHERE id=?').run(
          state,
          tries,
          now() + Math.min(300000, 5000 * 2 ** tries),
          job.id,
        );
        log(id, job.event, state === 'failed' ? 'failed' : 'retry');
      }
    }
    sql("DELETE FROM jobs WHERE state!='pending' AND due<?").run(now() - 7 * 86400000);
    sql('DELETE FROM audit WHERE at<?').run(now() - 30 * 86400000);
  }
  const flush = () =>
    (running ??= drain().finally(() => {
      running = undefined;
    }));
  const next = new Map();
  function start() {
    if (timer || stopped) return;
    const tick = () => {
      for (const [id, { b }] of routes)
        if (policy(id).length && (next.get(id) ?? 0) <= now()) {
          if (!sql("SELECT 1 FROM jobs WHERE binding=? AND state='pending' AND event='reconcile'").get(id))
            enqueue(id, 'reconcile');
          next.set(id, b.intervalSeconds ? now() + b.intervalSeconds * 1000 : Infinity);
        }
      void flush().catch(() => console.error('Project automation inbox unavailable'));
    };
    timer = setInterval(() => {
      try {
        tick();
      } catch {
        console.error('Project automation scheduler unavailable');
      }
    }, 2000);
    timer.unref();
    tick();
  }
  async function stop() {
    stopped = true;
    clearInterval(timer);
    await running;
    db.close();
  }
  return { webhook, settings, flush, start, stop };
}
