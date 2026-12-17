import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

// A narrow adapter: the caller supplies the forge and repository explicitly. The
// executable receives an argument vector, never a shell command.
export function commandFor(input) {
  const { provider, operation, repo, number, title, body, head, base, strategy = 'merge', expectedHead, verdict, login } = input;
  if (!['github', 'forgejo'].includes(provider)) throw Error('Unsupported provider');
  if (typeof repo !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(repo)) throw Error('repo must be owner/name');
  if (!['inspect', 'diff', 'create', 'review', 'merge'].includes(operation)) throw Error('Unsupported operation');
  if (['inspect', 'diff', 'review', 'merge'].includes(operation) && (!Number.isSafeInteger(number) || number < 1)) throw Error('A positive PR number is required');
  if (operation === 'create' && (![title, body, head, base].every(s => typeof s === 'string' && s.length > 0 && !s.startsWith('-')))) throw Error('title, body, head and base are required');
  if (!['merge', 'squash', 'rebase'].includes(strategy)) throw Error('Unsupported merge strategy');
  if (operation === 'review' && (!['approve', 'request-changes'].includes(verdict) || typeof body !== 'string' || !body.trim() || body.startsWith('-'))) throw Error('Review requires verdict and nonempty body');
  const n = String(number);
  if (provider === 'github') {
    const r = ['--repo', repo];
    if (operation === 'inspect') return ['gh', ['pr', 'view', n, ...r, '--json', 'number,url,state,isDraft,mergeable,mergeStateStatus,headRefOid,headRefName,baseRefName,baseRefOid,reviewDecision,statusCheckRollup']];
    if (operation === 'diff') return ['gh', ['pr', 'diff', n, ...r]];
    if (operation === 'create') return ['gh', ['pr', 'create', ...r, '--title', title, '--body', body, '--head', head, '--base', base]];
    if (operation === 'review') return ['gh', ['pr', 'review', n, ...r, verdict === 'approve' ? '--approve' : '--request-changes', '--body', body]];
    if (!/^[a-f0-9]{40,64}$/i.test(expectedHead ?? '')) throw Error('GitHub merge requires expectedHead SHA');
    return ['gh', ['pr', 'merge', n, ...r, `--${strategy}`, '--match-head-commit', expectedHead]];
  }
  if (typeof login !== 'string' || !login.trim() || login !== login.trim() || login.startsWith('-')) throw Error('Forgejo requires an explicit tea login');
  const r = ['--repo', repo, '--login', login];
  if (operation === 'inspect') return ['tea', ['api', ...r, `/repos/${repo}/pulls/${n}`]];
  if (operation === 'diff') return ['tea', ['api', ...r, `/repos/${repo}/pulls/${n}.diff`]];
  if (operation === 'create') return ['tea', ['pr', 'create', ...r, '--title', title, '--description', body, '--head', head, '--base', base]];
  // Use the Forgejo API, not tea's PR shortcuts: only the API exposes the
  // reviewed commit and the server-side merge head precondition.
  if (!/^[a-f0-9]{40,64}$/i.test(expectedHead ?? '') || !/^[a-f0-9]{40,64}$/i.test(input.expectedBase ?? '')) throw Error('Forgejo review and merge require expectedHead and expectedBase SHA');
  if (operation === 'review') return ['tea', ['api', ...r, '--method', 'POST', '--data', JSON.stringify({ event: verdict === 'approve' ? 'APPROVED' : 'REQUEST_CHANGES', body, commit_id: expectedHead }), `/repos/${repo}/pulls/${n}/reviews`]];
  return ['tea', ['api', ...r, '--method', 'POST', '--data', JSON.stringify({ Do: strategy, head_commit_id: expectedHead }), `/repos/${repo}/pulls/${n}/merge`]];
}

