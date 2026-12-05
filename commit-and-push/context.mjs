import { realpath } from 'node:fs/promises';
import { inspectChanges } from './inspect.mjs';

// Host session directories delimit where the session operates; membership does
// not itself establish that the worktree is controlled by this agent.
export async function inspectSessionWorktree(executionContexts, sessionKey, { signal, inspect = inspectChanges, resolve = realpath } = {}) {
  if (!executionContexts || typeof executionContexts.get !== 'function') throw new Error('Host execution context is unavailable');
  const context = executionContexts.get(sessionKey);
  if (!context || typeof context.cwd !== 'string' || !Array.isArray(context.directories) || !context.directories.every(x => typeof x === 'string')) {
    throw new Error('Invalid host execution context');
  }
  const snapshot = await inspect(context.cwd, { signal });
  const root = await resolve(snapshot.root);
  const directories = await Promise.all(context.directories.map(directory => resolve(directory)));
  // Deliberately do not infer authorization for a parent repository from a
  // session context which is only scoped to one of its subdirectories.
  if (!directories.includes(root)) throw new Error('Worktree root is not an exact host session directory');
  return snapshot;
}
