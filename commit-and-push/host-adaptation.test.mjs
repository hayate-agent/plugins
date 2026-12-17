import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPlugin } from './index.mjs';
import { createDefaultProvider } from './default-provider.mjs';
import { createPiReviewer } from './pi-reviewer.mjs';

// Set HAYATE_PLUGIN_HOST_MODULE to the installed dist/plugins.js to exercise
// the real v1 registration host; the test does not activate the live agent.
test('installed v1 host registers API decision bridge and evidence-bound reviewer', { skip: !process.env.HAYATE_PLUGIN_HOST_MODULE }, async () => {
  const { PluginHost } = await import(pathToFileURL(process.env.HAYATE_PLUGIN_HOST_MODULE).href);
  const dir = await mkdtemp(join(tmpdir(), 'hayate-host-adaptation-'));
  try {
    const state = { root: dir, fingerprint: 'a'.repeat(64), worktreeFingerprint: 'work', targetFingerprint: 'target', paths: ['a'], commitPaths: ['old'], remote: 'origin', ref: 'refs/heads/topic', tree: 'b'.repeat(40) };
    const host = new PluginHost();
    await host.load([], { agent: 'test', home: dir, cwd: dir, executionContexts: { get: () => ({ cwd: dir, directories: [dir] }) } }, [], [], [createPlugin(undefined, async () => state)]);
    const slash = host.commands.get('commit-and-push');
    assert.equal(slash.admin,true);
    const args = JSON.stringify({paths:['a'],remote:'origin',ref:state.ref,message:'change'});
    const { requestId: previewId } = JSON.parse(await slash.run('--preview ' + args, {sessionKey:'chat',operatorAuthorized:true}));
    assert.match(await host.commands.get('commit_push_decision').run('show ' + previewId,{sessionKey:'chat'}),/commitPaths/);
    const requestTool = host.tools.get('plugin_commit_and_push_request_decision');
    const command = host.commands.get('commit_push_decision');
    const service = host.services.get('commit-and-push-decisions').implementation;
    assert.equal(command.admin, true);
    const { requestId } = JSON.parse(await requestTool.execute({ paths: ['a'], remote: 'origin', ref: state.ref }, { sessionKey: 'api-session' }));
    assert.match(await command.run(`show-request ${requestId}`, { sessionKey: 'console:local' }), /commitPaths/);
    assert.match(await command.run(`approve-request ${requestId}`, { sessionKey: 'console:local' }), /requesting session/);
    const snapshot = { root: dir, fingerprint: 'work', entries: [] };
    const target = { remote: state.remote, ref: state.ref, fingerprint: 'target', commits: [] };
    const payload = { snapshot, target, fingerprint: state.fingerprint, tree: state.tree, commits: [], worktree: { staged: Buffer.from('STAGED_MARKER'), unstaged: Buffer.alloc(0), untracked: [] }, preparedEvidence: Buffer.from('PREPARED_MARKER') };
    assert.equal(await service.authorizeEvidence(payload, undefined, 'api-session'), true);
    assert.equal(await service.authorizeEvidence(payload, undefined, 'console:local'), false);
    assert.equal(await service.authorizeEvidence({ ...payload, tree: 'c'.repeat(40) }, undefined, 'api-session'), false);
    const child = join(dir, 'reviewer.mjs');
    await writeFile(child, `import {writeFileSync} from 'node:fs';\nlet s=''; for await (const c of process.stdin) s+=c;\nif (!s.includes('STAGED_MARKER') || !s.includes('PREPARED_MARKER') || !s.includes('${state.fingerprint}')) process.exit(2);\nconst m=s.match(/write exactly (\\{"token":"[a-f0-9]+","state":"PASS"\\}) to ([^ ]+) only/);\nif (!m) process.exit(3); writeFileSync(m[2], m[1]);\nconsole.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop'}}));\n`);
    const provider = createDefaultProvider({ services: host.services }, { reviewerFactory: () => createPiReviewer({ command: process.execPath, spawnArgs: [child], timeoutMs: 2000 }) });
    const result = await provider.review(snapshot, target, undefined, state.fingerprint, [], payload.worktree, state.tree, payload.preparedEvidence);
    assert.equal(result.status, 'passed');
    assert.equal(result.reviewedFingerprint, state.fingerprint);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
