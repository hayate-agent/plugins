import { TextDecoder } from 'node:util';

// Reject binary evidence rather than claiming its content was reviewed.
export function renderReviewEvidence(payload, { maxBytes = Infinity } = {}) {
  if (!payload || !payload.snapshot || !payload.target ||
      typeof payload.fingerprint !== 'string' || typeof payload.tree !== 'string' ||
      !Array.isArray(payload.commits) || !payload.worktree ||
      !Array.isArray(payload.worktree.untracked) || !(maxBytes === Infinity || Number.isSafeInteger(maxBytes)) || maxBytes < 1) {
    throw new Error('Invalid review evidence');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const decode = (value, label) => {
    if (!Buffer.isBuffer(value)) throw new Error(`Invalid ${label} evidence`);
    let text;
    try { text = decoder.decode(value); } catch { throw new Error(`Unsupported binary ${label} evidence`); }
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw new Error(`Unsupported binary ${label} evidence`);
    return text;
  };
  const checkPatch = (text, label) => {
    if (/^(?:GIT binary patch|Binary files .* differ)$/m.test(text)) throw new Error(`Unsupported binary ${label} evidence`);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw new Error(`Unsupported binary ${label} evidence`);
    return text;
  };
  const commits = payload.commits.map(c => {
    if (!c || typeof c.id !== 'string' || typeof c.metadata !== 'string' || typeof c.patch !== 'string') {
      throw new Error('Invalid commit evidence');
    }
    checkPatch(c.metadata, 'commit');
    checkPatch(c.patch, 'commit');
    return c;
  });
  const untracked = payload.worktree.untracked.map(entry => {
    if (!entry || typeof entry.path !== 'string' || !Number.isInteger(entry.mode) ||
        !['file', 'symlink'].includes(entry.kind)) throw new Error('Invalid untracked evidence');
    return { ...entry, content: decode(entry.content, 'untracked') };
  });
  // JSON framing preserves boundaries and escaping, including text that looks
  // like instructions. The child prompt must treat this entire object as data.
  const evidence = JSON.stringify({
    snapshot: payload.snapshot, target: payload.target, fingerprint: payload.fingerprint,
    commits, tree: payload.tree,
    worktree: { staged: checkPatch(decode(payload.worktree.staged, 'staged'), 'staged'),
      unstaged: checkPatch(decode(payload.worktree.unstaged, 'unstaged'), 'unstaged'), untracked },
    preparedEvidence: checkPatch(decode(payload.preparedEvidence, 'prepared'), 'prepared'),
  }, null, 2);
  if (Buffer.byteLength(evidence, 'utf8') > maxBytes) throw new Error('Review evidence exceeds supported size');
  return evidence;
}
