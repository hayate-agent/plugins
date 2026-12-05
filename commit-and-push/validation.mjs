import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { inspectChanges } from './inspect.mjs';

const exec = promisify(execFile);

async function runCommand(root, command, signal) {
  try {
    await exec(command.file, command.args, {
      cwd: root, signal, timeout: command.timeoutMs, maxBuffer: 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  } catch {
    // Output and errors can contain credentials. Do not copy them into tool results.
    throw new Error('Validation command failed or was interrupted');
  }
}

// Commands come from trusted plugin configuration, never from model tool input.
// A successful validation is usable only for exactly the reviewed snapshot.
export async function validateSnapshot(snapshot, commands, { inspect = inspectChanges, run = runCommand, signal } = {}) {
  if (!snapshot || typeof snapshot.root !== 'string' || !snapshot.root ||
      typeof snapshot.fingerprint !== 'string' || !snapshot.fingerprint ||
      !Array.isArray(commands)) throw new Error('Snapshot and configured validation commands are required');
  // Freeze the command plan before any asynchronous work. Configuration can be
  // reloaded while validation is running; do not silently mix two plans.
  const plan = commands.map(command => {
    if (!command || typeof command.file !== 'string' || !command.file || command.file.includes('\0') ||
        !Array.isArray(command.args) || !command.args.every(x => typeof x === 'string' && !x.includes('\0')) ||
        !Number.isSafeInteger(command.timeoutMs) || command.timeoutMs < 1) throw new Error('Invalid configured validation command');
    return Object.freeze({ file: command.file, args: Object.freeze([...command.args]), timeoutMs: command.timeoutMs });
  });
  const check = async () => {
    const current = await inspect(snapshot.root, { signal });
    if (current?.root !== snapshot.root || current?.fingerprint !== snapshot.fingerprint) throw new Error('Worktree changed during validation');
  };
  await check();
  for (const command of plan) {
    if (signal?.aborted) throw new Error('Validation interrupted');
    try { await run(snapshot.root, command, signal); }
    catch { throw new Error('Validation command failed or was interrupted'); }
    await check();
  }
  return { fingerprint: snapshot.fingerprint, count: plan.length };
}
