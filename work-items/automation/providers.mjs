import { createHmac, timingSafeEqual } from 'node:crypto';
import { collectPull } from '../forgejo.mjs';
import { mergeIfCurrent } from '../atomic-merge.mjs';

export function signedBody(bytes, signature, key) {
  if (!key || key.length < 24 || typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature))
    throw Error('Invalid signature');
  if (!timingSafeEqual(createHmac('sha256', key).update(bytes).digest(), Buffer.from(signature, 'hex')))
    throw Error('Invalid signature');
  return JSON.parse(bytes.toString('utf8'));
}

// A webhook is a hint, never a trusted approval or a destination for requests.
export function forgejo({ secret, request }) {
  return {
    rules: {
      import: 'Issues in den Backlog übernehmen',
      evidence: 'PR-Status und Reviews anzeigen',
      merge: 'Freigegebene Änderungen zusammenführen',
    },
    async verify(b, headers, bytes) {
      const payload = signedBody(
        bytes,
        headers['x-forgejo-signature'] ?? headers['x-gitea-signature'],
        await secret(b.webhook),
      );
      if (payload.repository?.full_name !== b.repo) throw Error('Wrong repository');
      return payload.pull_request ? 'change' : payload.issue ? 'issue' : 'repository';
    },
    async handle({ binding: b, allowed, invoke, state, audit }) {
      if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(b.origin) || !/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(b.repo))
        throw Error('Invalid repository');
      const root = `${b.origin}/${b.repo}`,
        prefix = `repos/${b.repo}/`;
      const read = (path) => request(b, b.reader, prefix + path);
      async function list(path) {
        const rows = [];
        for (let page = 1; page <= 100; page++) {
          const part = await read(`${path}${path.includes('?') ? '&' : '?'}page=${page}&limit=50`);
          if (!Array.isArray(part)) throw Error('Invalid response');
          if (!part.length) return rows;
          rows.push(...part);
        }
        throw Error('Incomplete collection');
      }
      if (allowed('import')) {
        const issues = (await list('issues?state=open&type=issues')).filter(
          (i) => !i.pull_request && Number.isSafeInteger(i.number) && i.number > 0,
        );
        for (let i = 0; i < issues.length && allowed('import'); i += 30) {
          const items = issues.slice(i, i + 30).map((x) => ({
            url: `${root}/issues/${x.number}`,
            title: String(x.title).slice(0, 180),
            description: String(x.body ?? '').slice(0, 8000),
          }));
          await invoke('ingest', { items });
        }
      }
      if (!allowed('evidence') && !allowed('merge')) return;
      const pulls = await list('pulls?state=open');
      const candidates = new Map();
      for (const card of state.cards) {
        const bound = card.evidence?.url;
        if (bound && !bound.startsWith(root + '/pulls/')) continue;
        if (bound) {
          const n = Number(bound.slice(root.length + 7));
          if (card.evidence.state === 'open' && Number.isSafeInteger(n) && n > 0) candidates.set(card.id, n);
          continue;
        }
        if (!card.managed || !card.source?.startsWith(root + '/issues/')) continue;
        const issue = card.source.slice(root.length + 8);
        if (!/^\d+$/.test(issue)) continue;
        const matches = pulls.filter(
          (p) => p.title?.split(/[:\s]/)[0] === card.key && new RegExp(`#${issue}\\b`).test(p.body ?? ''),
        );
        if (matches.length === 1) candidates.set(card.id, matches[0].number);
        else if (matches.length > 1) audit('ambiguous');
      }
      for (const [id, n] of candidates) {
        if (!allowed('evidence') && !allowed('merge')) return;
        const snap = await collectPull(read, n);
        const url = `${root}/pulls/${n}`;
        const before = state.cards.find((t) => t.id === id);
        if (
          !before.source?.startsWith(root + '/issues/') ||
          !/^\d+$/.test(before.source.slice(root.length + 8))
        )
          continue;
        const update = () => invoke('evidence', { id, url, ...snap });
        await update();
        if (!allowed('merge') || snap.state !== 'open' || snap.ci !== 'success' || snap.review !== 'approved')
          continue;
        const pr = await read(`pulls/${n}`);
        if (
          pr.head?.repo?.full_name !== b.repo ||
          pr.base?.ref !== b.base ||
          pr.head.sha !== snap.sha ||
          pr.draft ||
          !pr.mergeable ||
          pr.title?.split(/[:\s]/)[0] !== before.key ||
          !new RegExp(`#${before.source.slice(root.length + 8)}\\b`).test(pr.body ?? '')
        )
          continue;
        const reviews = await list(`pulls/${n}/reviews`);
        const checks = await read(`commits/${snap.sha}/status`);
        if (checks.sha !== snap.sha || checks.state !== 'success') continue;
        if (
          !reviews.some(
            (r) =>
              r.state === 'APPROVED' &&
              r.official === true &&
              !r.dismissed &&
              !r.stale &&
              r.commit_id === snap.sha &&
              r.user?.id !== pr.user?.id &&
              b.reviewers?.includes(r.user?.login),
          )
        )
          continue;
        const fresh = await collectPull(read, n);
        if (
          fresh.sha !== snap.sha ||
          fresh.review !== 'approved' ||
          fresh.ci !== 'success' ||
          fresh.state !== 'open'
        )
          continue;
        const current = await invoke('read');
        const t = current.cards.find((x) => x.id === id);
        if (
          !allowed('merge') ||
          current.paused ||
          current.archived ||
          current.controller !== b.identity ||
          !t?.managed ||
          !['review', 'done'].includes(t.lane) ||
          t.evidence?.sha !== snap.sha ||
          t.evidence?.url !== url ||
          t.source !== before.source
        )
          continue;
        if (
          !Array.isArray(b.reviewers) ||
          !b.policyCredential ||
          !b.credential ||
          !b.reader ||
          new Set([b.reader, b.credential, b.policyCredential]).size !== 3
        )
          throw Error('Separate credentials required');
        await mergeIfCurrent(
          {
            origin: b.origin,
            repo: b.repo,
            number: n,
            expectedBase: b.base,
            expectedBaseSha: pr.base.sha,
            expectedHead: snap.sha,
            requireProtectedChecks: true,
          },
          b,
          async (path, body) => {
            if (!allowed('merge')) throw Error('Disabled');
            if (body) {
              const check = await invoke('read');
              const card = check.cards.find((x) => x.id === id);
              if (
                check.paused ||
                check.archived ||
                check.controller !== b.identity ||
                card?.evidence?.sha !== snap.sha ||
                card.evidence.url !== url ||
                !['review', 'done'].includes(card.lane) ||
                !allowed('merge')
              )
                throw Error('Changed');
            }
            const policy = path.startsWith(prefix + 'branch_protections/');
            const result = await request(b, policy ? b.policyCredential : b.credential, path, body);
            if (
              policy &&
              (!result.status_check_contexts?.every((context) =>
                checks.statuses?.some((s) => s.context === context && (s.status ?? s.state) === 'success'),
              ) ||
                !result.enable_approvals_whitelist ||
                !result.approvals_whitelist_username?.length ||
                result.approvals_whitelist_username.some((x) => !b.reviewers.includes(x)) ||
                result.approvals_whitelist_teams?.length)
            )
              throw Error('Review policy mismatch');
            return result;
          },
        );
        const merged = await collectPull(read, n);
        if (merged.state !== 'merged' || merged.sha !== snap.sha) throw Error('Unconfirmed merge');
        await invoke('evidence', { id, url, ...merged });
        audit('merged');
      }
    },
  };
}

// Generic signed document/task feed. Mutations use the stable URL as the board's idempotency key.
export function feed({ secret, request }) {
  return {
    rules: { import: 'Offene Einträge importieren' },
    async verify(b, headers, bytes) {
      const event = signedBody(bytes, headers['x-project-signature'], await secret(b.webhook));
      if (event.source !== b.id) throw Error('Wrong source');
      return 'items';
    },
    async handle({ binding: b, allowed, invoke }) {
      if (!allowed('import')) return;
      const { items } = await request(b, b.reader, 'items');
      if (
        !Array.isArray(items) ||
        items.length > 100 ||
        items.some((x) => new URL(x.url).origin !== b.origin)
      )
        throw Error('Invalid feed');
      if (allowed('import') && items.length)
        await invoke('ingest', {
          items: items.map(({ url, title, description }) => ({ url, title, description: description ?? '' })),
        });
    },
  };
}
