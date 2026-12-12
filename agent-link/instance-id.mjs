import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const validInstanceId = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const loading = new Map();

// Both native transports use the same persistent identity. It is not a credential and
// must only be acted on after the target transport has authenticated the pairing.
export function agentInstanceId(home) {
  const file = path.join(home, 'agent-link', 'instance-id');
  if (!loading.has(file)) loading.set(file, (async () => {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    try { await writeFile(file, randomUUID(), { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const id = (await readFile(file, 'utf8')).trim();
    if (!validInstanceId(id)) throw Error('Invalid local AgentLink instance ID');
    return id;
  })().finally(() => loading.delete(file)));
  return loading.get(file);
}
