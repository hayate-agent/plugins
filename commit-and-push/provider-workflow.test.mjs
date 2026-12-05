import test from 'node:test';
import assert from 'node:assert/strict';
import { createConfiguredPlugin } from './configured-plugin.mjs';
import { prepareCommit } from './prepare.mjs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverValidationCommands } from './default-validation.mjs';
import { reviewPushSnapshot } from './push-review.mjs';

test('configured entrypoint discovers validation from the bound worktree', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'validation-plan-'));
  try {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    const services = new Map(), tools = [];
    createConfiguredPlugin({ authorizeControl: async () => true, authorizePaths: async () => true,
      authorizeEvidence: async () => true }, undefined, async (_contexts, sessionKey) => {
      assert.equal(sessionKey, 's'); return { root: dir };
    }).activate({
      services, registerService: (name, version, implementation) => services.set(name, { version, implementation }),
      registerTool: tool => tools.push(tool), executionContexts: { get: () => ({ cwd: dir, directories: [dir] }) },
    });
    assert.equal(tools[0].name, 'plugin_commit_and_push');
    assert.deepEqual(await services.get('commit-and-push-provider').implementation.validationCommands({ sessionKey: 's' }),
      await discoverValidationCommands(dir));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('registered workflow composes provider plugin and reviewer process without Git effects', async () => {
  const head = 'a'.repeat(40), tree = 'b'.repeat(40), id = 'c'.repeat(40);
  const snapshot = { root: '/repo', head, fingerprint: 'state', entries: [{ status: ' M', paths: ['a'] }] };
  const target = { remote: 'origin', ref: 'refs/heads/feature/topic', fingerprint: 'target', base: head, commits: [id] };
  const commits = [{ id, metadata: 'metadata', patch: 'old patch' }];
  const worktree = { staged: Buffer.from(''), unstaged: Buffer.from('change'), untracked: [] };
  const script = `let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>{let p=require('node:v8').deserialize(Buffer.from(JSON.parse(s).payload,'base64'));if(p.target.remote!=='origin'||p.target.commits.length!==1||p.commits[0].patch!=='old patch'||p.tree!==${JSON.stringify(tree)}||p.preparedEvidence.toString()!=='prepared')process.exit(2);process.stdout.write(JSON.stringify({status:'passed',findings:[],reviewedFingerprint:p.fingerprint}))})`;
  let finished = 0, disclosures = 0, control = true, pathsAllowed = true;
  const services = new Map(), tools = [];
  const config = { reviewer: { executable: process.execPath, args: ['-e', script] }, credentialMarkers: ['secret'],
    authorizeControl: async () => control, authorizePaths: async () => pathsAllowed,
    authorizeEvidence: async () => { disclosures++; return true; },
    validationCommands: async () => [{ file: 'true', args: [], timeoutMs: 1000 }], protectedPaths: ['private']
  };
  const deps = {
    inspectCommitPaths: async () => ['prior-file'],
    prepare: options => prepareCommit({ ...options, guardGit: async () => ({}), inspectSession: async () => snapshot,
      inspectTarget: async () => target,
      reviewChanges: (root, remote, ref, review, extra) => reviewPushSnapshot(root, remote, ref, review, { ...extra,
        inspect: async () => snapshot, inspectTarget: async () => target, prepareTree: async () => tree,
        collectCommitEvidence: async () => commits, collectWorktreeEvidence: async () => worktree,
        collectPreparedEvidence: async () => Buffer.from('prepared') }),
      validate: async (actual, commands) => ({ fingerprint: actual.fingerprint, count: commands.length }) }),
    finalize: async ({ prepared, push }) => { finished++; assert.equal(prepared.tree, tree); assert.equal(push, true); return { simulated: true }; },
  };
  const plugin = createConfiguredPlugin(config, deps);
  assert.equal(plugin.apiVersion, 1);
  plugin.activate({ registerService: (name, version, implementation) => services.set(name, { version, implementation }),
    registerTool: t => tools.push(t), services, executionContexts: {} });
  const input = { paths: ['a'], remote: 'origin', ref: 'refs/heads/feature/topic', message: 'x', noPush: false };
  control = false;
  await assert.rejects(tools[0].execute(input, { sessionKey: 's' }), /workflow failed/);
  assert.equal(disclosures, 0); assert.equal(finished, 0);
  control = true; pathsAllowed = false;
  await assert.rejects(tools[0].execute(input, { sessionKey: 's' }), /workflow failed/);
  assert.equal(disclosures, 0); assert.equal(finished, 0);
  pathsAllowed = true;
  const result = await tools[0].execute(input, { sessionKey: 's' });
  assert.deepEqual(JSON.parse(result), { simulated: true, validation: { status: 'passed', count: 1 } });
  assert.equal(disclosures, 1); assert.equal(finished, 1);
});
