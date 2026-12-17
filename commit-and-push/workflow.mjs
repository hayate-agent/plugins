import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { prepareCommit } from './prepare.mjs';
import { finalizeCommit } from './finalize.mjs';
import { inspectChanges } from './inspect.mjs';
import { inspectPushTarget } from './target.mjs';
import { verifyStagedTree } from './verify-staged.mjs';
import { verifyCreatedCommit } from './verify-commit.mjs';
import { protectedPathPolicy } from './protected-paths.mjs';
import { inspectCommitPaths } from './commit-paths.mjs';
import { createReviewerAdapter } from './reviewer-adapter.mjs';
import { createDefaultProvider } from './default-provider.mjs';

const exec = promisify(execFile);
async function git(root, args, signal) {
  const { stdout } = await exec('git', args, { cwd: root, signal, encoding: 'utf8', maxBuffer: 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return stdout;
}

// Providers are trusted host-loaded services, never tool-supplied receipts.
// This integration intentionally does not implement a worktree ownership policy.
export async function runWorkflow(api, input, { sessionKey, signal, reportProgress }, deps = {}) {
  if (!input || !Array.isArray(input.paths) || !input.paths.length ||
      typeof input.remote !== 'string' || typeof input.ref !== 'string' ||
      typeof input.message !== 'string' || !input.message.trim() || input.message.includes('\0') ||
      (input.noPush !== undefined && typeof input.noPush !== 'boolean')) throw new Error('Invalid workflow input');
  const registration = api.services?.get('commit-and-push-provider');
  const provider = registration === undefined ? createDefaultProvider(api, deps.defaultProviderOptions) :
    registration?.version === 1 && registration.implementation;
  if (!provider || typeof provider.authorizeControl !== 'function' || typeof provider.authorizePaths !== 'function' ||
      typeof provider.authorizeEvidence !== 'function' || typeof provider.review !== 'function' ||
      typeof provider.validationCommands !== 'function') {
    const error = new Error('Compatible commit-and-push provider unavailable');
    error.code = 'COMMIT_AND_PUSH_PROVIDER_UNAVAILABLE';
    throw error;
  }
  // Additional literal protected paths are provider configuration, not tool input.
  const permittedPaths = protectedPathPolicy(provider.protectedPaths ?? []);
  const review = createReviewerAdapter((payload, abort) => provider.review(
    payload.snapshot, payload.target, abort, payload.fingerprint,
    payload.commits, payload.worktree, payload.tree, payload.preparedEvidence));
  reportProgress?.('Validation policy');
  const commands = await provider.validationCommands({ sessionKey, signal });
  const prepare = deps.prepare ?? prepareCommit;
  const finalize = deps.finalize ?? finalizeCommit;
  reportProgress?.('Review and validation');
  const prepared = await prepare({ executionContexts: api.executionContexts, sessionKey, paths: input.paths,
    remote: input.remote, ref: input.ref, noPush: input.noPush === true, signal, validationCommands: commands,
    authorizeControl: (root, key, abort) => provider.authorizeControl(root, key, abort),
    authorizePaths: (snapshot, paths, abort) => permittedPaths(paths) && provider.authorizePaths(snapshot, paths, abort, sessionKey, 'selected'),
    authorizeEvidence: async (payload, abort) => {
      const paths = await (deps.inspectCommitPaths ?? inspectCommitPaths)(payload.snapshot, payload.target, { signal: abort });
      return permittedPaths(paths) && await provider.authorizePaths(payload.snapshot, paths, abort, sessionKey, 'commits') === true &&
        provider.authorizeEvidence(payload, abort, sessionKey);
    },
    review });
  reportProgress?.(input.noPush ? 'Commit' : 'Commit and push');
  const result = await finalize({ prepared, message: input.message, push: input.noPush !== true, signal,
    inspect: inspectChanges, inspectTarget: inspectPushTarget,
    authorizeControl: root => provider.authorizeControl(root, sessionKey, signal),
    verifyStaged: (value, abort) => verifyStagedTree(value, value.tree, { signal: abort }),
    verifyCommit: (value, abort) => verifyCreatedCommit(value, value.tree, { signal: abort }), git });
  return { ...result, validation: { count: prepared.validation.count, status: prepared.validation.count === 0 ? 'not-run' : 'passed' } };
}
