import { task } from './contract.mjs';

export class Assignments {
  #busy = false;
  constructor(store) { this.store = store; }
  list(after, limit) {
    const { events, sequence } = this.store.read();
    const rows = events.filter(e => e.id > after).slice(0, limit);
    return { events: rows, next: rows.at(-1)?.id ?? after, latest: sequence, truncated: events.length > 0 && after < events[0].id - 1 };
  }
  async poll(connections, signal) {
    if (this.#busy) return [];
    this.#busy = true;
    try {
      const failed = [];
      for (const connection of connections) {
        if (signal?.aborted) break;
        if (!connection.adapter.list_my_assignments) continue;
        try {
          const { account, tasks } = await connection.adapter.list_my_assignments({ signal });
          const byId = new Map(tasks.map(t => [t.id, t]));
          await this.store.change(state => {
            const previous = state.baselines.find(b => b.connection === connection.id);
            if (previous?.account === account) {
              const old = new Set(previous.ids);
              for (const [id, t] of byId) if (!old.has(id)) state.events.push({ id: ++state.sequence, type: 'assignment_added', detectedAt: new Date().toISOString(), task: task(connection, t) });
            }
            state.baselines = state.baselines.filter(b => b.connection !== connection.id);
            state.baselines.push({ connection: connection.id, account, ids: [...byId.keys()] });
            state.events = state.events.slice(-2000);
          });
        } catch { failed.push(connection.id); }
      }
      return failed;
    } finally { this.#busy = false; }
  }
}
