// Optional controller-side plugin. The operator owns all bindings, not the model.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { centralAdapter, discoverCentral } from './central.mjs';
import { ops } from './contract.mjs';

export function summarizePull(pr, status, reviews, comments) {
  const sha = pr.head?.sha;
  if (!/^[a-f0-9]{40}$/.test(sha) || status.sha !== sha) throw Error('Head changed');
  const latest = new Map();
  for (const r of [...reviews].sort((a, b) => a.id - b.id)) {
    if (!r.user?.id || r.user.id === pr.user?.id || r.commit_id !== sha) continue;
    if (r.stale || r.dismissed || r.state === 'DISMISSED') latest.delete(r.user.id);
    else if (['APPROVED', 'REQUEST_CHANGES', 'CHANGES_REQUESTED'].includes(r.state))
      latest.set(r.user.id, r.state);
  }
  const decisions = [...latest.values()];
  return {
    sha,
    state: pr.merged ? 'merged' : pr.state === 'closed' ? 'closed' : 'open',
    ci:
      status.statuses?.length && ['success', 'pending', 'error', 'failure', 'warning'].includes(status.state)
        ? status.state
        : 'unknown',
    review: decisions.some((x) => x !== 'APPROVED') ? 'changes' : decisions.length ? 'approved' : 'missing',
    comments: comments.length,
  };
}
async function pages(read, path, limit = 50) {
  const out = [],
    seen = new Set();
  for (let page = 1; page <= 100; page++) {
    const rows = await read(`${path}${path.includes('?') ? '&' : '?'}page=${page}&limit=${limit}`);
    if (!Array.isArray(rows)) throw Error('Invalid response');
    if (rows.length && seen.has(rows[0].id)) throw Error('Repeated page');
    if (rows.length) seen.add(rows[0].id);
    out.push(...rows);
    if (rows.length < limit) return out;
  }
  throw Error('Incomplete collection');
}
export async function collectPull(read, number) {
  if (!Number.isSafeInteger(number) || number < 1) throw Error('Invalid pull number');
  const path = `pulls/${number}`,
    pr = await read(path);
  if (!/^[a-f0-9]{40}$/.test(pr.head?.sha)) throw Error('Invalid head');
  const [status, reviews, comments] = await Promise.all([
    read(`commits/${pr.head.sha}/status`),
    pages(read, `${path}/reviews`),
    pages(read, `issues/${number}/comments`),
  ]);
  const next = await read(path);
  if (next.head?.sha !== pr.head.sha || next.state !== pr.state || next.merged !== pr.merged)
    throw Error('Pull changed during collection');
  return summarizePull(pr, status, reviews, comments);
}
export async function syncRepository(route, request, publish, stopped = () => false, mergeIfCurrent) {
  const { origin, repo, pulls = [] } = route;
  if (route.importIssues === true) {
    const issues = await pages(request, 'issues?type=issues&state=open', 30);
    for (let i = 0; i < issues.length && !stopped(); i += 30) {
      const items = issues
        .slice(i, i + 30)
        .filter((x) => !x.pull_request && x.state === 'open' && Number.isSafeInteger(x.number))
        .map((x) => ({
          url: `${origin}/${repo}/issues/${x.number}`,
          title: String(x.title).slice(0, 180),
          description: String(x.body ?? '').slice(0, 1200),
        }));
      if (items.length) await publish('board.ingest', { items });
    }
  }
  for (const { number, task, mergeSha } of pulls) {
    if (stopped()) return;
    const evidence = await collectPull(request, number);
    if (stopped()) return;
    const { result } = await publish('board.evidence', {
      id: task,
      ...evidence,
      url: `${origin}/${repo}/pulls/${number}`,
    });
    if (
      !mergeIfCurrent || !route.mergeBase ||
      !result?.accepted ||
      mergeSha !== evidence.sha ||
      evidence.ci !== 'success' ||
      evidence.review !== 'approved' ||
      evidence.state !== 'open'
    )
      continue;
    const pr = await request(`pulls/${number}`);
    if (
      stopped() ||
      pr.base?.ref !== route.mergeBase ||
      pr.head?.sha !== mergeSha ||
      pr.mergeable !== true ||
      pr.draft ||
      pr.state !== 'open'
    )
      continue;
    if (!/^[\w-][\w.-]*$/.test(route.mergeBase)) continue;
    const rule = await request(`branch_protections/${encodeURIComponent(route.mergeBase)}`);
    if ((rule.rule_name ?? rule.branch_name) !== route.mergeBase || rule.apply_to_admins !== true ||
        !(rule.required_approvals >= 1) || !rule.block_on_rejected_reviews ||
        !(rule.dismiss_stale_approvals || rule.ignore_stale_approvals) || !rule.enable_status_check ||
        !rule.status_check_contexts?.length) continue;
    const fresh = await collectPull(request, number);
    if (stopped() || fresh.sha !== mergeSha || fresh.state !== 'open' || fresh.ci !== 'success' || fresh.review !== 'approved') continue;
    // Forgejo's REST merge only checks head_commit_id. Require an atomic server-side
    // guard, never fall back to an unguarded merge after a client-side base check.
    const current = await request(`pulls/${number}`);
    if (stopped() || current.base?.ref !== route.mergeBase || current.head?.sha !== mergeSha || !current.mergeable || current.draft || current.state !== 'open') continue;
    await mergeIfCurrent({origin,repo,number,expectedBase:route.mergeBase,expectedHead:mergeSha,requireProtectedChecks:true});
  }
}
export default {
  apiVersion: 1,
  updateAdmission: 'foreground-owned',
  async activate(api) {
    if (!api.mcpTools || !api.foregroundWork || api.services.get('credentials')?.version !== 1)
      throw Error('Requires central Work Items, foreground work and credentials');
    let running,
      stopped = false;
    async function sync() {
      const routes = JSON.parse(await readFile(join(api.home, 'forgejo-projects.json'), 'utf8'));
      if (!Array.isArray(routes) || routes.length > 100) throw Error('Invalid routes');
      const available = await discoverCentral(api.mcpTools, Object.keys(ops));
      for (const route of routes) {
        if (stopped) return;
        try {
          const { origin, repo, project, connection, credential, pulls = [] } = route;
          const target = available.find((x) => x.id === connection);
          if (
            !target ||
            !project ||
            new URL(origin).origin !== origin ||
            !origin.startsWith('https://') ||
            !/^\w[\w.-]*\/\w[\w.-]*$/.test(repo) ||
            !credential ||
            !Array.isArray(pulls) ||
            pulls.length > 100
          )
            throw Error('Invalid binding');
          const adapter = centralAdapter(api.mcpTools, target);
          const publish = (action, args) => adapter.invoke_provider_action({ project, action, arguments: args });
          const request = (path, body) =>
            api.services.get('credentials').implementation.withSecret('operator', credential, async (token) => {
              if (stopped) throw Error('Stopped');
              const response = await fetch(`${origin}/api/v1/repos/${repo}/${path}`, {
                method: body ? 'POST' : 'GET',
                body: body ? JSON.stringify(body) : undefined,
                redirect: 'error',
                signal: AbortSignal.timeout(12000),
                headers: {
                  Authorization: `token ${token}`,
                  'User-Agent': 'Hayate-Agent/1.0',
                  'Content-Type': 'application/json',
                },
              });
              if (!response.ok) throw Error('Forgejo request failed');
              return body ? true : response.json();
            });
          const guard = api.services.get('forgejo-atomic-merge');
          const merge = guard?.version === 1 ? input => guard.implementation.mergeIfCurrent(input) : undefined;
          await syncRepository(route, request, publish, () => stopped, merge);
        } catch {
          console.warn('Forgejo project sync failed; check binding, permissions and remote state');
        }
      }
    }
    const run = () =>
      (running ??= Promise.resolve()
        .then(() => api.foregroundWork(sync))
        .catch(() => console.warn('Forgejo sync unavailable'))
        .finally(() => {
          running = undefined;
        }));
    const timer = setInterval(run, 180000);
    timer.unref();
    api.onStop(async () => {
      stopped = true;
      clearInterval(timer);
      await running;
    });
    void run();
  },
};
