import { selectOwnedChanges } from './selection.mjs';
import { assertLocalGitConfigSafe } from './git-config-guard.mjs';
import { randomBytes } from 'node:crypto';
import { isProtectedBranch, assertFeatureTarget } from './branch-policy.mjs';
function featureName(message) {
  const slug = message.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '') || 'changes';
  return `feat/${slug}-${randomBytes(8).toString('hex')}`;
}

// Finalization primitive; callers must supply a trusted control check, a fresh
// inspection and a previously reviewed snapshot. This is not yet a registered tool.
// A failed Git command may have taken effect; never retry it automatically.
export async function finalizeCommit({ prepared, message, push = true, signal, inspect, inspectTarget, authorizeControl, verifyStaged, verifyCommit, git, guardGit = assertLocalGitConfigSafe }) {
  if (!prepared?.snapshot || !Array.isArray(prepared.paths) || !prepared.paths.length ||
      typeof message !== 'string' || !message.trim() || message.includes('\0')) throw new Error('Invalid finalization input');
  if (typeof inspect !== 'function' || typeof authorizeControl !== 'function' || typeof verifyStaged !== 'function' || typeof git !== 'function') throw new Error('Missing finalization dependency');
  if (!prepared.gitConfig) throw new Error('Prepared Git control snapshot is required');
  const expected = prepared.snapshot;
  const verifyGitConfig = () => guardGit(expected.root, prepared.gitConfig, signal);
  const target = prepared.target;
  if (typeof verifyCommit !== 'function') throw new Error('Committed content verifier is required');
  if (push && (!target || target.mode === 'commit-only' || typeof target.fingerprint !== 'string' || !target.fingerprint ||
      typeof target.remote !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(target.remote) ||
      typeof target.ref !== 'string' || !target.ref.startsWith('refs/heads/') ||
      /[\0\r\n]/.test(target.ref) || !(target.base === null || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(target.base ?? '')) ||
      typeof inspectTarget !== 'function')) {
    throw new Error('Reviewed push target and target verifier are required');
  }
  const verifyTarget = async () => {
    const currentTarget = await inspectTarget(expected, target.remote, target.ref, { signal });
    if (!currentTarget || currentTarget.fingerprint !== target.fingerprint) throw new Error('Push target changed since review');
  };
  const protectedBranch = isProtectedBranch(expected.branch);
  // The target is already part of the reviewed evidence. Do not silently
  // redirect a reviewed push: use its feature ref as the new local branch.
  assertFeatureTarget(expected, target?.ref, !push);
  const newBranch = protectedBranch ? (push ? target.ref.slice('refs/heads/'.length) : featureName(message)) : null;
  if (newBranch && (typeof expected.contentFingerprint !== 'string' || !expected.contentFingerprint)) throw new Error('Reviewed content fingerprint is required for branch creation');
  // Revalidate at the effect boundary instead of trusting a caller-supplied
  // prepared object, which otherwise could stage paths outside the snapshot.
  const paths = selectOwnedChanges(expected.entries, prepared.paths);
  if (await authorizeControl(expected.root) !== true) throw new Error('Worktree is not controlled');
  const current = await inspect(expected.root, { signal });
  if (current.root !== expected.root || current.branch !== expected.branch || current.head !== expected.head || current.fingerprint !== expected.fingerprint) {
    throw new Error('Worktree changed since review');
  }
  await verifyGitConfig();
  if (push) await verifyTarget();
  await verifyGitConfig();
  const run = async (phase, args) => {
    try { return await git(expected.root, args, signal); }
    catch {
      // Git diagnostics and command arguments may contain credentials. Retain
      // phase/effect metadata, not the underlying error or its stderr.
      const error = new Error(`${phase} failed or was interrupted; effect may have occurred, inspect Git state before retrying`);
      error.phase = phase;
      error.effect = 'unknown';
      throw error;
    }
  };
  if (newBranch) {
    await run('branch-switch', ['switch', '-c', newBranch]);
    let switched;
    try {
      switched = await inspect(expected.root, { signal });
      if (switched.root !== expected.root || switched.branch !== newBranch || switched.head !== expected.head ||
          switched.contentFingerprint !== expected.contentFingerprint) throw new Error('changed');
      await verifyGitConfig();
      if (push) await verifyTarget();
    } catch {
      const error = new Error('Branch created, but verification failed; inspect Git state before retrying');
      error.phase = 'verify-branch-switch';
      error.effect = 'unknown';
      throw error;
    }
  }
  // Literal pathspecs prevent filenames from being interpreted as Git globs.
  await run('stage', ['--literal-pathspecs', 'add', '-A', '--', ...paths]);
  // The verifier must compare the complete index and current HEAD with the
  // reviewed contents. This alone does not exclude subsequent concurrent edits.
  let stagedMatches;
  try { stagedMatches = await verifyStaged(prepared, signal); }
  catch {
    const error = new Error('Staging completed, but verification failed; inspect the index before retrying');
    error.phase = 'verify-staged';
    error.effect = 'unknown';
    throw error;
  }
  if (stagedMatches !== true) {
    const error = new Error('Staging completed, but staged content does not match the reviewed changes; inspect the index before retrying');
    error.phase = 'verify-staged';
    error.effect = 'unknown';
    throw error;
  }
  try { await verifyGitConfig(); }
  catch {
    const error = new Error('Staging completed, but Git control verification failed; inspect the index before retrying');
    error.phase = 'verify-git-config';
    error.effect = 'unknown';
    throw error;
  }
  await run('commit', ['commit', '-m', message]);
  // Verify the tree and parent even in commit-only mode. A failed verification
  // means a commit exists, so callers must reconcile it rather than retry.
  let commit;
  try {
    commit = await verifyCommit(prepared, signal);
    if (typeof commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new Error('Invalid verified commit');
    if (push) {
      await verifyGitConfig();
      await verifyTarget();
      await verifyGitConfig();
    }
  } catch {
    // Verification can invoke credentialed Git too. Do not retain diagnostic
    // causes that may contain remote URLs, credentials or command arguments.
    throw new Error('Commit created, but commit or push target verification failed; push was not attempted');
  }
  // Never force-push. Git rejects non-fast-forward updates, but a normal push
  // cannot enforce equality with the reviewed remote base if it moves to an
  // ancestor after the last inspection; callers must account for that race.
  // Override push configuration that could send unreviewed tags, mirror refs,
  // or recursively push submodules instead of only the reviewed commit/ref.
  if (push) await run('push', ['push', '--no-force', '--no-mirror', '--no-follow-tags', '--recurse-submodules=no', target.remote, `${commit}:${target.ref}`]);
  return { committed: true, pushed: push, branch: newBranch ?? expected.branch };
}
