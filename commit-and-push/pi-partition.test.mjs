import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createPiReviewer, partitionReviewEvidence } from './pi-reviewer.mjs';
import { renderReviewEvidence } from './pi-review-evidence.mjs';

const filePatch = (name, body) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-${body}\n+${body}\n`;
const payload = root => ({ snapshot: { root, entries: [] }, target: { commits: [] }, fingerprint: 'fp', tree: 'tree', commits: [{ id: 'one', metadata: 'commit context', patch: filePatch('a', 'history') }], worktree: { staged: Buffer.from(['a','b','c'].map(n => filePatch(n, 'é'.repeat(30000))).join('')), unstaged: Buffer.from(filePatch('a', 'unstaged')), untracked: [] }, preparedEvidence: Buffer.from(filePatch('a', 'prepared')) });

const fake = `import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
process.stdin.setEncoding('utf8'); let s=''; for await (const c of process.stdin) s+=c;
const m=s.match(/write exactly (\\{"token":"[a-f0-9]+","state":"PASS"\\}) to ([^ ]+) only/);
if (!m) process.exit(2);
const r=JSON.parse(m[1]); const countFile=process.env.PARTITION_COUNT;
const count=existsSync(countFile)?Number(readFileSync(countFile,'utf8'))+1:1;
writeFileSync(countFile,String(count));
appendFileSync(countFile+'.prompts', JSON.stringify(s)+'\\n');
if (count===1) writeFileSync(countFile+'.token',r.token);
if (count===2 && process.env.PARTITION_MODE==='replay') r.token=readFileSync(countFile+'.token','utf8');
if (count===2 && process.env.PARTITION_MODE==='blocked') r.state='BLOCKED';
writeFileSync(m[2],JSON.stringify(r));
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop'}}));`;

test('partitions retain complete file changes and repeated review context', () => {
  const parts = partitionReviewEvidence(renderReviewEvidence(payload('/repo')));
  assert.ok(parts.length > 1);
  assert.ok(parts.every(part => Buffer.byteLength(part) <= 200_000));
  const parsed = parts.map(JSON.parse);
  assert.ok(parsed.every(p => p.fingerprint === 'fp' && p.commits[0].metadata === 'commit context' && p.changeManifest.length === 3));
  const changes = parsed.flatMap(p => p.changes);
  const a = changes.find(c => c.key === 'diff --git a/a b/a');
  assert.deepEqual(a.items.map(i => i.source), ['commit:one', 'staged', 'unstaged', 'prepared']);
  assert.equal(a.items[1].patch, filePatch('a', 'é'.repeat(30000)));
  assert.deepEqual(changes.map(c => c.key), ['diff --git a/a b/a', 'diff --git a/b b/b', 'diff --git a/c b/c']);
});

test('untracked content and matching prepared patch share one group', () => {
  const p = payload('/repo');
  p.worktree.untracked.push({ path: 'a', mode: 33188, kind: 'file', content: Buffer.from('new content') });
  const groups = partitionReviewEvidence(renderReviewEvidence(p)).flatMap(part => JSON.parse(part).changes);
  const group = groups.find(c => c.key === 'diff --git a/a b/a');
  assert.equal(group.items.at(-1).content, 'new content');
  assert.equal(group.items.at(-1).source, 'untracked');
});

test('oversized file changes or shared context fail closed rather than split', () => {
  assert.throws(() => partitionReviewEvidence(renderReviewEvidence(payload('/repo')), 1000), /exceed/);
  const p = payload('/repo'); p.worktree.staged = Buffer.from(filePatch('x', 'x'.repeat(200001)));
  assert.throws(() => partitionReviewEvidence(renderReviewEvidence(p)), /exceed/);
});

test('each partition requires its own bound PASS, rejecting blocked and replayed receipts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'partition-test-'));
  const oldCount = process.env.PARTITION_COUNT, oldMode = process.env.PARTITION_MODE;
  try {
    const script = join(dir, 'fake.mjs'), count = join(dir, 'count');
    await writeFile(script, fake); process.env.PARTITION_COUNT = count;
    const review = createPiReviewer({ command: process.execPath, spawnArgs: [script], timeoutMs: 5000 });
    for (const mode of ['pass', 'blocked', 'replay']) {
      await rm(count, { force: true }); await rm(count+'.prompts', { force: true });
      process.env.PARTITION_MODE = mode;
      if (mode === 'pass') {
        assert.equal((await review(payload(dir))).reviewedFingerprint, 'fp');
        const prompts = (await readFile(count+'.prompts', 'utf8')).trim().split('\n').map(JSON.parse);
        assert.ok(prompts.length > 1);
        const segments = prompts.map(p => JSON.parse(p.split('Fingerprint: "fp"\n\n')[1].split('\n\nAfter reviewing,')[0]));
        assert.ok(segments.every(p => p.fingerprint === 'fp'));
        assert.equal(segments.flatMap(p => p.changes).length, 3);
      } else {
        await assert.rejects(review(payload(dir)), /valid PASS/);
        assert.equal(await readFile(count, 'utf8'), '2');
      }
    }
  } finally {
    if (oldCount === undefined) delete process.env.PARTITION_COUNT; else process.env.PARTITION_COUNT = oldCount;
    if (oldMode === undefined) delete process.env.PARTITION_MODE; else process.env.PARTITION_MODE = oldMode;
    await rm(dir, { recursive: true, force: true });
  }
});