export async function runOperation(input, { signal, run = runCommand, assignment } = {}) {
  if (assignment && ['create','merge','checked-merge'].includes(input.operation)) throw Error('Review assignment cannot authorize this operation');
  if (assignment && input.provider !== 'forgejo') {
    await assignment.report('wrong_connector'); throw Error('Review connector mismatch');
  }
  if (input.operation === 'review-snapshot') {
    if (input.provider === 'forgejo') {
      const invoke = operation => runOperation({ ...input, operation }, { signal, run, assignment });
      const parse = raw => {
        let pr;
        try { pr = JSON.parse(raw); } catch { throw Error('Cannot parse PR inspection'); }
        if (pr.state !== 'open' || !/^[a-f0-9]{40,64}$/i.test(pr.head?.sha ?? '') || !pr.base?.ref || !/^[a-f0-9]{40,64}$/i.test(pr.base?.sha ?? '')) throw Error('Cannot establish open PR review identity');
        return { head: pr.head.sha, base: pr.base.ref, baseOid: pr.base.sha };
      };
      const before = parse(await invoke('inspect'));
      const content = await invoke('diff');
      const after = parse(await invoke('inspect'));
      if (before.head !== after.head || before.base !== after.base || before.baseOid !== after.baseOid) throw Error('PR head or base changed while fetching diff; retry review');
      return JSON.stringify({ number: input.number, repo: input.repo, ...before, diffSha256: createHash('sha256').update(content).digest('hex'), diff: content });
    }
    if (input.provider !== 'github') throw Error('Unsupported provider');
    const inspect = commandFor({ ...input, operation: 'inspect' });
    const diff = commandFor({ ...input, operation: 'diff' });
    const parse = raw => {
      let value;
      try { value = JSON.parse(raw); } catch { throw Error('Cannot parse PR inspection'); }
      if (value.state !== 'OPEN' || !/^[a-f0-9]{40,64}$/i.test(value.headRefOid ?? '') || !value.baseRefName || !/^[a-f0-9]{40,64}$/i.test(value.baseRefOid ?? '')) throw Error('Cannot establish open PR review identity');
      return value;
    };
    const before = parse(await run(...inspect, { signal }));
    const content = await run(...diff, { signal });
    const after = parse(await run(...inspect, { signal }));
    if (before.headRefOid !== after.headRefOid || before.baseRefName !== after.baseRefName || before.baseRefOid !== after.baseRefOid) throw Error('PR head or base changed while fetching diff; retry review');
    return JSON.stringify({ number: input.number, repo: input.repo, head: before.headRefOid, base: before.baseRefName, baseOid: before.baseRefOid, diffSha256: createHash('sha256').update(content).digest('hex'), diff: content });
  }
  if (input.operation === 'checked-merge') {
    if (input.provider === 'forgejo') {
      // The merge adapter verifies host and current head/base, then supplies the
      // reviewed head as Forgejo's server-side head_commit_id precondition.
      return runOperation({ ...input, operation: 'merge' }, { signal, run });
    }
    if (input.provider !== 'github') throw Error('Unsupported provider');
    // Validate all mutation arguments before invoking the read-only inspection.
    const merge = commandFor({ ...input, operation: 'merge' });
    const inspect = commandFor({ ...input, operation: 'inspect' });
    const raw = await run(...inspect, { signal });
    let pr;
    try { pr = JSON.parse(raw); } catch { throw Error('Cannot parse PR inspection; merge not attempted'); }
    if (pr.state !== 'OPEN' || pr.isDraft !== false || pr.mergeable !== 'MERGEABLE' || pr.headRefOid?.toLowerCase() !== input.expectedHead.toLowerCase() || (input.expectedBase && pr.baseRefOid?.toLowerCase() !== input.expectedBase.toLowerCase())) {
      throw Error('PR is not open, ready, mergeable and at the reviewed head; merge not attempted');
    }
    // GitHub reports required checks/review policy and base status in this field.
    // CLEAN (and HAS_HOOKS) mean no reported blocker; unknown states fail closed.
    if (!['CLEAN', 'HAS_HOOKS'].includes(pr.mergeStateStatus)) throw Error('PR merge state is not ready; merge not attempted');
    if (signal?.aborted) throw Error('Cancelled before merge');
    return run(...merge, { signal });
  }
  const [command, args] = commandFor(input);
  if (input.provider === 'forgejo') {
    const normalize = value => {
      try {
        const u = new URL(value);
        if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw Error();
        return u.href.replace(/\/$/, '');
      } catch { throw Error('Forgejo requires a valid expectedHost URL'); }
    };
    if (typeof input.expectedHost !== 'string') throw Error('Forgejo requires a valid expectedHost URL');
    const expected = normalize(input.expectedHost);
    let logins;
    try { logins = JSON.parse(await run('tea', ['logins', 'list', '--output', 'json'], { signal })); }
    catch { await assignment?.report('unknown'); throw Error('Cannot verify tea login host'); }
    const matches = Array.isArray(logins) ? logins.filter(item => item?.name === input.login) : [];
    if (matches.length !== 1 || typeof matches[0].url !== 'string' || normalize(matches[0].url) !== expected) {
      await assignment?.report('wrong_connector'); throw Error('tea login does not match expectedHost');
    }
    if (assignment && ['review','inspect'].includes(input.operation)) {
      const {requirement:r}=assignment;
      let status='wrong_connector';
      if (r.capability === 'forgejo.review' && r.repository === expected+'/'+input.repo) {
        // Recheck the *same* tea login and repository, even after an earlier successful read.
        const get=async path=>JSON.parse(await run('tea',['api','--repo',input.repo,'--login',input.login,path],{signal}));
        try {
          const user=await get('/user');
          if (typeof user.login!=='string') status='unknown';
          else if (user.login!==r.account) status='wrong_account';
          else {
            const repo=await get('/repos/'+input.repo);
            status=repo.full_name!==input.repo ? 'wrong_connector' : repo.permissions?.push===true ? 'verified' : 'missing_right';
          }
        } catch { status='unknown'; }
      }
      await assignment.report(status);
      if (input.operation==='review' && status!=='verified') throw Error('Review capability not verified: '+status);
    }
    if (['review', 'merge'].includes(input.operation)) {
      const raw = await run('tea', ['api', '--repo', input.repo, '--login', input.login, `/repos/${input.repo}/pulls/${input.number}`], { signal });
      let pr;
      try { pr = JSON.parse(raw); } catch { throw Error('Cannot parse Forgejo PR; mutation not attempted'); }
      if (pr.state !== 'open' || pr.head?.sha?.toLowerCase() !== input.expectedHead.toLowerCase() || pr.base?.sha?.toLowerCase() !== input.expectedBase.toLowerCase()) throw Error('Forgejo PR head or base changed or PR is not open; mutation not attempted');
      if (input.operation === 'merge') {
        if (pr.draft !== false || pr.mergeable !== true) throw Error('Forgejo PR is draft or not mergeable; mutation not attempted');
        let status;
        try { status = JSON.parse(await run('tea', ['api', '--repo', input.repo, '--login', input.login, `/repos/${input.repo}/commits/${input.expectedHead}/status`], { signal })); }
        catch { throw Error('Cannot establish Forgejo CI status; mutation not attempted'); }
        if (status.state !== 'success') throw Error('Forgejo CI is not green; mutation not attempted');
      }
      if (signal?.aborted) throw Error('Cancelled before mutation');
    }
  }
  return run(command, args, { signal });
}

function runCommand(command, args, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, signal, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', overflow = false;
    const collect = (target, chunk) => {
      if (out.length + err.length + chunk.length > 2_000_000) { overflow = true; child.kill(); return; }
      if (target === 'out') out += chunk; else err += chunk;
    };
    child.stdout.on('data', chunk => collect('out', chunk));
    child.stderr.on('data', chunk => collect('err', chunk));
    child.on('error', () => reject(Error('Forge CLI could not complete; reconcile remote state before retrying mutations')));
    child.on('close', code => {
      if (overflow || code !== 0) return reject(Error('Forge CLI failed or output exceeded limit; reconcile remote state before retrying mutations'));
      resolve(out || 'Command completed; inspect remote state to confirm.');
    });
  });
}
