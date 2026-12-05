import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectSessionWorktree } from './context.mjs';

const resolve = async path => path === '/alias' ? '/repo' : path;
const inspect = async cwd => ({ root: '/repo', cwd });

test('uses host-owned session cwd and canonical exact root', async () => {
  const contexts = { get: key => ({ cwd: '/repo/sub', directories: ['/alias'], key }) };
  assert.deepEqual(await inspectSessionWorktree(contexts, 'session', { resolve, inspect }), { root: '/repo', cwd: '/repo/sub' });
});

test('rejects missing context and directories scoped only to a child', async () => {
  await assert.rejects(inspectSessionWorktree(undefined, 's'), /unavailable/);
  await assert.rejects(inspectSessionWorktree({ get: () => ({ cwd: '/repo/sub', directories: ['/repo/sub'] }) }, 's', { resolve, inspect }), /exact host session directory/);
  await assert.rejects(inspectSessionWorktree({ get: () => ({ cwd: '/repo', directories: [null] }) }, 's', { resolve, inspect }), /Invalid host/);
});
