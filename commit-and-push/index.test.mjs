import test from 'node:test';
import assert from 'node:assert/strict';
import plugin, { createPlugin } from './index.mjs';
import { prepareCommit } from './prepare.mjs';
import { reviewPushSnapshot } from './push-review.mjs';
import { registerCommitAndPushProvider } from './provider.mjs';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('registers inspect and guarded workflow tools with the Hayate v1 contract', async () => {
  const tools = [];
  plugin.activate({ registerTool: tool => tools.push(tool) });
  assert.equal(plugin.apiVersion, 1);
  assert.equal(tools.length, 4);
  assert.equal(tools[0].name, 'plugin_commit_and_push');
  assert.equal(tools[1].name, 'plugin_commit_and_push_preview');
  assert.equal(tools[2].name, 'plugin_commit_and_push_request_decision');
  assert.equal(tools[3].name, 'plugin_commit_and_push_inspect');
  assert.equal(tools[0].parameters.additionalProperties, false);
  await assert.rejects(tools[0].execute({ paths: ['a'], remote: 'origin', ref: 'refs/heads/main', message: 'x' }, { sessionKey: 's' }), /decision service unavailable/);
  await assert.rejects(tools[2].execute({ paths: ['a'], remote: 'origin', ref: 'refs/heads/main' }, { sessionKey: 's' }), /decision request service unavailable/);
  await assert.rejects(tools[3].execute({}, { sessionKey: 's' }), /context is unavailable/);
});

test('preview tool forwards the session and selected target without making a decision', async () => {
  const tools = [], contexts = {}, signal = new AbortController().signal;
  let received;
  createPlugin(undefined, async input => { received = input; return { fingerprint: 'preview' }; })
    .activate({ executionContexts: contexts, registerTool: tool => tools.push(tool) });
  const result = await tools[1].execute({ paths: ['a'], remote: 'origin', ref: 'refs/heads/main' }, { sessionKey: 's', signal });
  assert.deepEqual(JSON.parse(result), { fingerprint: 'preview' });
  assert.deepEqual(received, { executionContexts: contexts, sessionKey: 's', paths: ['a'], remote: 'origin', ref: 'refs/heads/main', noPush: undefined, signal });
});

test('decision request sends only freshly obtained preview and session to the service', async () => {
  const tools = [], contexts = {}, signal = new AbortController().signal;
  const state = { fingerprint: 'fresh', root: '/repo' };
  let received;
  const service = { requestDecision: async (...args) => { received = args; return { status: 'pending' }; } };
  createPlugin(undefined, async input => { assert.equal(input.sessionKey, 's'); return state; }).activate({
    executionContexts: contexts, registerTool: tool => tools.push(tool),
    services: { get: name => name === 'commit-and-push-decisions' ? { version: 1, implementation: service } : undefined },
  });
  const result = await tools[2].execute({ paths: ['a'], remote: 'origin', ref: 'refs/heads/main' }, { sessionKey: 's', signal });
  assert.deepEqual(JSON.parse(result), { status: 'pending' });
  assert.deepEqual(received, [state, { sessionKey: 's', signal }]);
});

test('registered workflow enters provider-backed preparation and fails closed on missing session context', async () => {
  const tools = [];
  const calls = [];
  const provider = {
    validationCommands: async ({ sessionKey }) => { calls.push(`validation:${sessionKey}`); return [{ file: 'true', args: [], timeoutMs: 1000 }]; },
    authorizeControl: async () => { calls.push('control'); return true; },
    authorizePaths: async () => { calls.push('paths'); return true; },
    authorizeEvidence: async () => { calls.push('evidence'); return true; },
    review: async () => { calls.push('review'); return { status: 'passed' }; },
  };
  const services = { get: name => { calls.push(`service:${name}`); return { version: 1, implementation: provider }; } };
  const executionContexts = { get: key => { calls.push(`context:${key}`); return undefined; } };
  plugin.activate({ registerTool: tool => tools.push(tool), services, executionContexts });
  await assert.rejects(tools[0].execute({ paths: ['a'], remote: 'origin', ref: 'refs/heads/main', message: 'x' }, { sessionKey: 's' }),
    /Commit-and-push workflow failed/);
  assert.deepEqual(calls, ['service:commit-and-push-decisions', 'service:commit-and-push-provider', 'validation:s', 'context:s']);
});

