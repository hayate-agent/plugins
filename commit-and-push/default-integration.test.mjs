import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDecisionStore } from './decision-store.mjs';
import { createDecisionService } from './decision-service.mjs';
import { registerDecisionCommand } from './decision-command.mjs';
import { fingerprintReviewState, reviewPushSnapshot } from './push-review.mjs';
import { createPiReviewer } from './pi-reviewer.mjs';
import { prepareCommit } from './prepare.mjs';
import { finalizeCommit } from './finalize.mjs';
import { runWorkflow } from './workflow.mjs';
import { inspectCommitOnlyTarget } from './target.mjs';

test('approved default provider flows through PI adapter and simulated finalization', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'default-integration-'));
  try {
    // Test double for the PI child protocol; this is not a real model review.
    const fake = join(dir, 'fake.mjs');
    await writeFile(fake, `import {writeFileSync} from 'node:fs'; let s=''; for await (const c of process.stdin) s+=c; const m=s.match(/write exactly (\\{"token":"[a-f0-9]+","state":"PASS"\\}) to ([^ ]+) only/); if(!m) process.exit(2); writeFileSync(m[2],m[1]); console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop'}}));`);
    const head = 'a'.repeat(40), tree = 'b'.repeat(40), commit = 'c'.repeat(40);
    const snapshot = { root: dir, branch: 'feature', head, fingerprint: 'work', entries: [{ status: ' M', paths: ['a'] }] };
    const target = await inspectCommitOnlyTarget(snapshot, 'origin', 'refs/heads/main');
    const state = { root: dir, worktreeFingerprint: snapshot.fingerprint, targetFingerprint: target.fingerprint,
      paths: ['a'], commitPaths: [], remote: target.remote, ref: target.ref, tree, fingerprint: fingerprintReviewState(snapshot, target, tree) };
    const store = createDecisionStore({ nonce: () => '1'.repeat(32) });
    const service = createDecisionService(store, {}, async () => snapshot);
    let command; registerDecisionCommand({ registerCommand: c => { command = c; } }, store);
    const { requestId } = service.requestDecision(state, { sessionKey: 's' });
    assert.match(await command.run(`approve ${requestId}`, { sessionKey: 's' }), /recorded/);
    const api = { executionContexts: {}, services: { get: name => name === 'commit-and-push-decisions' ? { version: 1, implementation: service } : undefined } };
    const commands = [];
    const prepare = options => prepareCommit({ ...options, inspectSession: async () => snapshot, guardGit: async () => ({}), inspectTarget: async () => target,
      reviewChanges: (root, remote, ref, review, extra) => reviewPushSnapshot(root, remote, ref, review, { ...extra,
        inspect: async () => snapshot, inspectTarget: async () => target, prepareTree: async () => tree,
        collectCommitEvidence: async () => [],
        collectWorktreeEvidence: async () => ({ staged: Buffer.alloc(0), unstaged: Buffer.from('diff'), untracked: [] }),
        collectPreparedEvidence: async () => Buffer.from('prepared') }),
      validate: async () => ({ fingerprint: snapshot.fingerprint, count: 0 }) });
    const result = await runWorkflow(api, { paths: ['a'], remote: 'origin', ref: target.ref, message: 'change', noPush: true }, { sessionKey: 's' }, {
      defaultProviderOptions: { inspectSession: async () => snapshot, discoverChecks: async () => [], review: createPiReviewer({ command: process.execPath, spawnArgs: [fake], timeoutMs: 2000 }) },
      inspectCommitPaths: async () => [], prepare,
      finalize: options => finalizeCommit({ ...options, inspect: async () => snapshot, inspectTarget: async () => target,
        guardGit: async () => {}, verifyStaged: async () => true, verifyCommit: async () => 'd'.repeat(40),
        git: async (_root, args) => { commands.push(args); } }),
    });
    assert.deepEqual(commands.map(args => args[0]), ['--literal-pathspecs', 'commit']);
    assert.equal(result.committed, true); assert.equal(result.pushed, false);
    assert.deepEqual(result.validation, { count: 0, status: 'not-run' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
