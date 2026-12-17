import path from 'node:path';
import { commandFor } from './pr-operations.mjs';

export function validateInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Expected workflow object');
  const { worktree, repository, cleanup, paths, message, remote, branch, number, strategy, base } = input;
  if (!path.isAbsolute(worktree || '')) throw Error('Absolute worktree path required');
  if (cleanup !== undefined && typeof cleanup !== 'boolean') throw Error('cleanup must be boolean');
  if (cleanup && (!path.isAbsolute(repository || '') || path.resolve(repository) === path.resolve(worktree))) throw Error('Cleanup requires a separate absolute repository path');
  if (!Array.isArray(paths) || paths.some(p => typeof p !== 'string' || !p || path.isAbsolute(p) || p.split('/').includes('..') || p.startsWith(':'))) throw Error('Explicit relative paths required');
  if (paths.length && (typeof message !== 'string' || !message.trim())) throw Error('Commit message required');
  if (typeof remote !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote)) throw Error('Explicit remote name required');
  if (typeof branch !== 'string' || !branch || branch.startsWith('-')) throw Error('Explicit branch required');
  if (typeof base !== 'string' || !base.trim() || base.startsWith('-')) throw Error('Base branch required');
  if (number !== undefined && (!Number.isSafeInteger(number) || number < 1)) throw Error('Invalid PR number');
  if (strategy !== undefined && !['merge', 'squash', 'rebase'].includes(strategy)) throw Error('Invalid strategy');
  commandFor({ ...input, operation: number === undefined ? 'create' : 'inspect', head: branch });
  if (input.provider === 'forgejo') {
    try { const u = new URL(input.expectedHost); if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw Error(); }
    catch { throw Error('Forgejo requires a valid expectedHost URL'); }
  }
}

// Orchestration only: adapters own Git/forge operations. A failed stage is never
// retried here; callers must reconcile external state before starting again.
export function createPrAndMerge({ commitPush, findOrCreate, reviewWorkflow, verifyMerged, cleanup }) {
  for (const [name, fn] of Object.entries({ commitPush, findOrCreate, reviewWorkflow, verifyMerged, cleanup })) {
    if (typeof fn !== 'function') throw Error(`Missing ${name} adapter`);
  }
  return async function prAndMerge(input, context = {}) {
    if (!context.sessionKey) throw Error('A session key is required');
    validateInput(input);
    const completed = [];
    let stage = 'commit-push';
    try {
      context.reportProgress?.(stage);
      const push = await commitPush(input, context);
      if (!push || !push.head || !push.branch) throw Error('Commit/push did not return head and branch');
      completed.push({ stage, result: push });
      stage = 'pull-request';
      context.reportProgress?.(stage);
      const pr = await findOrCreate({ ...input, push }, context);
      if (!pr || !Number.isInteger(pr.number) || pr.number < 1) throw Error('Pull request number missing');
      completed.push({ stage, result: pr });
      const target = { provider: input.provider, repo: input.repo, login: input.login, expectedHost: input.expectedHost, number: pr.number };
      stage = 'prepare';
      context.reportProgress?.(stage);
      const snapshot = JSON.parse(await reviewWorkflow({ ...target, action: 'prepare' }, context));
      if (!snapshot.reviewId || snapshot.head !== push.head || snapshot.base !== input.base || snapshot.repo !== input.repo || snapshot.number !== pr.number) throw Error('PR identity does not match pushed commit, repository, number and base');
      completed.push({ stage, result: snapshot });
      stage = 'review';
      context.reportProgress?.(stage);
      const review = JSON.parse(await reviewWorkflow({ action: 'review', id: snapshot.reviewId }, context));
      completed.push({ stage, result: review });
      if (review.outcome !== 'pass' || review.independent !== true) throw Error('Independent review did not pass');
      stage = 'merge';
      context.reportProgress?.(stage);
      const merge = await reviewWorkflow({ action: 'merge', id: snapshot.reviewId, strategy: input.strategy }, context);
      completed.push({ stage, result: merge });
      stage = 'verify-merged';
      context.reportProgress?.(stage);
      const verified = await verifyMerged({ ...target, head: snapshot.head }, context);
      if (!verified || verified.merged !== true || verified.head !== snapshot.head) throw Error('Merged PR and reviewed head not confirmed');
      completed.push({ stage, result: verified });
      if (input.cleanup) {
        stage = 'cleanup';
        context.reportProgress?.(stage);
        const result = await cleanup(input, context);
        completed.push({ stage, result });
      }
      return { status: 'complete', completed };
    } catch (error) {
      context.reportProgress?.(stage, ['commit-push','pull-request','merge','cleanup'].includes(stage) ? 'unknown' : 'blocked');
      return { status: 'stopped', stage, completed, error: String(error?.message ?? error), reconciliationRequired: ['commit-push', 'pull-request', 'merge', 'cleanup'].includes(stage) };
    }
  };
}
