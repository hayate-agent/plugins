import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderReviewEvidence } from './pi-review-evidence.mjs';

const payload = () => ({ snapshot: { root: '/repo', entries: [{ paths: ['new'] }] },
  target: { commits: ['abc'], remote: 'origin' }, fingerprint: 'fp', tree: 'tree',
  commits: [{ id: 'abc', metadata: 'metadata', patch: 'commit diff' }],
  worktree: { staged: Buffer.from('stage'), unstaged: Buffer.from('unstage'),
    untracked: [{ path: 'new', mode: 33188, kind: 'file', content: Buffer.from('new text') }] },
  preparedEvidence: Buffer.from('prepared') });

test('serializes every evidence field without truncation', () => {
  const p = payload();
  const rendered = JSON.parse(renderReviewEvidence(p));
  assert.deepEqual(rendered, { ...p, worktree: { staged: 'stage', unstaged: 'unstage',
    untracked: [{ ...p.worktree.untracked[0], content: 'new text' }] }, preparedEvidence: 'prepared' });
});

test('rejects invalid UTF-8, binary patches and excessive input', () => {
  for (const change of [
    p => { p.preparedEvidence = Buffer.from([255]); },
    p => { p.worktree.staged = Buffer.from('GIT binary patch\nliteral 4'); },
    p => { p.commits[0].patch = 'Binary files a/a and b/a differ'; },
    p => { p.worktree.untracked[0].content = Buffer.from([0]); },
  ]) {
    const p = payload(); change(p);
    assert.throws(() => renderReviewEvidence(p), /Unsupported binary/);
  }
  assert.throws(() => renderReviewEvidence(payload(), { maxBytes: 10 }), /exceeds/);
});