test('registered tool integrates review and validation and blocks denied disclosure without Git effects', async () => {
  const head = 'a'.repeat(40), tree = 'b'.repeat(40), commit = 'c'.repeat(40);
  const snapshot = { root: '/repo', head, fingerprint: 'worktree', entries: [{ status: ' M', paths: ['a'] }] };
  const target = { remote: 'origin', ref: 'refs/heads/feature/topic', fingerprint: 'target', base: head, commits: [commit] };
  const commits = [{ id: commit, metadata: 'metadata', patch: 'patch' }];
  const changes = { staged: Buffer.from(''), unstaged: Buffer.from('change'), untracked: [] };
  let allow = true, badReceipt = false, badValidation = false, commitPaths = ['existing-file'], reviews = 0, finalized = 0, validations = 0;
  const provider = {
    protectedPaths: ['private'],
    validationCommands: async () => [{ file: 'true', args: [], timeoutMs: 1000 }],
    authorizeControl: async () => true,
    authorizePaths: async () => true,
    authorizeEvidence: async payload => { assert.deepEqual(payload.commits, commits); return allow; },
    review: async ({ target: actualTarget, fingerprint, commits: evidence, worktree, tree: actualTree, preparedEvidence }) => {
      reviews++; assert.deepEqual(actualTarget, target); assert.deepEqual(evidence, commits);
      assert.deepEqual(worktree, changes); assert.equal(actualTree, tree); assert.equal(preparedEvidence.toString(), 'prepared');
      return { status: 'passed', findings: [], reviewedFingerprint: badReceipt ? 'wrong' : fingerprint };
    },
  };
  const deps = {
    inspectCommitPaths: async () => commitPaths,
    prepare: options => prepareCommit({ ...options, guardGit: async () => ({ baseline: true }), inspectSession: async () => snapshot,
      inspectTarget: async () => target,
      reviewChanges: (root, remote, ref, review, extra) => reviewPushSnapshot(root, remote, ref, review, { ...extra,
        inspect: async () => snapshot, inspectTarget: async () => target, prepareTree: async () => tree,
        collectCommitEvidence: async () => commits, collectWorktreeEvidence: async () => changes, collectPreparedEvidence: async () => Buffer.from('prepared'),
      }),
      validate: async (actual, commands) => { validations++; if (badValidation) throw new Error('validation failed'); return { fingerprint: actual.fingerprint, count: commands.length }; },
    }),
    finalize: async ({ prepared, push }) => { finalized++; assert.equal(prepared.tree, tree); assert.equal(push, true); return { simulated: true }; },
  };
  const tools = [], services = new Map();
  registerCommitAndPushProvider({ registerService: (name, version, implementation) => services.set(name, { version, implementation }) }, provider);
  let slash;
  createPlugin(deps).activate({ registerCommand: command => { slash=command; }, registerTool: tool => tools.push(tool), services, executionContexts: {} });
  const input = { paths: ['a'], remote: 'origin', ref: 'refs/heads/feature/topic', message: 'x', noPush: false };
  assert.deepEqual(JSON.parse(await tools[0].execute(input, { sessionKey: 's' })), { simulated: true, validation: { status: 'passed', count: 1 } });
  assert.equal(reviews, 1); assert.equal(validations, 1); assert.equal(finalized, 1);
  allow = false;
  await assert.rejects(tools[0].execute(input, { sessionKey: 's' }), /Commit-and-push workflow failed/);
  assert.equal(reviews, 1); assert.equal(validations, 1); assert.equal(finalized, 1);
  allow = true; badReceipt = true;
  await assert.rejects(tools[0].execute(input, { sessionKey: 's' }), /Commit-and-push workflow failed/);
  assert.equal(reviews, 2); assert.equal(validations, 1); assert.equal(finalized, 1);
  badReceipt = false; commitPaths = ['private/key'];
  await assert.rejects(tools[0].execute(input, { sessionKey: 's' }), /Commit-and-push workflow failed/);
  assert.equal(reviews, 2); assert.equal(finalized, 1);
  commitPaths = ['existing-file']; badValidation = true;
  await assert.rejects(tools[0].execute(input, { sessionKey: 's' }), /Commit-and-push workflow failed/);
  assert.equal(reviews, 3); assert.equal(validations, 2); assert.equal(finalized, 1);
  badValidation = false;
  const phases = [];
  const result = await slash.run(JSON.stringify(input),{sessionKey:'s',operatorAuthorized:true,reportProgress:phase=>phases.push(phase)});
  assert.equal(JSON.parse(result).simulated,true);
  assert.deepEqual(phases,['Validation policy','Review and validation','Commit and push']);
  assert.equal(reviews,4); assert.equal(validations,3); assert.equal(finalized,2);
});

