import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

test('recent reads at most eight reports concurrently and retains tie order, filters and failures', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'report-reads-'));
  try {
    // Standalone plugin sources import durable from Core after materialization.
    // recent is read-only, so only adapt that unused writer import for this test.
    const source = (await readFile(new URL('../src/cron-reports.ts', import.meta.url), 'utf8'))
      .replace('import { writeFileDurable } from "./durable.js";', 'import { writeFile as writeFileDurable } from "node:fs/promises";')
      // Native Node type stripping does not lower parameter properties.
      .replace('constructor(private readonly directory: string) {}', 'directory: string; constructor(directory: string) { this.directory = directory; }');
    const modulePath = path.join(dir, 'reports.ts');
    await writeFile(modulePath, source);
    const { CronReports } = await import(pathToFileURL(modulePath).href);
    const destination = { channel: 'matrix', target: 'synthetic', thread: 'one' };
    for (let i=0;i<25;i++) await writeFile(path.join(dir,i.toString(16).padStart(64,'0')+'.json'), '{}');
    await writeFile(path.join(dir,'ignored.json'),'bad json');
    const store = new CronReports(dir);
    let active=0, maximum=0;
    const visited=[];
    store.get = async id => {
      active++;maximum=Math.max(maximum,active);visited.push(id);
      await new Promise(resolve=>setTimeout(resolve, Number.parseInt(id,16)%3));active--;
      return {id,createdAt:1,audience:Number.parseInt(id,16)%3===0?'agent':'user',destination};
    };
    const actual=await store.recent(destination,30);
    assert.ok(maximum<=8);assert.ok(maximum>1);
    assert.equal(visited.length,25);
    assert.deepEqual(actual.map(r=>r.id),visited.filter(id=>Number.parseInt(id,16)%3!==0).slice(0,20));
    assert.deepEqual(await store.recent({...destination,thread:'other'}),[]);
    assert.deepEqual(await store.recent(destination,0),[]);
    store.get = async () => { throw new Error('read failure'); };
    await assert.rejects(store.recent(destination),/read failure/);
    const broken = new CronReports(dir);
    await writeFile(path.join(dir,'0'.repeat(64)+'.json'),'{');
    await assert.rejects(broken.recent(destination),SyntaxError);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
