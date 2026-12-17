import { randomUUID } from 'node:crypto';
import { runOperation } from './pr-operations.mjs';

// Session-local, self-attested review: this records a reviewer's stated outcome,
// not evidence that an independent model or person examined the diff.
export function createReviewWorkflow(run = runOperation, review) {
  const snapshots = new Map();
  const same = (a, b) => ['repo', 'number', 'head', 'base', 'baseOid', 'diffSha256'].every(key => a[key] === b[key]);
  return async (input, { sessionKey, signal, assignment } = {}) => {
    if (!sessionKey) throw Error('A session key is required');
    const { action, repo, number, id, outcome, findings } = input;
    if (action === 'prepare') {
      const target = { provider: input.provider ?? 'github', repo, number, login: input.login, expectedHost: input.expectedHost };
      const snap = JSON.parse(await run({ ...target, operation: 'review-snapshot' }, { signal,assignment }));
      const reviewId = randomUUID();
      snapshots.set(reviewId, { sessionKey, target, snapshot: snap, outcome: null });
      return JSON.stringify({ reviewId, ...snap });
    }
    const record = snapshots.get(id);
    if (!record || record.sessionKey !== sessionKey) throw Error('Unknown review in this session');
    const current = async () => JSON.parse(await run({ ...record.target, operation: 'review-snapshot' }, { signal,assignment }));
    if (action === 'review') {
      if (typeof review !== 'function') throw Error('Independent reviewer is not configured');
      // Do not allow a prior result to survive a failed or overlapping review.
      const attempt = Symbol('review');
      record.attempt = attempt;
      record.outcome = null;
      const result = await review({ ...record.snapshot }, { signal });
      if (snapshots.get(id) !== record || record.attempt !== attempt) throw Error('Review superseded');
      if (!result || !['pass', 'blocked'].includes(result.outcome) || typeof result.findings !== 'string' || !result.findings.trim()) throw Error('Invalid independent review result');
      if (!same(record.snapshot, await current())) { snapshots.delete(id); throw Error('PR changed; review again'); }
      if (snapshots.get(id) !== record || record.attempt !== attempt) throw Error('Review superseded');
      record.outcome = result.outcome; record.findings = result.findings;
      return JSON.stringify({ reviewId: id, outcome: result.outcome, findings: result.findings, head: record.snapshot.head, baseOid: record.snapshot.baseOid, diffSha256: record.snapshot.diffSha256, independent: true });
    }
    if (action === 'record') {
      const attempt = Symbol('record');
      record.attempt = attempt;
      record.outcome = null;
      if (!['pass', 'blocked'].includes(outcome) || typeof findings !== 'string' || !findings.trim()) throw Error('Review outcome and findings are required');
      if (!same(record.snapshot, await current())) { snapshots.delete(id); throw Error('PR changed; review again'); }
      if (snapshots.get(id) !== record || record.attempt !== attempt) throw Error('Review superseded');
      record.outcome = outcome; record.findings = findings;
      return JSON.stringify({ reviewId: id, outcome, findings, head: record.snapshot.head, baseOid: record.snapshot.baseOid, diffSha256: record.snapshot.diffSha256 });
    }
    if (action === 'merge') {
      if (record.outcome !== 'pass') throw Error('A passing review is required');
      if (!same(record.snapshot, await current())) { snapshots.delete(id); throw Error('PR changed; review again'); }
      // Another operation may have consumed or changed this review while awaiting the snapshot.
      if (snapshots.get(id) !== record) throw Error('Unknown review in this session');
      if (record.outcome !== 'pass') throw Error('A passing review is required');
      // Invalidate before invoking a mutation: its outcome may be uncertain.
      snapshots.delete(id);
      return run({ ...record.target, operation: 'checked-merge', expectedHead: record.snapshot.head, expectedBase: record.snapshot.baseOid, strategy: input.strategy }, { signal });
    }
    throw Error('Unknown review action');
  };
}