test('registered workflow rejects uncontrolled worktree after read-only inspection', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'commit-push-tool-'));
  const bin = path.join(root, 'bin');
  const log = path.join(root, 'git.log');
  const originalPath = process.env.PATH;
  try {
    await mkdir(bin);
    // All Git commands are intercepted: an unexpected mutating command fails.
    await writeFile(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$FAKE_GIT_LOG"\ncase "$1 $2" in\n  'rev-parse --show-toplevel') printf '%s\\n' "$FAKE_GIT_ROOT";;\n  'rev-parse --verify') printf '%040d\\n' 0;;\n  'symbolic-ref --quiet') printf 'fixture\\n';;\n  'status --porcelain=v1') printf ' M a\\0';;\n  'ls-files --stage'|'diff --cached'|'diff --binary') :;;\n  *) exit 99;;\nesac\n`, { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
    process.env.FAKE_GIT_ROOT = root;
    process.env.FAKE_GIT_LOG = log;
    const calls = [];
    const provider = {
      validationCommands: async () => [{ file: 'true', args: [], timeoutMs: 1000 }],
      authorizeControl: async actual => { calls.push(actual); return false; },
      authorizePaths: async () => { throw new Error('unexpected path authorization'); },
      authorizeEvidence: async () => { throw new Error('unexpected evidence disclosure'); },
      review: async () => { throw new Error('unexpected review'); },
    };
    const tools = [];
    plugin.activate({ registerTool: tool => tools.push(tool),
      services: { get: () => ({ version: 1, implementation: provider }) },
      executionContexts: { get: () => ({ cwd: root, directories: [root] }) },
    });
    await assert.rejects(tools[0].execute({ paths: ['a'], remote: 'origin', ref: 'refs/heads/feature/topic', message: 'x' }, { sessionKey: 's' }),
      /Commit-and-push workflow failed/);
    assert.deepEqual(calls, [root]);
    const commands = (await readFile(log, 'utf8')).trim().split('\n');
    assert.equal(commands.length, 7);
    assert.ok(commands.every(command => /^(rev-parse|symbolic-ref|status|ls-files|diff) /.test(command)));
  } finally {
    process.env.PATH = originalPath;
    delete process.env.FAKE_GIT_ROOT;
    delete process.env.FAKE_GIT_LOG;
    await rm(root, { recursive: true, force: true });
  }
});

test('registered workflow suppresses provider credential diagnostics before Git work', async () => {
  const tools = [];
  const secret = 'fixture-sensitive-token';
  const provider = {
    authorizeControl: async () => true,
    authorizePaths: async () => true,
    authorizeEvidence: async () => true,
    review: async () => { throw new Error('unexpected review'); },
    validationCommands: async () => { throw new Error(secret); },
  };
  plugin.activate({ registerTool: tool => tools.push(tool), services: { get: () => ({ version: 1, implementation: provider }) } });
  await assert.rejects(tools[0].execute({ paths: ['a'], remote: 'origin', ref: 'refs/heads/main', message: 'x' }, { sessionKey: 's' }),
    error => error.message === 'Commit-and-push workflow failed; inspect state before retrying.' && !error.message.includes(secret) && !error.cause);
});
