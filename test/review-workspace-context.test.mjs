import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewPlugin } from '../src/review-plugin.ts';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

test('formal review tool and command resolve the session workspace instead of captured startup cwd', async () => {
  const calls = [];
  const service = {
    summarize: value => value,
    status: async cwd => { calls.push(['status', cwd]); return cwd; },
    run: async (cwd, key) => { calls.push(['run', cwd, key]); return cwd; },
    assess: async cwd => { calls.push(['assess', cwd]); return cwd; },
    extendBudget: async cwd => { calls.push(['extend', cwd]); return cwd; },
  };
  let tool, command;
  reviewPlugin(service, '/startup-not-a-repo', key => key === 'a' ? '/repo-a' : '/repo-b').activate({ registerTool(value) { tool = value; }, registerCommand(value) { command = value; } });
  assert.equal(await tool.execute({ action: 'status' }, { sessionKey: 'a' }), '/repo-a');
  assert.equal(await tool.execute({ action: 'run' }, { sessionKey: 'b' }), '/repo-b');
  assert.equal(await tool.execute({ action: 'status' }, { sessionKey: 'a', cwd: '/host-resolved' }), '/host-resolved');
  assert.equal(await command.run('status', { sessionKey: 'b' }), '/repo-b');
  assert.equal(await command.run('extend id 1 base fingerprint reason', { sessionKey: 'a' }), '/repo-a');
  assert.equal(calls.some(call => call[1] === '/startup-not-a-repo'), false);
});

test('real formal review uses two independent Git changesets while the startup cwd is not a repository', { skip: !process.env.HARNESS_CORE_ROOT }, async t => {
  const core = path.resolve(process.env.HARNESS_CORE_ROOT);
  const load = file => import(pathToFileURL(path.join(core, file)).href);
  const { git } = await load('src/changeset.ts');
  const { ReviewService } = await load('src/builtin-plugins/review.js');
  const { reviewConfig } = await load('src/review-config.ts');
  const { testReviewExecution } = await load('test/review-test-executor.ts');
  const home = await mkdtemp(path.join(os.tmpdir(), 'workspace-formal-review-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const roots = ['a', 'b'].map(name => path.join(home, name));
  const backend = { async review() { return '{"findings":[]}'; } };
  const service = new ReviewService(home, reviewConfig({ enabled: true, mandatory: { publish: true } }), backend, async () => {}, testReviewExecution(backend));
  for (const root of roots) {
    await mkdir(root); await git(root, ['init']); await git(root, ['config', 'user.name', 'Fixture']);
    await git(root, ['config', 'user.email', 'fixture@example.invalid']);
    await writeFile(path.join(root, 'code.ts'), 'export const version = 1;\n'); await git(root, ['add', '.']); await git(root, ['commit', '-m', 'Base']);
    await service.prepare(root); await writeFile(path.join(root, 'code.ts'), 'export const version = 2;\n');
  }
  let tool;
  reviewPlugin(service, home, key => roots[key === 'a' ? 0 : 1]).activate({ registerTool(value) { tool = value; }, registerCommand() {} });
  await Promise.all(['a', 'b'].map(sessionKey => tool.execute({ action: 'run' }, { sessionKey })));
  for (const root of roots) { const state = await service.status(root); assert.equal(state.root, root); assert.equal(state.status, 'passed'); await service.assertAllowed(root, 'publish'); }
});

test('explicit review after updating an unpushed branch excludes only accepted default-branch history', { skip: !process.env.HARNESS_CORE_ROOT }, async t => {
  const load = file => import(pathToFileURL(path.resolve(process.env.HARNESS_CORE_ROOT, file)).href);
  const { git } = await load('src/changeset.ts');
  const { ReviewService } = await load('src/builtin-plugins/review.js');
  const { reviewConfig } = await load('src/review-config.ts');
  const { testReviewExecution } = await load('test/review-test-executor.ts');
  const home = await mkdtemp(path.join(os.tmpdir(), 'dirty-boundary-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = path.join(home, 'work');
  await mkdir(root);
  const run = (...args) => git(root, args);
  await run('init', '-b', 'topic');
  await run('config', 'user.name', 'Fixture');
  await run('config', 'user.email', 'fixture@example.invalid');
  const commit = async () => { await run('add', '.'); await run('commit', '-m', 'fixture'); };
  const write = (file, value) => writeFile(path.join(root, file), value);
  await write('a.ts', 'base'); await commit();
  const backend = { async review() { return '{"findings":[]}'; } };
  const service = new ReviewService(home, reviewConfig({ enabled: true, mandatory: { publish: true } }), backend, async () => {}, testReviewExecution(backend));
  await service.prepare(root);
  await write('a.ts', 'approved');
  const first = await service.run(root, 'first');
  await write('history.ts', 'historical line\\n'.repeat(40000)); await commit();
  const head = (await run('rev-parse', 'HEAD')).trim();
  await write('a.ts', 'staged'); await run('add', '.');
  await write('b.ts', 'new');
  await assert.rejects(service.run(root, 'local'), /maxBuffer|size limit/);
  await run('update-ref', 'refs/remotes/origin/main', head);
  await run('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  const next = await service.run(root, 'second');
  assert.equal(next.base, head);
  assert.equal(next.history.at(-1).approvedFingerprint, first.approvedFingerprint);
  assert.notEqual(next.approvedFingerprint, first.approvedFingerprint);
  assert.deepEqual((await service.changes(root)).files, ['a.ts', 'b.ts']);
  await service.assertAllowed(root, 'publish');
  await write('a.ts', 'not approved');
  await assert.rejects(service.assertAllowed(root, 'publish'), /gate blocks/);
});

test('review tool and command can target a worktree inside the session workspace, never outside', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'review-target-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const wt = path.join(home, '.worktrees', 'feature'); await mkdir(wt, { recursive: true });
  const outside = await mkdtemp(path.join(os.tmpdir(), 'review-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const { symlink } = await import('node:fs/promises');
  await symlink(outside, path.join(home, 'escape'));
  const { realpathSync } = await import('node:fs');
  const calls = [];
  const service = { summarize: v => v, status: async cwd => { calls.push(cwd); return cwd; }, run: async cwd => cwd, assess: async cwd => cwd, extendBudget: async cwd => cwd };
  let tool, command;
  reviewPlugin(service, home).activate({ registerTool(v) { tool = v; }, registerCommand(v) { command = v; } });
  const real = realpathSync(wt);
  assert.equal(await tool.execute({ action: 'status', path: '.worktrees/feature' }, { sessionKey: 'a' }), real);
  assert.equal(await tool.execute({ action: 'status', path: wt }, { sessionKey: 'a' }), real);
  assert.equal(await tool.execute({ action: 'status' }, { sessionKey: 'a' }), home);
  assert.equal(await command.run('path=.worktrees/feature status', { sessionKey: 'a' }), real);
  for (const bad of ['..', outside, 'escape', 'missing', '.worktrees/feature/../../..']) {
    await assert.rejects(() => tool.execute({ action: 'status', path: bad }, { sessionKey: 'a' }), /Review path/, bad);
  }
  await assert.rejects(() => command.run(`path=${outside} status`, { sessionKey: 'a' }), /Review path/);
});
